import type { Expansion, ExpansionCursor, Resolution, Selection } from '../adapters';
import { AdapterError } from '../adapters/common';
import { shareDigest } from '../shared/identity';
import { removeSession, writeSession } from './session';
import type { BatchProgress, PublicRow } from '../shared/messages';
import type { Route } from '../shared/routes';
import { refreshMetadata } from './job-store';

export type PageBinding = { date?: string; tab: number; document: string | undefined; href: string };
export function boundTo(entry: PageBinding, page: PageBinding) {
  return entry.tab === page.tab && entry.document === page.document && entry.href === page.href;
}

type Item = Selection | Resolution;
type Cursor = PageBinding & BatchProgress & { expansion?: ExpansionCursor; version?: string; size: number; after: number;
  discardAfter: number; replay?: { offset: number; rows: PublicRow[]; progress?: BatchProgress };
};
const keyFor = (tab: number, id: string) => 'linkswift.row.' + tab + '.batch.' + id;
const pageKey = (cursor: Cursor, offset: number) => keyFor(cursor.tab, cursor.id) + '.' + offset;
const running = new Map<string, Promise<unknown>>();

function serialize<T>(id: string, work: () => Promise<T>) {
  const previous = running.get(id) ?? Promise.resolve();
  const next = previous.then(work, work).finally(() => {
    if (running.get(id) === next) running.delete(id);
  });
  running.set(id, next);
  return next;
}

type ProviderRoute = Pick<Route, 'provider' | 'mode'>;

export function limits(route: ProviderRoute) {
  switch (route.provider) {
    case 'aliyun': return { size: 3, delay: 1000 };
    case 'quark':
    case 'uc': return { size: 15, delay: 1000 };
    case 'baidu': return { size: route.mode === 'home' ? 50 : 12, delay: 0 };
    case 'mockdrive': return { size: 100, delay: 0 };
    default: return { size: 12, delay: 0 };
  }
}

const nextRefresh = new Map<Route['provider'], number>();

// Share a single provider window across tabs, dispatch groups, and job renewals.
export function paceRefresh<T extends Resolution>(route: ProviderRoute, work: () => Promise<T[]>) {
  const { provider } = route;
  const { delay } = limits(route);
  return serialize('refresh.' + provider, async () => {
    const wait = (nextRefresh.get(provider) ?? 0) - Date.now();
    // A timeout larger than the signed 32-bit timer range fires immediately.
    if (wait > 2_147_483_647) throw new AdapterError('QUOTA', true, wait);
    if (wait > 0) await new Promise(done => setTimeout(done, wait));
    let cooldown = delay;
    try {
      const results = await work();
      // Adapters can convert a transport error into individual failed rows.
      for (const row of results) cooldown = Math.max(cooldown, row.retryAfterMs ?? 0);
      return results;
    } catch (error) {
      if (error instanceof AdapterError && error.retryable) {
        cooldown = Math.max(delay, error.retryAfterMs ?? 1000);
      }
      throw error;
    } finally {
      if (cooldown) nextRefresh.set(provider, Date.now() + cooldown);
      else nextRefresh.delete(provider);
    }
  });
}

export async function resolveItems(items: Item[], resolve: (files: Selection[]) => Promise<Resolution[]>) {
  const files = items.filter((item): item is Selection => !('source' in item));
  if (!items.length) return [];
  if (files.length === items.length) return resolve(files);
  const results = files.length ? await resolve(files) : [];
  let index = 0;
  return items.map((item) => 'source' in item ? item : results[index++]);
}

async function descriptor(item: Selection, root = false) {
  const meta = refreshMetadata(item, true);
  const digest = await shareDigest(item.meta);
  if (digest) meta.shareDigest = digest;
  if (root && item.folder && typeof item.meta?.path === 'string') meta.path = item.meta.path;
  return { ...item, meta };
}

async function stageDescriptors(cursor: Cursor, items: Item[], start: number) {
  const data: Record<string, unknown> = {};
  if (cursor.expansion) {
    cursor.expansion.remaining = await Promise.all(cursor.expansion.remaining.map(file => descriptor(file, true)));
  }
  for (let offset = 0; offset < items.length; offset += cursor.size) {
    data[pageKey(cursor, start + offset)] = await Promise.all(items.slice(offset, offset + cursor.size).map(async item => {
      if ('source' in item) return { file: { ...item.file, meta: {} }, source: null, error: item.error };
      return descriptor(item);
    }));
  }
  return data;
}

// Schedule long server cooldowns in the content script so the service worker
// can sleep. The persisted timestamp also protects against an early resume.
function listingDelay(delay: number, expansion?: ExpansionCursor) {
  return Math.max(delay, Math.min(3_600_000, (expansion?.retryAt ?? 0) - Date.now()));
}

export function firstGroup(route: Route, expanded: Item[] | Expansion) {
  const { size, delay } = limits(route);
  const { items, cursor: expansion } = Array.isArray(expanded) ? { items: expanded, cursor: undefined } : expanded;
  // Keep one descriptor in reserve so an empty last listing still has a row to return.
  const offset = expansion ? Math.min(size, Math.max(0, items.length - 1)) : Math.min(size, items.length);
  return {
    items: items.slice(0, offset),
    async stage(page: PageBinding, version?: string, valid?: () => boolean): Promise<BatchProgress | undefined> {
      if (!expansion && items.length <= size) return;
      const progress = { id: crypto.randomUUID(), total: Math.max(offset + 1, items.length), offset, delay,
        ...(expansion && { listingDone: false, totalKnown: false }) };
      const cursor: Cursor = { ...page, ...progress, size, version, expansion,
        after: Date.now() + delay, discardAfter: Date.now() + 3_600_000 };
      const data = await stageDescriptors(cursor, items.slice(offset), offset);
      data[keyFor(page.tab, cursor.id)] = cursor;
      await writeSession(data, valid);
      return { ...progress, delay: listingDelay(delay, expansion) };
    },
  };
}

async function cursorFor(page: PageBinding, id: string) {
  const key = keyFor(page.tab, id);
  const cursor = (await chrome.storage.session.get(key))[key] as Cursor | undefined;
  if (cursor?.id !== id || !boundTo(cursor, page)) return;
  if (Date.now() < cursor.discardAfter) return cursor;
  await discard(cursor);
}

function discard(cursor: Cursor) {
  const keys = [keyFor(cursor.tab, cursor.id)];
  for (let offset = cursor.offset; offset < cursor.total; offset += cursor.size) keys.push(pageKey(cursor, offset));
  return removeSession(keys);
}

export function stopBatch(page: PageBinding, id: string) {
  return serialize(id, async () => {
    const cursor = await cursorFor(page, id);
    if (!cursor) return;
    await discard(cursor);
  });
}

export function nextGroup(
  page: PageBinding, id: string, offset: unknown, resolve: (items: Item[]) => Promise<Resolution[]>,
  remember: (results: Resolution[], version: string | undefined,
    commit: (rows: PublicRow[]) => Record<string, unknown>) => Promise<PublicRow[]>,
  expand?: (cursor: ExpansionCursor) => Promise<Expansion>,
) {
  return serialize(id, async () => {
    const cursor = await cursorFor(page, id);
    if (!cursor) return;
    const key = keyFor(page.tab, id);
    const session = chrome.storage.session;
    if (cursor.offset >= cursor.total && offset === cursor.total) {
      await removeSession(key);
      return;
    }
    if (cursor.replay && cursor.replay.offset === offset) {
      const { rows, progress } = cursor.replay;
      return { rows, progress };
    }
    if (cursor.offset !== offset) return;
    const pending = pageKey(cursor, offset);
    const items = (await session.get(pending))[pending] as Item[] | undefined ?? [];
    if (!items.length && !cursor.expansion) return;
    page.date = cursor.date;
    const wait = Math.min(cursor.delay, cursor.after - Date.now());
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    if (!(await cursorFor(page, id))) return;
    let staged: Record<string, unknown> = {};
    if (cursor.expansion && (!items.length || offset + items.length >= cursor.total)) {
      if (!expand) return;
      // Fetch only when the current window runs out. Empty intermediate folders
      // may require multiple bounded pulls to produce the next visible row.
      do {
        const next = await expand(cursor.expansion);
        if (!(await cursorFor(page, id))) return;
        items.push(...next.items);
        cursor.expansion = next.cursor;
      } while (cursor.expansion && !cursor.expansion.retryAt && items.length <= 1);
      cursor.total = offset + Math.max(cursor.expansion ? 1 : 0, items.length);
      const take = Math.min(cursor.size, Math.max(0, items.length - (cursor.expansion ? 1 : 0)));
      staged = await stageDescriptors(cursor, items.splice(take), offset + take);
    }
    const results = await resolve(items);
    if (!(await cursorFor(page, id))) return;
    const next = offset + items.length;
    const progress = next < cursor.total ? {
      id, offset: next, total: cursor.total, delay: listingDelay(cursor.delay, cursor.expansion),
      ...(cursor.expansion && { listingDone: false, totalKnown: false }) } : undefined;
    if (next === offset && progress) {
      // Nothing was delivered. Keep the reserve and allow the same offset to
      // advance after Retry-After, without replaying an empty result forever.
      await remember([], cursor.version, () => ({ ...staged, [key]: cursor }));
      return { rows: [], progress };
    }
    // One session commit publishes the new row bindings and the replay cursor.
    const rows = await remember(results, cursor.version, (rows) => ({
      ...staged,
      [key]: { ...cursor, offset: next, after: Date.now() + cursor.delay,
        discardAfter: Date.now() + (progress ? 3_600_000 : 60_000), replay: { offset, rows, progress } },
    }));
    // The committed replay already supersedes this descriptor. A failed cleanup
    // can be retried on stop or quota reclamation without losing the response.
    await removeSession(pending).catch(() => undefined);
    return { rows, progress };
  });
}
