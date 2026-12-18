import { isSnapshot, isSpec } from '@linkswift/protocol';
import type { Snapshot, Spec } from '@linkswift/protocol';
import type { Selection, TempSaved } from '../adapters';
import { detectRoute } from '../shared/routes';
import type { Route } from '../shared/routes';
import { pageDigest } from '../shared/identity';
import { writeSession, removeSession } from './session';
import { object } from './settings';
import { verifySourceTab } from './refresh';

const legacyKey = 'linkswift.jobs';
const sessionPrefix = 'linkswift.job.';
const resumePrefix = 'linkswift.resume.';

export type StoredJob = {
  spec: Spec;
  snapshot: Snapshot | null;
  providerTab: number;
  origin: string;
  path: string;
  shareScope?: string;
  mode: Route['mode'];
  fileMeta: Record<string, unknown>;
  tempSaved?: TempSaved;
  created: number;
  revision?: number;
  missing?: boolean;
  requestedPath?: string;
  incognito?: boolean;
  renewed?: boolean;
  displayName?: string;
  cancelRequested?: boolean;
};

export function refreshMetadata(file: Pick<Selection, 'meta'>, durable = false) {
  const fields = ['shareDigest', 'perFileShare', 'accountId', 'userId', 'driveId', 'drive_id', 'contentID', 'contentSuffix', 'FileId',
    'S3KeyFlag', 's3keyFlag', 'Etag', 'etag', 'Type', 'resType', 'kind'];
  if (!durable) fields.push('shareId', 'ShareKey', 'share_fid_token', 'shareFidToken', 'stoken', 'pwd_id');
  return Object.fromEntries(fields.flatMap((key) => {
    const field = file.meta?.[key];
    return ['string', 'number', 'boolean'].includes(typeof field) ? [[key, field]] : [];
  }));
}

// A share ID can be in the path, query or fragment. Never store its URL on disk.
export async function shareScope(route: Route) {
  if (route.mode !== 'share') return;
  return pageDigest(route.page.href);
}

export async function findSourceTab(job: StoredJob, rebind = true) {
  async function match(tab: chrome.tabs.Tab, id?: number) {
    if (id === undefined || !tab.url || Boolean(tab.incognito) !== Boolean(job.incognito)) return;
    const route = detectRoute(tab.url);
    if (!route || route.provider !== job.spec.provider || route.page.origin !== job.origin || route.mode !== job.mode) return;
    if (route.mode === 'share' && (job.shareScope ? await shareScope(route) !== job.shareScope :
      route.page.pathname !== job.path || id !== job.providerTab)) return;
    const match = await verifySourceTab(route, id, job).catch(() => undefined);
    if (match) return { route, id, verified: match.verified };
  }
  if (job.providerTab >= 0) {
    const current = await chrome.tabs.get(job.providerTab).catch(() => undefined);
    const original = current && await match(current, job.providerTab);
    if (original) return original;
  }
  if (!rebind) return;
  const { protocol, hostname } = new URL(job.origin);
  const tabs = await chrome.tabs.query({ url: protocol + '//' + hostname + '/*' });
  for (const tab of tabs.sort((a, b) => Number(b.active) - Number(a.active))) {
    const candidate = await match(tab, tab.id);
    if (candidate) return candidate;
  }
}

export function finished(job: StoredJob) {
  return job.snapshot?.phase === 'completed' || job.snapshot?.phase === 'canceled';
}

async function readArea(area: chrome.storage.StorageArea, prefix: string) {
  if (!area.getKeys) return area.get(null);
  const keys = (await area.getKeys()).filter((key) => key.startsWith(prefix) || key === legacyKey);
  return keys.length ? area.get(keys) : {};
}

function decode(value: unknown, durable: boolean): StoredJob | undefined {
  const row = object(value);
  const spec = { expectedBytes: null, expectedSha256: null, ...object(row.spec) };
  if (!isSpec(spec) || typeof row.origin !== 'string' || (row.mode !== 'home' && row.mode !== 'share')) return;
  const shareScope = typeof row.shareScope === 'string' ? row.shareScope : undefined;
  if (durable && row.mode === 'share' && !shareScope) return;
  return {
    revision: Number.isSafeInteger(row.revision) ? Number(row.revision) : 0,
    missing: row.missing === true,
    requestedPath: typeof row.requestedPath === 'string' ? row.requestedPath : undefined,
    spec, origin: row.origin, mode: row.mode, shareScope,
    path: typeof row.path === 'string' ? row.path : '',
    created: typeof row.created === 'number' ? row.created : 0,
    incognito: !durable && row.incognito === true,
    displayName: typeof row.displayName === 'string' ? row.displayName : undefined,
    renewed: row.renewed === true,
    cancelRequested: row.cancelRequested === true,
    tempSaved: row.tempSaved as TempSaved | undefined,
    fileMeta: refreshMetadata({ meta: object(row.fileMeta) }, durable),
    providerTab: !durable && Number.isSafeInteger(row.providerTab) ? Number(row.providerTab) : -1,
    snapshot: isSnapshot(row.snapshot) && row.snapshot.jobId === spec.jobId ? row.snapshot : null,
  };
}

// Progress is session-only. Persist phase changes that affect recovery or deduplication.
function indexState(job: StoredJob) {
  return JSON.stringify([!!job.renewed, !!job.cancelRequested, !!job.missing,
    job.snapshot?.phase === 'failed' ? job.snapshot.seq : null]);
}

type Mutation = { revision: number; job: StoredJob | null; attempts: number };
type Group = Map<string, Mutation>;
const urgent = ({ job }: Mutation) =>
  !job || !!job.cancelRequested || finished(job) || job.snapshot?.phase === 'failed';

export class JobStore {
  private dirty: Group = new Map();
  private immediate = new Set<string>();
  private deferred = new Set<string>();
  private indexed = new Map<string, string>();
  private revision = 0;
  private queued?: Promise<Set<string>>;
  private timer?: ReturnType<typeof setTimeout>;
  private retries = new Map<boolean, ReturnType<typeof setTimeout>>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly onCancelSaved?: (id: string) => void) {}

  async load() {
    const { session, local } = chrome.storage;
    const [live, disk] = await Promise.all([
      readArea(session, sessionPrefix), local ? readArea(local, resumePrefix) : {} as Record<string, unknown>,
    ]);
    const jobs = new Map<string, StoredJob>();
    const legacy = live[legacyKey];
    if (Array.isArray(legacy)) {
      for (const value of legacy) {
        const job = decode(value, false);
        if (job) jobs.set(job.spec.jobId, job);
      }
    }
    const ids = new Set([
      ...Object.keys(disk).filter(key => key.startsWith(resumePrefix)).map(key => key.slice(resumePrefix.length)),
      ...Object.keys(live).filter(key => key.startsWith(sessionPrefix)).map(key => key.slice(sessionPrefix.length)),
    ]);
    for (const id of ids) {
      const persisted = object(disk[resumePrefix + id]);
      const cached = object(live[sessionPrefix + id]);
      const diskRev = Number.isSafeInteger(persisted.revision) ? Number(persisted.revision) : 0;
      const liveRev = Number.isSafeInteger(cached.revision) ? Number(cached.revision) : 0;
      this.revision = Math.max(this.revision, diskRev, liveRev);
      if ((diskRev >= liveRev ? persisted : cached).deleted === true) {
        jobs.delete(id);
        this.stage(id, null);
        continue;
      }
      const fromDisk = decode(persisted, true);
      const fromSession = decode(cached, false);
      const durable = fromDisk?.spec.jobId === id ? fromDisk : undefined;
      const current = fromSession?.spec.jobId === id ? fromSession : undefined;
      if (durable && !finished(durable)) this.indexed.set(id, indexState(durable));
      const newest = durable && (!current || diskRev > liveRev) ? durable : current;
      if (!newest) continue;
      const job = { ...newest, renewed: !!(durable?.renewed || current?.renewed) };
      if (durable && current) {
        // Keep session-only binding and progress if a newer intent has no snapshot.
        job.providerTab = current.providerTab;
        job.path = current.path;
        if (!job.missing && current.snapshot?.phase !== 'failed') job.snapshot ??= current.snapshot;
        if (diskRev === liveRev && durable.cancelRequested) job.cancelRequested = true;
      }
      if (finished(job)) job.cancelRequested = false;
      jobs.set(id, job);
      if ((durable && (finished(job) || indexState(durable) !== indexState(job))) ||
          (current && (diskRev > liveRev || indexState(current) !== indexState(job))) ||
          (!current && finished(job)) || (!durable && local && !finished(job) && !job.incognito)) {
        this.stage(id, job);
      }
    }
    if (Array.isArray(legacy)) for (const [id, job] of jobs) this.stage(id, job);
    for (const [id, mutation] of this.dirty) {
      if (mutation.job) jobs.set(id, mutation.job);
    }
    if (this.dirty.size) await this.flush([...this.dirty.keys()]);
    if (Array.isArray(legacy)) await removeSession(legacyKey);
    return [...jobs.values()].sort((a, b) => a.created - b.created);
  }

  save(job: StoredJob, defer = false) {
    const id = job.spec.jobId;
    this.stage(id, job, defer);
    if (!defer) return this.flush([id]);
    if (this.deferred.size) this.timer ??= setTimeout(() => {
      this.timer = undefined;
      for (const id of this.deferred) this.immediate.add(id);
      this.deferred.clear();
      void this.flush([]);
    }, 500);
  }

  remove(id: string) {
    this.stage(id, null);
    return this.flush([id]);
  }

  private stage(id: string, job: StoredJob | null, defer = false) {
    // Keep a single latest revision per ID, even when a transition promotes progress.
    if (defer && !this.immediate.has(id)) this.deferred.add(id);
    else {
      this.immediate.add(id);
      if (this.deferred.delete(id) && !this.deferred.size) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    }
    const previous = this.dirty.get(id)?.job?.snapshot;
    if (job && !job.missing && previous && (!job.snapshot || BigInt(previous.seq) > BigInt(job.snapshot.seq))) {
      // Explicit saves can retry an exhausted write but cannot replace newer progress.
      this.dirty.set(id, { ...this.dirty.get(id)!, attempts: 0 });
      return;
    }
    const revision = ++this.revision;
    this.dirty.set(id, { revision, job: job && { ...job, revision }, attempts: 0 });
  }

  saveMany(jobs: StoredJob[]) {
    for (const job of jobs) this.stage(job.spec.jobId, job);
    return this.flush(jobs.map(job => job.spec.jobId));
  }

  private async flush(ids: string[], retryGroup?: boolean) {
    // Coalesce synchronous callers, then acknowledge only their own group.
    let pending = this.queued;
    if (!pending || retryGroup !== undefined) {
      pending = this.tail.then(() => {
        if (this.queued === pending) this.queued = undefined;
        return this.drain(retryGroup);
      });
      if (retryGroup === undefined) this.queued = pending;
      this.tail = pending;
    }
    const failed = await pending;
    if (ids.some(id => failed.has(id))) throw new Error('Queue storage unavailable');
  }

  private async drain(only?: boolean) {
    const failed = new Set<string>();
    const entries = only === undefined
      ? Array.from(this.immediate, id => [id, this.dirty.get(id)!] as const)
      : [...this.dirty].filter(([, item]) => item.attempts > 0 && item.attempts <= 3);
    if (only === undefined) this.immediate.clear();
    for (const priority of only === undefined ? [true, false] : [only]) {
      const group = new Map(entries.filter(([, item]) => urgent(item) === priority));
      if (!group.size) continue;
      try {
        await this.write(group);
        for (const [id, item] of group) {
          if (this.dirty.get(id) === item) this.dirty.delete(id);
          if (item.job?.cancelRequested) this.onCancelSaved?.(id);
        }
      } catch {
        let delay = Infinity;
        for (const [id, item] of group) {
          failed.add(id);
          if (this.dirty.get(id) === item && ++item.attempts <= 3) {
            delay = Math.min(delay, 100 * 2 ** (item.attempts - 1));
          }
        }
        if (Number.isFinite(delay) && !this.retries.has(priority)) {
          this.retries.set(priority, setTimeout(() => {
            this.retries.delete(priority);
            void this.flush([], priority);
          }, delay));
        }
      }
    }
    return failed;
  }

  private async write(group: Group) {
    const session: Record<string, unknown> = {};
    const index: Record<string, unknown> = {};
    const forget: string[] = [];
    const removed: string[] = [];
    const { local } = chrome.storage;
    for (const [id, { job, revision }] of group) {
      if (!job) {
        index[resumePrefix + id] = { revision, deleted: true };
        forget.push(id);
        removed.push(sessionPrefix + id);
        continue;
      }
      const { spec, snapshot, mode, origin, path, shareScope, providerTab, fileMeta, tempSaved, created,
        incognito, renewed, cancelRequested, displayName, missing, requestedPath } = job;
      const common = { revision, spec, mode, origin, shareScope, created, tempSaved, displayName, requestedPath,
        renewed, cancelRequested, missing, fileMeta: finished(job) ? {} : refreshMetadata({ meta: fileMeta }, true) };
      session[sessionPrefix + id] = { ...common, snapshot, path: mode === 'share' ? '' : path, providerTab, incognito };
      if (incognito || (mode === 'share' && !shareScope)) continue;
      if (finished(job)) {
        index[resumePrefix + id] = { ...common, snapshot, terminal: true };
        forget.push(id);
      } else if (this.indexed.get(id) !== indexState(job)) {
        index[resumePrefix + id] = { ...common, snapshot: snapshot?.phase === 'failed' ? snapshot : null };
      }
    }

    // Publish a durable marker first. If that write fails, a newer session
    // revision (including a deletion marker) can still repair the index on wake.
    let diskFailed = false;
    if (local && Object.keys(index).length) {
      try {
        await local.set(index);
        for (const [id, { job }] of group) {
          if (job && !finished(job) && resumePrefix + id in index) this.indexed.set(id, indexState(job));
        }
      } catch {
        diskFailed = true;
        for (const id of forget) {
          if (!group.get(id)!.job) session[sessionPrefix + id] = index[resumePrefix + id];
        }
      }
    }
    if (Object.keys(session).length) await writeSession(session);
    if (diskFailed) throw new Error('Durable storage unavailable');
    if (removed.length) await removeSession(removed);
    if (local && forget.length) {
      await local.remove(forget.map(id => resumePrefix + id));
      for (const id of forget) this.indexed.delete(id);
    }
  }
}
