import { isSnapshot, isSpec } from '@linkswift/protocol';
import type { Snapshot, Spec } from '@linkswift/protocol';
import type { Selection, TempSaved } from '../adapters';
import { detectRoute } from '../shared/routes';
import type { Route } from '../shared/routes';
import { object } from './settings';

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
  incognito?: boolean;
  renewed?: boolean;
};

export function refreshMetadata(file: Pick<Selection, 'meta'>, durable = false) {
  const fields = ['driveId', 'drive_id', 'contentID', 'contentSuffix', 'FileId',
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
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(route.page.href));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function findSourceTab(job: StoredJob, rebind = true) {
  async function match(tab: chrome.tabs.Tab, id?: number) {
    if (id === undefined || !tab.url || Boolean(tab.incognito) !== Boolean(job.incognito)) return;
    const route = detectRoute(tab.url);
    if (!route || route.provider !== job.spec.provider || route.page.origin !== job.origin || route.mode !== job.mode) return;
    if (route.mode === 'share' && (job.shareScope ? await shareScope(route) !== job.shareScope :
      route.page.pathname !== job.path || id !== job.providerTab)) return;
    return { route, id };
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
    spec, origin: row.origin, mode: row.mode, shareScope,
    path: typeof row.path === 'string' ? row.path : '',
    created: typeof row.created === 'number' ? row.created : 0,
    incognito: !durable && row.incognito === true,
    renewed: row.renewed === true,
    tempSaved: row.tempSaved as TempSaved | undefined,
    fileMeta: refreshMetadata({ meta: object(row.fileMeta) }, durable),
    providerTab: !durable && Number.isSafeInteger(row.providerTab) ? Number(row.providerTab) : -1,
    snapshot: !durable && isSnapshot(row.snapshot) && row.snapshot.jobId === spec.jobId ? row.snapshot : null,
  };
}

export class JobStore {
  private dirty = new Map<string, StoredJob | null>();
  private indexed = new Map<string, boolean>();
  private timer?: ReturnType<typeof setTimeout>;
  private tail: Promise<void> = Promise.resolve();

  async load() {
    const { session, local } = chrome.storage;
    const [live, disk] = await Promise.all([
      readArea(session, sessionPrefix), local ? readArea(local, resumePrefix) : {},
    ]);
    const jobs = new Map<string, StoredJob>();
    for (const [key, value] of Object.entries(disk)) {
      if (!key.startsWith(resumePrefix)) continue;
      const job = decode(value, true);
      if (!job || key !== resumePrefix + job.spec.jobId) continue;
      this.indexed.set(job.spec.jobId, !!job.renewed);
      jobs.set(job.spec.jobId, job);
    }
    const legacy = live[legacyKey];
    if (Array.isArray(legacy)) {
      for (const value of legacy) {
        const job = decode(value, false);
        if (job) jobs.set(job.spec.jobId, job);
      }
    }
    for (const [key, value] of Object.entries(live)) {
      if (!key.startsWith(sessionPrefix)) continue;
      const job = decode(value, false);
      if (job && key === sessionPrefix + job.spec.jobId) jobs.set(job.spec.jobId, job);
    }
    // Reconcile a crash between the final session write and removal of the durable index.
    for (const [id, job] of jobs) {
      if (finished(job) && this.indexed.has(id)) this.dirty.set(id, job);
    }
    if (Array.isArray(legacy)) {
      this.dirty = new Map(jobs);
      await this.flush();
      await session.remove(legacyKey);
    } else if (this.dirty.size) await this.flush();
    return [...jobs.values()].sort((a, b) => a.created - b.created);
  }

  save(job: StoredJob, defer = false) {
    this.dirty.set(job.spec.jobId, job);
    if (!defer) return this.flush();
    this.timer ??= setTimeout(() => {
      void this.flush().catch(() => console.warn('[LinkSwift] queue storage unavailable'));
    }, 500);
  }

  remove(id: string) {
    this.dirty.set(id, null);
    return this.flush();
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.dirty;
    this.dirty = new Map();
    this.tail = this.tail.catch(() => undefined).then(async () => {
      const session: Record<string, StoredJob> = {};
      const index: Record<string, unknown> = {};
      const forget: string[] = [];
      const removed: string[] = [];
      for (const [id, job] of pending) {
        if (!job || finished(job)) {
          if (this.indexed.has(id)) forget.push(id);
        } else if (!job.incognito && this.indexed.get(id) !== !!job.renewed && (job.mode === 'home' || job.shareScope)) {
          const { spec, mode, origin, shareScope, created, tempSaved } = job;
          index[resumePrefix + id] = { spec, mode, origin, shareScope, created, tempSaved, renewed: !!job.renewed,
            fileMeta: refreshMetadata({ meta: job.fileMeta }, true) };
        }
        if (!job) removed.push(sessionPrefix + id);
        else {
          const { spec, snapshot, mode, origin, path, shareScope, providerTab, fileMeta, tempSaved, created, incognito, renewed } = job;
          session[sessionPrefix + id] = { spec, snapshot, mode, origin, path, shareScope, providerTab,
            fileMeta: finished(job) ? {} : fileMeta, tempSaved, created, incognito, renewed };
        }
      }
      const { local, session: area } = chrome.storage;
      if (local && Object.keys(index).length) {
        await local.set(index);
        for (const [key, value] of Object.entries(index)) {
          this.indexed.set(key.slice(resumePrefix.length), object(value).renewed === true);
        }
      }
      if (Object.keys(session).length) await area.set(session);
      if (removed.length) await area.remove(removed);
      if (forget.length) {
        await local.remove(forget.map((id) => resumePrefix + id));
        for (const id of forget) this.indexed.delete(id);
      }
    });
    return this.tail;
  }
}
