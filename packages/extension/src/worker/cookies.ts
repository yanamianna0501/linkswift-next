import { Semaphore } from './semaphore';
import { isSource } from '@linkswift/protocol';
import type { Provider, Source } from '@linkswift/protocol';
import { providerApi } from '../shared/routes';
import type { Route } from '../shared/routes';

const names: Partial<Record<Provider, readonly string[]>> = {
  baidu: ['BAIDUID', 'BDCLND'],
  mcloud: ['authorization'],
  quark: ['__pugs', '__pus', '__puus', '__kp'],
  uc: ['__pus', '__puus', '__uid', 'tfstk', '__puid', '__pus1'],
};
const fixtures: Partial<Record<Provider, readonly string[]>> = {
  baidu: ['BAIDUID', 'BDCLND'],
  mcloud: ['authorization'],
  quark: ['mock_session'],
  uc: ['mock_session'],
  mockdrive: ['mock_session'],
};
function belongs(domain: string, host: string) {
  return host === domain || (domain.startsWith('.') && (host === domain.slice(1) || host.endsWith(domain)));
}

function sameSite(page: string, target: string) {
  const sites = ['baidu.com', '139.com', 'quark.cn', 'uc.cn'];
  return page === target || sites.some((site) =>
    belongs('.' + site, page) && belongs('.' + site, target));
}

const reads = new Semaphore(6);

export function cookieDiscovery(api: typeof chrome.cookies, tabId: number) {
  let store: Promise<chrome.cookies.CookieStore | undefined> | undefined;
  let frame: Promise<{ partitionKey: chrome.cookies.CookiePartitionKey } | null> | undefined;
  return {
    scopes: new Map<string, Promise<Source['cookies']>>(),
    store: () => store ??= api.getAllCookieStores().then((stores) => stores.find((item) => item.tabIds.includes(tabId))),
    frame: () => frame ??= api.getPartitionKey ? api.getPartitionKey({ tabId, frameId: 0 }).catch(() => null) : Promise.resolve(null),
  };
}

export async function scopedCookies(
  api: typeof chrome.cookies, route: Route, target: URL, tabId: number, classroom: boolean, lookupOrigin?: string,
  discovery = cookieDiscovery(api, tabId),
): Promise<Source['cookies']> {
  const permitted = (classroom ? fixtures : names)[route.provider];
  if (!permitted || target.username || target.password) return [];
  if (classroom ? target.origin !== route.page.origin : target.protocol !== 'https:' || target.port ||
    !sameSite(route.page.hostname, target.hostname)) return [];
  const store = await discovery.store();
  if (!store) return [];
  const filter = { url: (lookupOrigin ?? target.origin) + target.pathname, storeId: store.id };
  const frame = await discovery.frame();
  const key = frame?.partitionKey;
  const partitionKey = key?.topLevelSite && !key.hasCrossSiteAncestor ? key : undefined;
  const scope = JSON.stringify([permitted, filter, target.origin, partitionKey]);
  let query = discovery.scopes.get(scope);
  if (!query) {
    query = readScope(api, target, permitted, filter, partitionKey);
    discovery.scopes.set(scope, query);
    void query.catch(() => discovery.scopes.delete(scope));
  }
  return (await query).slice();
}

async function readScope(api: typeof chrome.cookies, target: URL, permitted: readonly string[],
  filter: { url: string; storeId: string }, partitionKey?: chrome.cookies.CookiePartitionKey) {
  const standard = (await reads.run(() => api.getAll(filter))).filter((cookie) => !cookie.partitionKey);
  const partitioned = partitionKey ? await reads.run(() => api.getAll({ ...filter, partitionKey })) : [];
  const result: Source['cookies'] = [];
  const collect = (cookie: chrome.cookies.Cookie) => {
    if (!permitted.includes(cookie.name) || !belongs(cookie.domain, target.hostname) ||
      (cookie.hostOnly && cookie.domain !== target.hostname) ||
      !belongsCookiePath(cookie.path, target.pathname) ||
      (cookie.secure && target.protocol !== 'https:') ||
      result.some((saved) => saved.name === cookie.name)) return false;
    if (cookie.partitionKey && (
      cookie.partitionKey.hasCrossSiteAncestor ||
      cookie.partitionKey.topLevelSite !== partitionKey?.topLevelSite
    )) return false;
    const entry = { name: cookie.name, value: cookie.value };
    if (!isSource({ url: target.href, headers: [], cookies: [entry] })) return false;
    result.push(entry);
    return true;
  };
  for (const cookie of [...partitioned, ...standard]) collect(cookie);

  if (typeof api.get === 'function') {
    await Promise.all(permitted.map(async (name) => {
      if (result.some((saved) => saved.name === name)) return;
      const details = { ...filter, name };
      if (partitionKey) {
        const cookie = await reads.run(() => api.get({ ...details, partitionKey })).catch(() => null);
        if (cookie?.name === name && cookie.partitionKey && collect(cookie)) return;
      }
      const cookie = await reads.run(() => api.get(details)).catch(() => null);
      if (cookie?.name === name && !cookie.partitionKey) collect(cookie);
    }));
    result.sort((a, b) => permitted.indexOf(a.name) - permitted.indexOf(b.name));
  }
  return result;
}

function belongsCookiePath(path: string, targetPath: string) {
  return path === targetPath || targetPath.startsWith(path.endsWith('/') ? path : path + '/');
}

export function requestDestination(route: Route, target: URL, classroom: boolean): URL {
  if (target.username || target.password) throw new Error('Denied API origin');
  if (classroom && target.origin === route.page.origin) return target;
  if (!providerApi(route.provider, target)) throw new Error('Denied API origin');
  return classroom ? new URL(`/replay/${route.provider}${target.pathname}${target.search}`, route.page.origin) : target;
}
