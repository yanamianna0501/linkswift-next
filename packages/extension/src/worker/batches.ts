import type { Resolution, Selection } from '../adapters';
import type { BatchProgress } from '../shared/messages';
import type { Route } from '../shared/routes';
import { refreshMetadata } from './job-store';

export type PageBinding = { tab: number; document: string | undefined; href: string };
export function boundTo(entry: PageBinding, page: PageBinding) {
  return entry.tab === page.tab && entry.document === page.document && entry.href === page.href;
}

type Item = Selection | Resolution;
type Cursor = PageBinding & BatchProgress & { version?: string; size: number; after: number };
const keyFor = (tab: number, id: string) => 'linkswift.row.' + tab + '.batch.' + id;
const pageKey = (cursor: Cursor, offset: number) => keyFor(cursor.tab, cursor.id) + '.' + offset;
const running = new Set<string>();

function limits(route: Route) {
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
  if (files.length === items.length) return resolve(files);
  const results = files.length ? await resolve(files) : [];
  let index = 0;
  return items.map((item) => 'source' in item ? item : results[index++]);
}

export function firstGroup(route: Route, items: Item[]) {
  const { size, delay } = limits(route);
  return {
    items: items.slice(0, size),
    async stage(page: PageBinding, version?: string): Promise<BatchProgress | undefined> {
      if (items.length <= size) return;
      const progress = { id: crypto.randomUUID(), total: items.length, offset: size, delay };
      const cursor: Cursor = { ...page, ...progress, size, version, after: Date.now() + delay };
      const data: Record<string, unknown> = { [keyFor(page.tab, cursor.id)]: cursor };
      // Only queue file descriptors. Re-read authorization from the page on each pull.
      for (let offset = size; offset < items.length; offset += size) {
        data[pageKey(cursor, offset)] = items.slice(offset, offset + size).map((item) => {
          if ('source' in item) return { file: { ...item.file, meta: {} }, source: null, error: item.error };
          return { ...item, meta: refreshMetadata(item) };
        });
      }
      await chrome.storage.session.set(data);
      return progress;
    },
  };
}

async function cursorFor(page: PageBinding, id: string) {
  const key = keyFor(page.tab, id);
  const cursor = (await chrome.storage.session.get(key))[key] as Cursor | undefined;
  return cursor?.id === id && boundTo(cursor, page) ? cursor : undefined;
}

export async function stopBatch(page: PageBinding, id: string) {
  const cursor = await cursorFor(page, id);
  if (!cursor) return;
  const keys = [keyFor(page.tab, id)];
  for (let offset = cursor.offset; offset < cursor.total; offset += cursor.size) keys.push(pageKey(cursor, offset));
  await chrome.storage.session.remove(keys);
}

export async function nextGroup<T>(
  page: PageBinding, id: string, offset: unknown, resolve: (items: Item[]) => Promise<Resolution[]>,
  remember: (results: Resolution[], version?: string) => Promise<T>,
) {
  if (running.has(id)) return;
  running.add(id);
  try {
    const cursor = await cursorFor(page, id);
    if (!cursor || cursor.offset !== offset) return;
    const pending = pageKey(cursor, offset);
    const session = chrome.storage.session;
    const items = (await session.get(pending))[pending] as Item[] | undefined;
    if (!items?.length) return;
    const wait = Math.min(cursor.delay, cursor.after - Date.now());
    if (wait > 0) {
      await new Promise((done) => setTimeout(done, wait));
      if (!(await cursorFor(page, id))) return;
    }
    const results = await resolve(items);
    if (!(await cursorFor(page, id))) return;
    const rows = await remember(results, cursor.version);
    if (!(await cursorFor(page, id))) return;
    const next = offset + items.length;
    if (next >= cursor.total) {
      await session.remove([pending, keyFor(page.tab, id)]);
      return { rows };
    }
    const progress = { id, offset: next, total: cursor.total, delay: cursor.delay };
    await session.set({ [keyFor(page.tab, id)]: { ...cursor, ...progress, after: Date.now() + cursor.delay } });
    await session.remove(pending);
    return { rows, progress };
  } finally {
    running.delete(id);
  }
}
