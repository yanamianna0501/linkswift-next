import { isProvider, isSnapshot, isSpec, isUUID } from '@linkswift/protocol';
import type { Event, Request, Source, Spec, Snapshot } from '@linkswift/protocol';
import type { Selection, TempSaved } from '../adapters';
import type { PublicJob } from '../shared/messages';
import { detectRoute } from '../shared/routes';
import type { Route } from '../shared/routes';
import { object } from './settings';
import type { Transport } from './transport';

const key = 'linkswift.jobs';
const terminal = new Set(['completed', 'failed', 'canceled']);
const requestId = () => crypto.randomUUID();

export function refreshMetadata(file: Selection) {
  const fields = ['driveId', 'drive_id', 'contentID', 'contentSuffix', 'shareId', 'FileId',
    'S3KeyFlag', 's3keyFlag', 'Etag', 'etag', 'Type', 'ShareKey', 'resType', 'kind',
    'share_fid_token', 'shareFidToken', 'stoken', 'pwd_id'];
  return Object.fromEntries(fields.flatMap((key) => {
    const field = file.meta?.[key];
    return ['string', 'number', 'boolean'].includes(typeof field) ? [[key, field]] : [];
  }));
}

type StoredJob = {
  spec: Spec;
  snapshot: Snapshot | null;
  providerTab: number;
  origin: string;
  path: string;
  mode: Route['mode'];
  fileMeta: Record<string, unknown>;
  tempSaved?: TempSaved;
};
type Job = StoredJob & { problem?: PublicJob['problem']; subscribed: boolean; retryAt?: number };
type Body = Request extends infer Msg ? Msg extends Request ? Omit<Msg, 'v' | 'id'> : never : never;
type Submission = 'submitted' | 'offline' | 'rejected';

export class JobQueue {
  private rows = new Map<string, Job>();
  private submitting = new Map<string, Promise<Submission>>();
  private lookups = new Map<string, Promise<'found' | 'missing' | 'unknown'>>();
  private ready = this.restore();
  private persistence: Promise<unknown> = Promise.resolve();
  private reconnect: Promise<void> | null = null;

  constructor(
    private readonly transport: () => Promise<Transport>,
    private readonly refresh: (route: Route, tabId: number, file: Selection) => Promise<Source | null>,
  ) {}

  private async restore() {
    const data = (await chrome.storage.session.get(key))[key];
    if (!Array.isArray(data)) return;
    for (const entry of data) {
      const row = object(entry);
      const spec = object(row.spec);
      if (!isUUID(spec.jobId) || !isProvider(spec.provider) || typeof spec.fileName !== 'string' ||
        typeof spec.fileId !== 'string' || !Number.isSafeInteger(row.providerTab) ||
        typeof row.origin !== 'string' || typeof row.path !== 'string' ||
        (row.mode !== 'home' && row.mode !== 'share')) continue;
      this.rows.set(spec.jobId, {
        ...row as StoredJob, snapshot: isSnapshot(row.snapshot) ? row.snapshot : null, subscribed: false,
      });
    }
  }

  private persist() {
    this.persistence = this.persistence.catch(() => undefined).then(() => {
      const data = [...this.rows.values()].map(({ spec, snapshot, mode, origin, path, providerTab, fileMeta, tempSaved }) =>
        ({ spec, snapshot, mode, origin, path, providerTab, fileMeta, tempSaved }));
      return chrome.storage.session.set({ [key]: data });
    });
    return this.persistence;
  }

  private async send(body: Body) {
    return (await this.transport()).send({ v: 1, id: requestId(), ...body });
  }

  private snapshot(job: Job, value: Snapshot) {
    if (value.jobId !== job.spec.jobId || (job.snapshot && BigInt(value.seq) <= BigInt(job.snapshot.seq))) return false;
    job.snapshot = value;
    if (terminal.has(value.phase)) job.subscribed = false;
    delete job.problem;
    return true;
  }

  async event(event: Event) {
    await this.ready;
    const job = this.rows.get(event.snapshot.jobId);
    if (job && this.snapshot(job, event.snapshot)) await this.persist();
  }

  disconnected() {
    for (const job of this.rows.values()) {
      job.subscribed = false;
      if (!job.snapshot || !terminal.has(job.snapshot.phase)) {
        job.problem = 'offline';
        job.retryAt = Date.now() + 1000;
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
        if (this.snapshot(job, reply.snapshot)) await this.persist();
        delete job.retryAt;
        void this.subscribe(job);
        return 'found';
      }
      if (job.snapshot) return 'found';
      job.problem = 'engine';
      job.retryAt = Date.now() + 5000;
      if (!reply.ok && reply.error === 'NOT_FOUND') return 'missing';
    } catch {
      job.problem = 'offline';
      job.retryAt = Date.now() + 2500;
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
        delete job.problem;
        delete job.retryAt;
        if (this.snapshot(job, reply.snapshot)) await this.persist();
      } else {
        job.subscribed = false;
        job.problem = 'engine';
        job.retryAt = Date.now() + 5000;
      }
    } catch {
      job.subscribed = false;
      job.problem = 'offline';
      job.retryAt = Date.now() + 2500;
    }
  }

  async list(): Promise<PublicJob[]> {
    await this.ready;
    if (!this.reconnect) {
      this.reconnect = Promise.all([...this.rows.values()].map(async (job) => {
        if (this.submitting.has(job.spec.jobId) || (job.retryAt ?? 0) > Date.now()) return;
        if (job.snapshot) await this.subscribe(job);
        else await this.reconcile(job);
      })).then(() => undefined).finally(() => { this.reconnect = null; });
    }
    return [...this.rows.values()].reverse().map((job) => ({
      id: job.spec.jobId, provider: job.spec.provider, name: job.spec.fileName,
      snapshot: job.snapshot, problem: job.problem,
      saveDir: job.spec.saveDir ?? job.snapshot?.saveDir,
      relativePath: job.spec.relativePath ?? job.snapshot?.relativePath,
    }));
  }

  submit(route: Route, tabId: number, rowId: string, file: Selection, source: Source, saveDir?: string): Promise<Submission> {
    const current = this.submitting.get(rowId);
    if (current) return current;
    const submission = this.submitJob(route, tabId, rowId, file, source, saveDir)
      .finally(() => this.submitting.delete(rowId));
    this.submitting.set(rowId, submission);
    return submission;
  }

  private async submitJob(
    route: Route, tabId: number, rowId: string, file: Selection, source: Source, saveDir?: string,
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
    const job = existing ?? {
      spec, providerTab: tabId, mode: route.mode, origin: route.page.origin, path: route.page.pathname,
      fileMeta, tempSaved: file.tempSaved, snapshot: null, subscribed: false,
    };
    delete job.retryAt;
    this.rows.set(rowId, job);
    await this.persist();
    try {
      const reply = await this.send({ op: 'submit', spec: job.spec, source });
      if (reply.ok && 'snapshot' in reply && this.snapshot(job, reply.snapshot)) {
        await this.persist();
        void this.subscribe(job);
        return 'submitted';
      }
      if (job.snapshot) return 'submitted';
      job.problem = 'engine';
    } catch {
      if (job.snapshot || await this.reconcile(job) === 'found') return 'submitted';
      return 'offline';
    }
    return 'rejected';
  }

  async control(jobId: string, action: 'pause' | 'resume' | 'cancel') {
    await this.ready;
    await this.submitting.get(jobId);
    const job = this.rows.get(jobId);
    if (!job) return false;
    try {
      let reply;
      const recovering = !job.snapshot;
      if (recovering) {
        const state = await this.reconcile(job);
        if (state === 'unknown') return false;
        if (state === 'missing' && action === 'cancel') {
          this.rows.delete(jobId);
          await this.persist();
          return true;
        }
      }
      if (recovering && action === 'resume' && job.snapshot &&
          !['failed', 'paused', 'needs_source'].includes(job.snapshot.phase)) return true;
      if (action === 'resume') {
        const tab = await chrome.tabs.get(job.providerTab);
        const route = tab.url ? detectRoute(tab.url) : null;
        if (!route || route.provider !== job.spec.provider || route.page.origin !== job.origin ||
          (job.mode === 'share' && route.page.pathname !== job.path) || route.mode !== job.mode) {
          job.problem = 'source';
          return false;
        }
        const { fileId: id, fileName: name, expectedBytes: size, expectedSha256: sha256 } = job.spec;
        const file = {
          id, name, size, sha256, meta: job.fileMeta, relativePath: job.spec.relativePath, tempSaved: job.tempSaved,
        };
        const source = await this.refresh(route, job.providerTab, file);
        if (!source) {
          job.problem = 'source';
          return false;
        }
        if (!job.snapshot) return await this.submit(route, job.providerTab, jobId, file, source) === 'submitted';
        reply = await this.send({ op: 'resume', jobId, source });
      } else {
        reply = await this.send({ op: action, jobId });
      }
      if (reply.ok && 'snapshot' in reply && reply.snapshot.jobId === jobId) {
        if (this.snapshot(job, reply.snapshot)) await this.persist();
        if (action === 'resume') {
          delete job.retryAt;
          void this.subscribe(job);
        }
        return true;
      }
      job.problem = 'engine';
    } catch {
      job.problem = 'offline';
    }
    return false;
  }

  async chunks(jobId: string, from: number) {
    await this.ready;
    if (!this.rows.has(jobId)) return null;
    const reply = await this.send({ op: 'chunks', jobId, from, limit: 50 });
    return reply.ok && 'chunks' in reply ? { chunks: reply.chunks, next: reply.next } : null;
  }
}
