import { isSpec } from '@linkswift/protocol';
import type { Event, Request, Source, Spec, Snapshot } from '@linkswift/protocol';
import type { Selection } from '../adapters';
import { adapters } from '../adapters';
import type { PublicJob, QueueUpdate } from '../shared/messages';
import type { Route } from '../shared/routes';
import { findSourceTab, finished, JobStore, refreshMetadata, shareScope } from './job-store';
import type { StoredJob } from './job-store';
import type { Transport } from './transport';

const terminal = new Set(['completed', 'failed', 'canceled']);
const requestId = () => crypto.randomUUID();

type Job = StoredJob & { problem?: PublicJob['problem']; subscribed: boolean; retryAt?: number };
type Body = Request extends infer Msg ? Msg extends Request ? Omit<Msg, 'v' | 'id'> : never : never;
type Submission = 'submitted' | 'offline' | 'rejected' | 'storage';

export class JobQueue {
  private rows = new Map<string, Job>();
  private submitting = new Map<string, Promise<Submission>>();
  private lookups = new Map<string, Promise<'found' | 'missing' | 'unknown'>>();
  private store = new JobStore();
  private history: string[] = [];
  private renewing = new Set<string>();
  private watchers = new Set<(update: QueueUpdate) => void>();
  private changes = new Set<string>();
  private notification?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private ready = this.restore();
  private reconnect: Promise<void> | null = null;

  constructor(
    private readonly transport: () => Promise<Transport>,
    private readonly refresh: (route: Route, tabId: number, file: Selection) => Promise<Source | null>,
  ) {}

  private async restore() {
    for (const row of await this.store.load()) {
      this.rows.set(row.spec.jobId, { ...row, subscribed: false });
      if (finished(row)) this.history.push(row.spec.jobId);
    }
  }

  private publicJob(job: Job): PublicJob {
    return {
      id: job.spec.jobId, provider: job.spec.provider, name: job.spec.fileName,
      snapshot: job.snapshot, problem: job.problem,
      saveDir: job.spec.saveDir ?? job.snapshot?.saveDir,
      relativePath: job.spec.relativePath ?? job.snapshot?.relativePath,
    };
  }

  async watch(notify: (update: QueueUpdate) => void) {
    await this.ready;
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
    if (!this.watchers.size || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.watchers.size) return;
      if (this.reconnect) this.scheduleRetry();
      else this.reconnectJobs();
    }, 1000);
  }

  private async send(body: Body) {
    return (await this.transport()).send({ v: 1, id: requestId(), ...body });
  }

  private snapshot(job: Job, value: Snapshot) {
    if (value.jobId !== job.spec.jobId || (job.snapshot && BigInt(value.seq) <= BigInt(job.snapshot.seq))) return false;
    const wasFinished = finished(job);
    job.snapshot = value;
    if (!wasFinished && finished(job)) {
      this.history.push(value.jobId);
      if (this.history.length > 1024) {
        const oldest = this.history.shift()!;
        this.rows.delete(oldest);
        this.changed(oldest);
        void this.store.remove(oldest).catch(() => undefined);
      }
    }
    if (terminal.has(value.phase)) job.subscribed = false;
    this.problem(job);
    this.changed(value.jobId);
    // At most one automatic renewal per job. Cold starts and closed tabs need a user action.
    if (value.phase === 'needs_source' && value.error === 'AUTH_EXPIRED' && !job.renewed &&
        job.providerTab >= 0 && adapters[job.spec.provider].capabilities.refresh) {
      job.renewed = true;
      this.renewing.add(value.jobId);
      void this.control(value.jobId, 'resume', value)
        .catch(() => this.problem(job, 'source'))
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
    await this.ready;
    const job = this.rows.get(event.snapshot.jobId);
    if (!job) return;
    const downloading = job.snapshot?.phase === 'downloading' && event.snapshot.phase === 'downloading';
    if (this.snapshot(job, event.snapshot)) await this.saveSnapshot(job, downloading);
  }

  disconnected() {
    for (const job of this.rows.values()) {
      job.subscribed = false;
      if (!job.snapshot || !terminal.has(job.snapshot.phase)) {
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

  private async lookup(job: Job): Promise<'found' | 'missing' | 'unknown'> {
    const { jobId } = job.spec;
    try {
      const reply = await this.send({ op: 'get', jobId });
      if (reply.ok && 'snapshot' in reply && reply.snapshot.jobId === jobId) {
        if (this.snapshot(job, reply.snapshot)) await this.saveSnapshot(job);
        delete job.retryAt;
        void this.subscribe(job);
        return 'found';
      }
      if (job.snapshot) return 'found';
      this.problem(job, 'engine', 5000);
      if (!reply.ok && reply.error === 'NOT_FOUND') return 'missing';
    } catch {
      this.problem(job, 'offline', 2500);
    }
    return 'unknown';
  }

  private async subscribe(job: Job) {
    if (job.subscribed || (job.retryAt ?? 0) > Date.now() ||
        (job.snapshot && terminal.has(job.snapshot.phase))) return;
    job.subscribed = true;
    try {
      const reply = await this.send({ op: 'subscribe', jobId: job.spec.jobId, afterSeq: job.snapshot?.seq ?? '0' });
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
    const pending = [...this.rows.values()].filter((job) => !job.subscribed && !terminal.has(job.snapshot?.phase ?? ''));
    const iterator = pending.values();
    const worker = async () => {
      for (const job of iterator) {
        if (this.submitting.has(job.spec.jobId) || !this.rows.has(job.spec.jobId)) continue;
        if ((job.retryAt ?? 0) > Date.now()) {
          this.scheduleRetry();
          continue;
        }
        if (job.snapshot) await this.subscribe(job);
        else await this.reconcile(job);
      }
    };
    this.reconnect = Promise.all(Array.from({ length: Math.min(pending.length, 8) }, worker))
      .then(() => undefined).finally(() => { this.reconnect = null; });
  }

  async list(): Promise<PublicJob[]> {
    await this.ready;
    this.reconnectJobs();
    return [...this.rows.values()].reverse().map((job) => this.publicJob(job));
  }

  submit(route: Route, tabId: number, rowId: string, file: Selection, source: Source, saveDir?: string, incognito = false): Promise<Submission> {
    const current = this.submitting.get(rowId);
    if (current) return current;
    const submission = this.submitJob(route, tabId, rowId, file, source, saveDir, incognito)
      .finally(() => this.submitting.delete(rowId));
    this.submitting.set(rowId, submission);
    return submission;
  }

  private async submitJob(
    route: Route, tabId: number, rowId: string, file: Selection, source: Source, saveDir?: string, incognito = false,
  ): Promise<Submission> {
    await this.ready;
    const existing = this.rows.get(rowId);
    if (existing?.snapshot) return 'submitted';
    if (existing) {
      const state = await this.reconcile(existing);
      if (state !== 'missing') return state === 'found' ? 'submitted' : 'offline';
    }
    const spec: Spec = {
      jobId: rowId, provider: route.provider, fileId: file.id, fileName: file.name,
      expectedBytes: file.size, expectedSha256: file.sha256 ?? null,
      ...(saveDir ? { saveDir } : {}),
      ...(file.relativePath ? { relativePath: file.relativePath } : {}),
    };
    if (!isSpec(existing?.spec ?? spec)) return 'rejected';
    const fileMeta = refreshMetadata(file);
    const job: Job = existing ?? {
      spec, providerTab: tabId, mode: route.mode, origin: route.page.origin, path: route.page.pathname,
      fileMeta, tempSaved: file.tempSaved, snapshot: null, subscribed: false,
      created: Date.now(), shareScope: await shareScope(route), incognito,
    };
    delete job.retryAt;
    try {
      await this.store.save(job);
    } catch {
      if (!existing) await this.store.remove(rowId).catch(() => undefined);
      return 'storage';
    }
    this.rows.set(rowId, job);
    this.changed(rowId);
    try {
      const reply = await this.send({ op: 'submit', spec: job.spec, source });
      if (reply.ok && 'snapshot' in reply && this.snapshot(job, reply.snapshot)) {
        await this.saveSnapshot(job);
        void this.subscribe(job);
        return 'submitted';
      }
      if (job.snapshot) return 'submitted';
      if (!existing && !reply.ok) {
        this.rows.delete(rowId);
        this.changed(rowId);
        await this.store.remove(rowId).catch(() => undefined);
      } else this.problem(job, 'engine');
    } catch {
      if (job.snapshot || await this.reconcile(job) === 'found') return 'submitted';
      return 'offline';
    }
    return 'rejected';
  }

  async control(jobId: string, action: 'pause' | 'resume' | 'cancel', automatic?: Snapshot) {
    await this.ready;
    await this.submitting.get(jobId);
    const job = this.rows.get(jobId);
    if (!job) return false;
    if (automatic && job.snapshot !== automatic) return false;
    if (!automatic && this.renewing.has(jobId)) {
      if (action === 'resume') return true;
      this.renewing.delete(jobId);
    }
    try {
      let reply;
      const recovering = !job.snapshot;
      if (recovering) {
        const state = await this.reconcile(job);
        if (state === 'unknown') return false;
        if (state === 'missing' && action === 'cancel') {
          this.rows.delete(jobId);
          this.changed(jobId);
          await this.store.remove(jobId);
          return true;
        }
      }
      if (recovering && action === 'resume' && job.snapshot &&
          !['failed', 'paused', 'needs_source'].includes(job.snapshot.phase)) return true;
      if (action === 'resume') {
        const tab = await findSourceTab(job, !automatic).catch(() => undefined);
        if (automatic && (job.snapshot !== automatic || !this.renewing.has(jobId))) return false;
        if (!tab) {
          this.problem(job, 'source');
          return false;
        }
        const { route, id: tabId } = tab;
        const { fileId: id, fileName: name, expectedBytes: size, expectedSha256: sha256 } = job.spec;
        const file = {
          id, name, size, sha256, meta: job.fileMeta, relativePath: job.spec.relativePath, tempSaved: job.tempSaved,
        };
        const source = await this.refresh(route, tabId, file).catch(() => null);
        if (automatic && (job.snapshot !== automatic || !this.renewing.has(jobId))) return false;
        if (!source) {
          this.problem(job, 'source');
          return false;
        }
        job.providerTab = tabId;
        if (!job.snapshot) return await this.submit(route, tabId, jobId, file, source) === 'submitted';
        reply = await this.send({ op: 'resume', jobId, source });
      } else {
        reply = await this.send({ op: action, jobId });
      }
      if (reply.ok && 'snapshot' in reply && reply.snapshot.jobId === jobId) {
        if (this.snapshot(job, reply.snapshot)) await this.saveSnapshot(job);
        if (action === 'resume') {
          delete job.retryAt;
          void this.subscribe(job);
        }
        return true;
      }
      this.problem(job, 'engine');
    } catch {
      this.problem(job, 'offline');
    }
    return false;
  }

  hasSourceProblem(jobId: string) {
    return this.rows.get(jobId)?.problem === 'source';
  }

  async chunks(jobId: string, from: number) {
    await this.ready;
    if (!this.rows.has(jobId)) return null;
    const reply = await this.send({ op: 'chunks', jobId, from, limit: 50 });
    return reply.ok && 'chunks' in reply ? { chunks: reply.chunks, next: reply.next } : null;
  }
}
