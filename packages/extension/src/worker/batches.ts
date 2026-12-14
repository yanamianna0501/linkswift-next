import type { Resolution, Selection } from '../adapters';
import { shareDigest } from '../shared/identity';
import { removeSession, writeSession } from './session';
import type { BatchProgress, PublicRow } from '../shared/messages';
import type { Route } from '../shared/routes';
import { refreshMetadata } from './job-store';

export type PageBinding = { tab: number; document: string | undefined; href: string };
export function boundTo(entry: PageBinding, page: PageBinding) {
  return entry.tab === page.tab && entry.document === page.document && entry.href === page.href;
}

type Item = Selection | Resolution;
type Cursor = PageBinding & BatchProgress & { version?: string; size: number; after: number;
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

export function limits(route: Route) {
  switch (route.provider) {
    case 'aliyun': return { size: 3, delay: 1000 };
    case 'quark':
    case 'uc': return { size: 15, delay: 1000 };
    case 'baidu': return { size: route.mode === 'home' ? 50 : 12, delay: 0 };
    case 'mockdrive': return { size: 100, delay: 0 };
    default: return { size: 12, delay: 0 };
  }
}

export async function resolveItems(items: Item[], resolve: (files: Selection[]) => Promise<Resolution[]>) {
  const files = items.filter((item): item is Selection => !('source' in item));
  if (!items.length) return [];
  if (files.length === items.length) return resolve(files);
  const results = files.length ? await resolve(files) : [];
  let index = 0;
  return items.map((item) => 'source' in item ? item : results[index++]);
}

export function firstGroup(route: Route, items: Item[]) {
  const { size, delay } = limits(route);
  return {
    items: items.slice(0, size),
    async stage(page: PageBinding, version?: string, valid?: () => boolean): Promise<BatchProgress | undefined> {
      if (items.length <= size) return;
      const progress = { id: crypto.randomUUID(), total: items.length, offset: size, delay };
      const cursor: Cursor = { ...page, ...progress, size, version, after: Date.now() + delay, discardAfter: Date.now() + 3_600_000 };
      const data: Record<string, unknown> = { [keyFor(page.tab, cursor.id)]: cursor };
      // Only queue file descriptors. Re-read authorization from the page on each pull.
      for (let offset = size; offset < items.length; offset += size) {
        data[pageKey(cursor, offset)] = await Promise.all(items.slice(offset, offset + size).map(async (item) => {
          if ('source' in item) return { file: { ...item.file, meta: {} }, source: null, error: item.error };
          const meta = refreshMetadata(item, true);
          const digest = await shareDigest(item.meta);
          if (digest) meta.shareDigest = digest;
          return { ...item, meta };
        }));
      }
      await writeSession(data, valid);
      return progress;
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
  for (let offset = cursor.size; offset < cursor.total; offset += cursor.size) keys.push(pageKey(cursor, offset));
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
    const items = (await session.get(pending))[pending] as Item[] | undefined;
    if (!items?.length) return;
    const wait = Math.min(cursor.delay, cursor.after - Date.now());
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    if (!(await cursorFor(page, id))) return;
    const results = await resolve(items);
    if (!(await cursorFor(page, id))) return;
    const next = offset + items.length;
    const progress = next < cursor.total ? { id, offset: next, total: cursor.total, delay: cursor.delay } : undefined;
    // One session commit publishes the new row bindings and the replay cursor.
    const rows = await remember(results, cursor.version, (rows) => ({
      [key]: { ...cursor, offset: next, after: Date.now() + cursor.delay,
        discardAfter: Date.now() + (progress ? 3_600_000 : 60_000), replay: { offset, rows, progress } },
    }));
    // The committed replay already supersedes this descriptor. A failed cleanup
    // can be retried on stop or quota reclamation without losing the response.
    await removeSession(pending).catch(() => undefined);
    return { rows, progress };
  });
}
