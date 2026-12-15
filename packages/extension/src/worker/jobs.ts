import { isSpec } from '@linkswift/protocol';
import type { ConflictPolicy, Event, JobPriority, Request, Source, Spec, Snapshot } from '@linkswift/protocol';
import type { Selection } from '../adapters';
import { adapters } from '../adapters';
import type { PublicJob, QueueUpdate } from '../shared/messages';
import type { Route } from '../shared/routes';
import { Semaphore } from './semaphore';
import { fileIdentity, shareDigest } from '../shared/identity';
import { Destinations } from './destination';
import { findSourceTab, finished, JobStore, refreshMetadata, shareScope } from './job-store';
import type { StoredJob } from './job-store';
import type { Transport } from './transport';

const terminal = new Set(['completed', 'failed', 'canceled']);
const requestId = () => crypto.randomUUID();

type Job = StoredJob & {
  generation: number;
  checkFailed?: boolean;
  savingCancel?: boolean;
  cancelWriteFailed?: boolean;
  dispatching?: boolean;
  problem?: PublicJob['problem']; subscribed: boolean; retryAt?: number;
};
type Body = Request extends infer Msg ? Msg extends Request ? Omit<Msg, 'v' | 'id'> : never : never;
type Submission = 'duplicate' | 'submitted' | 'offline' | 'rejected' | 'storage';

type Input = { id: string; file: Selection; source: Source; prepare?: () => Promise<Source | null | undefined> };

function identity(job: Job) {
  const { spec, fileMeta, origin, mode, shareScope, incognito } = job;
  return JSON.stringify([fileIdentity(spec.provider, { id: spec.fileId, meta: fileMeta }),
    origin, !!incognito, mode, shareScope, spec.saveDir ?? '', job.requestedPath ?? spec.relativePath ?? '']);
}

export class JobQueue {
  private rows = new Map<string, Job>();
  private submitting = new Set<string>();
  private active = new Map<string, Set<string>>();
  private background = new Semaphore(8);
  private lookups = new Map<string, Promise<'found' | 'missing' | 'unknown'>>();
  private store = new JobStore();
  private history: string[] = [];
  private renewing = new Set<string>();
  private watchers = new Set<(update: QueueUpdate) => void>();
  private changes = new Set<string>();
  private notification?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private ready?: Promise<void>;
  private backoff = 0;
  restoreError?: string;
  private reconnect: Promise<void> | null = null;

  constructor(
    private readonly transport: () => Promise<Transport>,
    private readonly refresh: (route: Route, tabId: number, file: Selection) => Promise<Source | null>,
    private readonly onTerminal?: (phase: 'completed' | 'failed', name: string) => void,
  ) {
    void this.initialize().catch(() => undefined);
  }

  private initialize() {
    if (this.ready) return this.ready;
    const delay = this.backoff ? new Promise<void>(done => setTimeout(done, this.backoff)) : Promise.resolve();
    this.ready = delay.then(() => this.restore()).catch((error: unknown) => {
      this.ready = undefined;
      this.backoff = Math.min(2000, this.backoff * 2 || 100);
      this.restoreError = '任务队列恢复失败，请检查扩展存储后重试。';
      throw error;
    });
    return this.ready;
  }

  private async restore() {
    const rows = await this.store.load();
    this.restoreError = undefined;
    this.backoff = 0;
    for (const row of rows) {
      const job: Job = { ...row, subscribed: false, generation: 0, checkFailed: row.snapshot?.phase === 'failed' };
      this.rows.set(row.spec.jobId, job);
      this.index(job);
      if (finished(row)) this.history.push(row.spec.jobId);
      else if (job.missing) this.problem(job, 'engine');
      else if (job.checkFailed || job.cancelRequested || !row.snapshot || ['queued', 'probing', 'downloading', 'verifying'].includes(row.snapshot.phase)) {
        this.scheduleRetry();
      }
    }
  }

  private index(job: Job, remove = false) {
    const key = identity(job);
    const ids = this.active.get(key) ?? new Set<string>();
    if (remove || job.missing || terminal.has(job.snapshot?.phase ?? '')) ids.delete(job.spec.jobId);
    else ids.add(job.spec.jobId);
    if (ids.size) this.active.set(key, ids);
    else this.active.delete(key);
  }

  private publicJob(job: Job): PublicJob {
    return {
      id: job.spec.jobId, provider: job.spec.provider, name: job.displayName ?? job.spec.fileName,
      allocatedName: job.spec.fileName, missing: job.missing, cancelRequested: job.cancelRequested,
      snapshot: job.snapshot, problem: job.problem,
      saveDir: job.spec.saveDir ?? job.snapshot?.saveDir,
      relativePath: job.spec.relativePath ?? job.snapshot?.relativePath,
    };
  }

  async watch(notify: (update: QueueUpdate) => void) {
    try {
      await this.initialize();
    } catch {
      notify({ jobs: [], removed: [], restoreError: this.restoreError });
      await this.initialize();
    }
    this.watchers.add(notify);
    notify({ reset: true, jobs: [...this.rows.values()].map((job) => this.publicJob(job)), removed: [] });
    this.reconnectJobs();
    return () => this.watchers.delete(notify);
  }

  private changed(id: string) {
    if (!this.watchers.size) return;
    this.changes.add(id);
    this.notification ??= setTimeout(() => {
      this.notification = undefined;
      const update: QueueUpdate = { jobs: [], removed: [] };
      for (const id of this.changes) {
        const job = this.rows.get(id);
        if (job) update.jobs.push(this.publicJob(job));
        else update.removed.push(id);
      }
      this.changes.clear();
      for (const notify of this.watchers) notify(update);
    }, 200);
  }

  private problem(job: Job, problem?: PublicJob['problem'], delay?: number) {
    if (job.problem !== problem) this.changed(job.spec.jobId);
    job.problem = problem;
    job.retryAt = delay ? Date.now() + delay : undefined;
    if (delay) this.scheduleRetry();
  }

  private scheduleRetry() {
    if (this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.reconnect) this.scheduleRetry();
      else this.reconnectJobs();
    }, 1000);
  }

  private async send(body: Body) {
    const send = async () => (await this.transport()).send({ v: 1, id: requestId(), ...body });
    return body.op === 'get' || body.op === 'subscribe' ? this.background.run(send) : send();
  }

  private snapshot(job: Job, value: Snapshot) {
    if (this.rows.get(value.jobId) !== job || finished(job) || value.jobId !== job.spec.jobId ||
        (job.snapshot && BigInt(value.seq) <= BigInt(job.snapshot.seq))) return false;
    const cancelFailed = job.cancelRequested && value.phase === 'failed';
    if (cancelFailed) delete job.cancelRequested;
    delete job.missing;
    delete job.checkFailed;
    if (value.phase !== job.snapshot?.phase && (value.phase === 'completed' || value.phase === 'failed')) {
      this.onTerminal?.(value.phase, job.displayName ?? job.spec.fileName);
    }
    job.snapshot = value;
    this.index(job);
    if (finished(job)) {
      delete job.cancelRequested;
      this.history.push(value.jobId);
      if (this.history.length > 1024) {
        const oldest = this.history.shift()!;
        this.rows.delete(oldest);
        this.changed(oldest);
        void this.store.remove(oldest).catch(() => undefined);
      }
    }
    if (terminal.has(value.phase)) job.subscribed = false;
    this.problem(job, cancelFailed ? 'engine' : undefined);
    this.changed(value.jobId);
    // At most one automatic renewal per job. Cold starts and closed tabs need a user action.
    if (!job.cancelRequested && value.phase === 'needs_source' && value.error === 'AUTH_EXPIRED' && !job.renewed &&
        job.providerTab >= 0 && adapters[job.spec.provider].capabilities.refresh) {
      job.renewed = true;
      this.renewing.add(value.jobId);
      void this.store.save(job)!.then(() => this.control(value.jobId, 'resume', value))
        .catch(() => this.problem(job, 'storage'))
        .finally(() => this.renewing.delete(value.jobId));
    }
    return true;
  }

  // Once the engine has accepted an operation, a session-cache failure cannot undo it.
  private async saveSnapshot(job: Job, defer = false) {
    try {
      await this.store.save(job, defer);
    } catch {
      this.problem(job, 'storage');
    }
  }

  async event(event: Event) {
    await this.initialize();
    const job = this.rows.get(event.snapshot.jobId);
    if (!job || job.missing) return;
    const downloading = job.snapshot?.phase === 'downloading' && event.snapshot.phase === 'downloading';
    if (this.snapshot(job, event.snapshot)) await this.saveSnapshot(job, downloading);
  }

  disconnected() {
    for (const job of this.rows.values()) {
      job.subscribed = false;
      if (!job.missing && (!job.snapshot || !terminal.has(job.snapshot.phase))) {
        this.problem(job, 'offline', 1000);
      }
    }
  }

  // A timed-out submit may already have created a live engine job.
  private reconcile(job: Job) {
    const { jobId } = job.spec;
    const pending = this.lookups.get(jobId);
    if (pending) return pending;
    const lookup = this.lookup(job).finally(() => this.lookups.delete(jobId));
    this.lookups.set(jobId, lookup);
    return lookup;
  }

  private async absent(job: Job) {
    if (job.missing || finished(job) || this.rows.get(job.spec.jobId) !== job) return;
    job.missing = true;
    job.subscribed = false;
    job.snapshot = null;
    this.index(job);
    this.problem(job, 'engine');
    this.changed(job.spec.jobId);
    await this.saveSnapshot(job);
  }

  private async lookup(job: Job): Promise<'found' | 'missing' | 'unknown'> {
    const { jobId } = job.spec;
    try {
      const before = job.snapshot;
      const reply = await this.send({ op: 'get', jobId });
      if (this.rows.get(jobId) !== job || finished(job)) return 'found';
      if (!reply.ok && reply.error === 'NOT_FOUND' && job.snapshot === before) {
        await this.absent(job);
        return 'missing';
      }
      if (reply.ok && 'snapshot' in reply && reply.snapshot.jobId === jobId) {
        if (this.snapshot(job, reply.snapshot)) await this.saveSnapshot(job);
        delete job.retryAt;
        if (!job.cancelRequested) void this.subscribe(job);
        return 'found';
      }
      if (job.snapshot) return 'found';
      this.problem(job, 'engine', 5000);
    } catch {
      this.problem(job, 'offline', 2500);
    }
    return 'unknown';
  }

  private async subscribe(job: Job) {
    if (this.rows.get(job.spec.jobId) !== job || job.missing || job.subscribed || (job.retryAt ?? 0) > Date.now() ||
        (job.snapshot && terminal.has(job.snapshot.phase))) return;
    job.subscribed = true;
    try {
      const before = job.snapshot;
      const reply = await this.send({ op: 'subscribe', jobId: job.spec.jobId, afterSeq: before?.seq ?? '0' });
      if (!job.subscribed || this.rows.get(job.spec.jobId) !== job || finished(job)) return;
      if (!reply.ok && reply.error === 'NOT_FOUND' && job.snapshot === before) {
        if (job.cancelRequested) await this.drop(job);
        else await this.absent(job);
        return;
      }
      if (reply.ok && 'snapshot' in reply && reply.snapshot.jobId === job.spec.jobId) {
        this.problem(job);
        if (this.snapshot(job, reply.snapshot)) await this.saveSnapshot(job);
      } else {
        job.subscribed = false;
        this.problem(job, 'engine', 5000);
      }
    } catch {
      job.subscribed = false;
      this.problem(job, 'offline', 2500);
    }
  }

  private reconnectJobs() {
    if (this.reconnect) return;
    // Limit concurrent native requests on a cold start with a large queue.
    const pending = [...this.rows.values()].filter((job) => !job.subscribed && !finished(job) &&
      !job.missing && !job.savingCancel && !job.cancelWriteFailed && (job.checkFailed || job.cancelRequested || !terminal.has(job.snapshot?.phase ?? '')));
    const iterator = pending.values();
    const worker = async () => {
      for (const job of iterator) {
        if (this.submitting.has(job.spec.jobId) || !this.rows.has(job.spec.jobId)) continue;
        if ((job.retryAt ?? 0) > Date.now()) {
          this.scheduleRetry();
          continue;
        }
        if (job.cancelRequested) await this.cancel(job);
        else if (job.checkFailed) {
          delete job.checkFailed;
          await this.reconcile(job);
        } else if (job.snapshot) await this.subscribe(job);
        else await this.reconcile(job);
      }
    };
    this.reconnect = Promise.all(Array.from({ length: Math.min(pending.length, 8) }, worker))
      .then(() => undefined).finally(() => { this.reconnect = null; });
  }

  async list(): Promise<PublicJob[]> {
    await this.initialize();
    this.reconnectJobs();
    return [...this.rows.values()].reverse().map((job) => this.publicJob(job));
  }

  async submit(route: Route, tabId: number, id: string, file: Selection, source: Source, saveDir?: string, incognito = false) {
    const [result] = await this.submitMany(route, tabId, [{ id, file, source }], saveDir, incognito);
    return result;
  }

  async submitMany(route: Route, tabId: number, inputs: Input[], saveDir?: string, incognito = false,
    allowDuplicate = false, destinations = new Destinations(), conflictPolicy: ConflictPolicy = 'rename'): Promise<Submission[]> {
    const [, scope, shares] = await Promise.all([this.initialize(), shareScope(route),
      Promise.all(inputs.map(({ file }) => shareDigest(file.meta)))]);

    const results: Submission[] = inputs.map(() => 'rejected');
    const pending: { job: Job; source: Source; index: number; generation: number }[] = [];
    // Reserve identities synchronously, before any other click can enter.
    for (const [index, input] of inputs.entries()) {
      const { id, source, file } = input;
      const existing = this.rows.get(id);
      const jobId = existing ? requestId() : id;
      const relativePath = destinations.directory(file);
      if (relativePath === null) continue;
      const spec: Spec = {
        jobId, provider: route.provider, fileId: file.id, fileName: file.name,
        expectedBytes: file.size, expectedSha256: file.sha256 ?? (file.expectedHash?.algorithm === 'sha256' ? file.expectedHash.value : null),
        conflictPolicy, ...(file.expectedHash && { expectedHash: file.expectedHash }),
        ...(saveDir ? { saveDir } : {}),
        ...(relativePath ? { relativePath } : {}),
      };
      const job: Job = {
        spec, providerTab: tabId, mode: route.mode, origin: route.page.origin, path: route.page.pathname,
        fileMeta: refreshMetadata(file), tempSaved: file.tempSaved, snapshot: null, subscribed: false,
        created: Date.now(), shareScope: scope, incognito, generation: 0, requestedPath: relativePath,
      };
      if (shares[index]) job.fileMeta.shareDigest = shares[index];
      if (!allowDuplicate && this.active.has(identity(job))) {
        results[index] = 'duplicate';
        continue;
      }
      const destination = destinations.allocate(file, relativePath);
      if (!destination) continue;
      if (file.name !== destination.name) job.displayName = file.name;
      spec.fileName = destination.name;
      if (destination.relativePath) spec.relativePath = destination.relativePath;
      if (!isSpec(spec)) continue;
      this.rows.set(jobId, job);
      this.index(job);
      this.submitting.add(jobId);
      pending.push({ job, source, index, generation: job.generation });
    }
    if (!pending.length) return results;
    const accepted: Job[] = [];
    await Promise.all(pending.map(async ({ job, source, index, generation }) => {
      const { jobId } = job.spec;
      try {
        await this.store.save(job);
      } catch {
        this.submitting.delete(jobId);
        results[index] = 'storage';
        if (this.current(job, generation)) await this.drop(job);
        return;
      }
      this.changed(jobId);
      try {
        results[index] = await this.dispatchSubmit(job, source, generation, inputs[index].prepare);
        if (this.sameGeneration(job, generation) && results[index] === 'submitted') {
          accepted.push(job);
        } else if (results[index] === 'rejected' && this.current(job, generation) && !job.snapshot && !job.missing) {
          await this.drop(job);
        }
      } finally {
        this.submitting.delete(jobId);
      }
    }));
    await Promise.all(accepted.filter(job => this.rows.get(job.spec.jobId) === job).map(job => this.saveSnapshot(job)));
    for (const { job, generation, index } of pending) {
      if (results[index] === 'submitted' && (!this.sameGeneration(job, generation) || job.snapshot?.phase === 'canceled')) {
        results[index] = 'rejected';
      }
    }
    return results;
  }

  private async drop(job: Job) {
    const { jobId } = job.spec;
    if (this.rows.get(jobId) !== job) return false;
    this.index(job, true);
    this.rows.delete(jobId);
    this.changed(jobId);
    try {
      await this.store.remove(jobId);
      return true;
    } catch {
      this.rows.set(jobId, job);
      job.missing = true;
      this.problem(job, 'storage');
      this.changed(jobId);
      return false;
    }
  }

  private sameGeneration(job: Job, generation: number) {
    return this.rows.get(job.spec.jobId) === job && job.generation === generation && !job.cancelRequested;
  }

  private current(job: Job, generation: number) {
    return this.sameGeneration(job, generation) && !finished(job);
  }

  private async dispatchSubmit(job: Job, source: Source, generation: number, prepare?: Input['prepare']): Promise<Submission> {
    try {
      const reply = await this.background.run(async () => {
        if (!this.current(job, generation)) return;
        const transport = await this.transport();
        if (!this.current(job, generation)) return;
        if (prepare) {
          const updated = await prepare();
          if (!updated || !this.current(job, generation)) return;
          source = updated;
        }
        job.dispatching = true;
        return transport.send({ v: 1, id: requestId(), op: 'submit', spec: job.spec, source });
      });
      if (!reply || !this.sameGeneration(job, generation)) return 'rejected';
      if (reply.ok && 'snapshot' in reply) this.snapshot(job, reply.snapshot);
      if (!job.snapshot) return 'rejected';
      if (job.snapshot.phase === 'canceled') {
        await this.saveSnapshot(job);
        return 'rejected';
      }
      delete job.retryAt;
      void this.subscribe(job);
      return 'submitted';
    } catch {
      if (!this.sameGeneration(job, generation)) return 'rejected';
      const state = job.snapshot ? 'found' : await this.reconcile(job);
      if (!this.sameGeneration(job, generation)) return 'rejected';
      return state === 'found' ? 'submitted' : state === 'missing' ? 'rejected' : 'offline';
    } finally {
      const dispatched = job.dispatching;
      job.dispatching = false;
      // The first cancel may have reached the engine before this submit.
      if (dispatched && job.cancelRequested && !job.savingCancel && !job.cancelWriteFailed) await this.cancel(job);
    }
  }

  private async cancel(job: Job) {
    const { jobId } = job.spec;
    try {
      const reply = await this.send({ op: 'cancel', jobId });
      if (this.rows.get(jobId) !== job || finished(job)) return true;
      if (!reply.ok && reply.error === 'NOT_FOUND') {
        return job.dispatching || this.drop(job);
      }
      if (!reply.ok && reply.error === 'CONFLICT' && !finished(job)) {
        // Publication can win while disconnected. A nonterminal conflict
        // still needs the durable intent until the transition settles.
        const current = await this.send({ op: 'get', jobId });
        if (current.ok && 'snapshot' in current && current.snapshot.jobId === jobId) {
          const changed = this.snapshot(job, current.snapshot);
          const settled = terminal.has(current.snapshot.phase) && job.snapshot?.seq === current.snapshot.seq &&
            job.snapshot.phase === current.snapshot.phase;
          if (settled) delete job.cancelRequested;
          if (changed || settled) await this.saveSnapshot(job);
          if (settled) return true;
        }
      }
      if (reply.ok && 'snapshot' in reply && reply.snapshot.jobId === jobId) {
        if (this.snapshot(job, reply.snapshot)) await this.saveSnapshot(job);
        if (job.snapshot?.phase === 'failed' && !job.cancelRequested) return false;
        // Slow disk flushes may acknowledge the operation before persistence.
        delete job.retryAt;
        void this.subscribe(job);
        return true;
      }
      if (finished(job)) return true;
      job.subscribed = false;
      this.problem(job, 'engine', 5000);
    } catch {
      if (finished(job)) return true;
      job.subscribed = false;
      this.problem(job, 'offline', 2500);
    }
    return false;
  }

  async control(jobId: string, action: 'pause' | 'resume' | 'cancel' | 'resubmit' | 'remove', automatic?: Snapshot) {
    if (!this.rows.has(jobId)) await this.initialize();
    const job = this.rows.get(jobId);
    if (!job || (automatic && job.snapshot !== automatic)) return false;
    if (action === 'remove') {
      if (!job.missing && !finished(job) && job.snapshot?.phase !== 'failed') return false;
      return this.drop(job);
    }
    if (action === 'resubmit') {
      if (!job.missing) return false;
      action = 'resume';
    }
    delete job.checkFailed;
    if (action === 'cancel') {
      if (job.savingCancel) return false;
      if (finished(job)) return job.snapshot?.phase === 'canceled';
      job.cancelRequested = true;
      job.generation++;
      this.renewing.delete(jobId);
      // Keep the intent through a service-worker restart or a transitional RPC ack.
      job.savingCancel = true;
      this.changed(jobId);
      try {
        await this.store.save(job);
        delete job.cancelWriteFailed;
      } catch {
        job.cancelWriteFailed = true;
        this.problem(job, 'storage');
        return false;
      } finally {
        delete job.savingCancel;
      }
      if (finished(job)) return job.snapshot?.phase === 'canceled';
      if (!job.cancelRequested) return false;
      if (job.dispatching || job.snapshot) return this.cancel(job);
      if (this.submitting.has(jobId)) return this.drop(job);
      const state = await this.reconcile(job);
      if (state === 'missing') return this.drop(job);
      return state === 'found' && this.cancel(job);
    }
    if (job.cancelRequested || finished(job)) return false;
    if (!automatic && this.renewing.has(jobId)) {
      if (action === 'resume') return true;
      this.renewing.delete(jobId);
    }
    if (!automatic && (job.dispatching || this.submitting.has(jobId))) return false;
    const generation = automatic ? job.generation : ++job.generation;
    const completed = () => this.sameGeneration(job, generation) && job.snapshot?.phase === 'completed';
    const valid = () => this.current(job, generation) && (!automatic || job.snapshot === automatic);
    try {
      const recovering = !job.snapshot;
      if (recovering) {
        const state = await this.reconcile(job);
        if (completed()) return true;
        if (!valid() || state === 'unknown') return false;
      }
      if (recovering && action === 'resume' && job.snapshot &&
          !['failed', 'paused', 'needs_source'].includes(job.snapshot.phase)) return true;
      let body: Body;
      if (action === 'resume') {
        const tab = await findSourceTab(job, !automatic).catch(() => undefined);
        if (!valid()) return false;
        if (!tab) {
          this.problem(job, 'source');
          return false;
        }
        const { route, id: tabId } = tab;
        const { fileId: id, fileName: name, expectedBytes: size, expectedSha256: sha256 } = job.spec;
        const file = { id, name: job.displayName ?? name, size, sha256, expectedHash: job.spec.expectedHash ?? undefined, meta: job.fileMeta,
          relativePath: job.spec.relativePath, tempSaved: job.tempSaved };
        const source = await this.refresh(route, tabId, file).catch(() => null);
        if (!valid()) return false;
        if (!source) {
          this.problem(job, 'source');
          return false;
        }
        job.providerTab = tabId;
        if (!job.snapshot) {
          // Recheck after refresh: a timed-out earlier submit may have landed.
          const state = await this.reconcile(job);
          if (completed()) return true;
          if (!valid() || state === 'unknown') return false;
          if (state === 'found') return true;
          if (this.active.has(identity(job))) return false;
          delete job.missing;
          this.index(job);
          try {
            await this.store.save(job);
          } catch {
            job.missing = true;
            this.index(job);
            this.problem(job, 'storage');
            return false;
          }
          if (!valid()) return false;
          const result = await this.dispatchSubmit(job, source, generation);
          if (!this.sameGeneration(job, generation)) return false;
          if (result !== 'submitted') {
            if (result === 'rejected') await this.absent(job);
            return false;
          }
          await this.saveSnapshot(job);
          return this.sameGeneration(job, generation);
        }
        body = { op: 'resume', jobId, source };
      } else body = { op: action, jobId };
      const transport = await this.transport();
      if (!valid()) return false;
      const reply = await transport.send({ v: 1, id: requestId(), ...body });
      if (action === 'resume' && job.cancelRequested && !job.savingCancel && !job.cancelWriteFailed && !finished(job)) await this.cancel(job);
      if (!this.sameGeneration(job, generation)) return false;
      if (reply.ok && 'snapshot' in reply && reply.snapshot.jobId === jobId) {
        if (this.snapshot(job, reply.snapshot)) await this.saveSnapshot(job);
        if (!this.sameGeneration(job, generation)) return false;
        delete job.retryAt;
        void this.subscribe(job);
        return true;
      }
      this.problem(job, 'engine');
    } catch {
      if (valid()) this.problem(job, 'offline');
    }
    return false;
  }

  async reveal(jobId: string) {
    await this.initialize();
    if (!this.rows.has(jobId)) return false;
    const reply = await this.send({ op: 'reveal_in_folder', jobId });
    return reply.ok && 'revealed' in reply;
  }

  async setPriority(jobId: string, priority: JobPriority) {
    await this.initialize();
    const job = this.rows.get(jobId);
    if (!job || job.missing || job.cancelRequested || finished(job)) return false;
    const reply = await this.send({ op: 'set_priority', jobId, priority });
    if (!reply.ok || !('snapshot' in reply) || reply.snapshot.jobId !== jobId) return false;
    if (this.snapshot(job, reply.snapshot)) {
      job.spec.priority = reply.snapshot.priority ?? priority;
      await this.saveSnapshot(job);
    }
    return true;
  }

  async pauseAll() {
    await this.initialize();
    const reply = await this.send({ op: 'pause_all' });
    if (!reply.ok || !('affected' in reply)) return;
    const active = [...this.rows.values()].filter(job => !job.missing && !job.cancelRequested &&
      job.snapshot && ['queued', 'probing', 'downloading', 'verifying'].includes(job.snapshot.phase));
    await Promise.all(active.map(job => this.reconcile(job)));
    return reply.affected;
  }

  async resumeAll() {
    await this.initialize();
    const paused = [...this.rows.values()].filter(job => !job.cancelRequested && !job.missing &&
      (job.snapshot?.phase === 'paused' || job.snapshot?.phase === 'needs_source'));
    const workers = new Semaphore(4);
    const results = await Promise.all(paused.map(job => workers.run(() => this.control(job.spec.jobId, 'resume'))));
    return results.filter(Boolean).length;
  }

  async clearHistory() {
    await this.initialize();
    const history = [...this.rows.values()].filter(job => finished(job) || job.snapshot?.phase === 'failed')
      .map(job => ({ job, snapshot: job.snapshot, generation: job.generation }));
    const reply = await this.send({ op: 'clear_history' });
    if (!reply.ok || !('cleared' in reply)) return;
    const removed = await Promise.all(history.map(({ job, snapshot, generation }) =>
      job.snapshot === snapshot && this.sameGeneration(job, generation) ? this.drop(job) : true));
    this.history = this.history.filter(id => this.rows.has(id));
    if (removed.every(Boolean)) return reply.cleared;
  }

  problemFor(jobId: string) {
    return this.rows.get(jobId)?.problem;
  }

  async chunks(jobId: string, from: number) {
    await this.initialize();
    if (!this.rows.has(jobId)) return null;
    const reply = await this.send({ op: 'chunks', jobId, from, limit: 50 });
    return reply.ok && 'chunks' in reply ? { chunks: reply.chunks, next: reply.next } : null;
  }
}
