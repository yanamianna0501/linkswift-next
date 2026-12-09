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

export async function scopedCookies(
  api: typeof chrome.cookies, route: Route, target: URL, tabId: number, classroom: boolean, lookupOrigin?: string,
): Promise<Source['cookies']> {
  const permitted = (classroom ? fixtures : names)[route.provider];
  if (!permitted || target.username || target.password) return [];
  if (classroom ? target.origin !== route.page.origin : target.protocol !== 'https:' || target.port ||
    !sameSite(route.page.hostname, target.hostname)) return [];
  const store = (await api.getAllCookieStores()).find((candidate) => candidate.tabIds.includes(tabId));
  if (!store) return [];
  const filter = { url: (lookupOrigin ?? target.origin) + target.pathname, storeId: store.id };
  const standard = (await api.getAll(filter)).filter((cookie) => !cookie.partitionKey);
  const frame = api.getPartitionKey ? await api.getPartitionKey({ tabId, frameId: 0 }).catch(() => null) : null;
  const key = frame?.partitionKey;
  const partitionKey = key?.topLevelSite && !key.hasCrossSiteAncestor ? key : undefined;
  const partitioned = partitionKey ? await api.getAll({ ...filter, partitionKey }) : [];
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
    for (const name of permitted) {
      if (result.some((saved) => saved.name === name)) continue;
      const details = { ...filter, name };
      if (partitionKey) {
        const cookie = await api.get({ ...details, partitionKey }).catch(() => null);
        if (cookie?.name === name && collect(cookie)) continue;
      }
      const cookie = await api.get(details).catch(() => null);
      if (cookie?.name === name && !cookie.partitionKey) collect(cookie);
    }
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
