import type { SelectionError } from '../shared/messages';
import { isExpectedHash, isSha256, isSource, isUInt } from '@linkswift/protocol';
import type { Provider } from '@linkswift/protocol';
import { adapters } from '../adapters';
import type { Projection } from '../bridge/project';
import { projectPage } from '../bridge/project';
import type { Route } from '../shared/routes';
import { profile, safeUrl } from '../shared/routes';
import type { AdapterContext, ExpansionCursor, Resolution, ResolveOptions, Selection, TempSaved } from '../adapters';
import { cookieDiscovery, requestDestination, scopedCookies } from './cookies';
import { object } from './settings';

const liveDownloads: Record<Exclude<Provider, 'mockdrive'>, string[]> = {
  baidu: ['baidu.com', 'baidupcs.com'],
  aliyun: ['aliyundrive.com', 'aliyundrive.net', 'alipan.com', 'alicloudccp.com', 'aliyundrive.cloud'],
  mcloud: ['139.com', 'cmecloud.cn'],
  tcloud: ['189.cn'],
  xunlei: ['xunlei.com'],
  guangya: ['guangyapan.com', 'guangyacdn.com'],
  quark: ['quark.cn'],
  uc: ['uc.cn', 'ucweb.com'],
  '123pan': ['123pan.com', '123pan.cn', '123684.com', '123865.com', '123952.com', '123912.com', 'cjjd19.com'],
};

const metadata = [
  'path', 'accountId', 'userId', 'drive_id', 'driveId', 'contentID', 'contentSuffix', 'downloadUrl', 'shareId', 'kind',
  'resType', 'FileId', 'share_fid_token', 'shareFidToken', 'stoken', 'S3KeyFlag', 's3keyFlag', 'Etag', 'etag',
  'Type', 'ShareKey',
];
export function selections(value: unknown, errors: SelectionError[] = []): Selection[] {
  if (!Array.isArray(value) || value.length > 256) return [];
  return value.flatMap((raw, index): Selection[] => {
    const row = object(raw);
    if (typeof row.id !== 'string' || !row.id || row.id.length > 256 || /[\r\n\0]/.test(row.id) || !row.id.isWellFormed()) {
      errors.push({ index, field: 'id' });
      return [];
    }
    if (typeof row.name !== 'string' || !row.name || row.name.length > 1024 || row.name.includes('\0') || !row.name.isWellFormed()) {
      errors.push({ index, field: 'name' });
      return [];
    }
    const meta = object(row.meta);
    const allowed = Object.fromEntries(metadata.flatMap((key) => {
      const field = meta[key];
      return typeof field === 'string' && field.length <= 8192 ||
        typeof field === 'number' && Number.isFinite(field) || typeof field === 'boolean'
        ? [[key, field]] : [];
    }));
    const hash = row.expectedHash;
    const sha256 = isSha256(row.sha256) ? row.sha256 : null;
    return [{
      id: row.id, name: row.name, size: isUInt(row.size) ? row.size : null,
      sha256,
      ...(isExpectedHash(hash) && (hash.algorithm !== 'sha256' || !sha256 || hash.value === sha256) && { expectedHash: hash }),
      folder: row.folder === true, meta: allowed,
    }];
  });
}

export function isDownload(route: Route, url: URL, classroom: boolean) {
  if (classroom) return url.origin === route.page.origin;
  return route.provider !== 'mockdrive' && url.protocol === 'https:' && !url.port &&
    liveDownloads[route.provider].some((suffix) => url.hostname === suffix || url.hostname.endsWith('.' + suffix));
}

export function oauthKey(provider: Provider, origin: string) {
  return `linkswift.oauth.token.${provider}.${origin}`;
}

export async function loadProjection(route: Route, tabId: number, documentId: string | undefined, selection: boolean, fileIds?: string[]) {
  const args = [{ href: route.page.href, exactPage: route.mode === 'share', provider: route.provider, classroom: profile === 'classroom', selection, ...(fileIds ? { fileIds } : {}) }] as const;
  for (const delay of [0, 50, 100, 200, 400, 800]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
      world: 'MAIN',
      func: projectPage,
      args: [...args],
    });
    if (!result) throw new Error('The provider page changed');
    if (!result.listingPending) return result;
  }
  throw new Error('The provider listing did not load');
}

async function providerContext(
  route: Route, tabId: number, listing: Projection, fetcher: typeof fetch, options: ResolveOptions,
): Promise<AdapterContext> {
  const classroom = profile === 'classroom';
  const discovery = cookieDiscovery(chrome.cookies, tabId);
  const cookie = async (url: URL) => {
    const target = classroom && url.origin !== route.page.origin && url.protocol === 'https:'
      ? requestDestination(route, url, classroom) : url;
    let lookupOrigin: string | undefined;
    if (!classroom && !await chrome.permissions.contains({ origins: [target.origin + '/*'] })) {
      if (!isDownload(route, target, classroom) ||
        !await chrome.permissions.contains({ origins: [route.page.origin + '/*'] })) return [];
      lookupOrigin = route.page.origin;
    }
    return scopedCookies(chrome.cookies, route, target, tabId, classroom, lookupOrigin, discovery);
  };
  const key = oauthKey(route.provider, route.page.origin);
  const session = object((await chrome.storage.session.get(key))[key]);
  const storage = { ...listing.storage };
  if (typeof session.token === 'string' && Number(session.expires) > Date.now()) {
    if (route.provider === 'baidu') storage.baidu_access_token = session.token;
    if (route.provider === 'mockdrive') storage.mock_access_token = session.token;
  }
  return {
    page: route.page,
    mode: route.mode,
    ...options,
    storage,
    share: { ...listing.share, isShare: route.mode === 'share' },
    cookies: cookie,
    request: async (target, init = {}) => {
      const destination = requestDestination(route, target, classroom);
      const sso = route.provider === 'tcloud' && target.origin === 'https://api.cloud.189.cn' &&
        target.pathname === '/open/oauth2/ssoH5.action' && (init.method === 'GET' || !init.method);
      const headers = new Headers(init.headers);
      return fetcher(destination, {
        ...init, headers, redirect: sso ? 'follow' : 'error',
        credentials: sso && !classroom && !headers.has('Authorization') ? 'include' : 'omit',
      });
    },
  };
}

export async function expandSelection(route: Route, tab: number, projection: Projection, files: Selection[],
  fetcher: typeof fetch, cursor?: ExpansionCursor) {
  const { expand, expandPage } = adapters[route.provider];
  if (expandPage && (cursor || files.some(file => file.folder))) {
    return expandPage(files, await providerContext(route, tab, projection, fetcher, {}), cursor);
  }
  if (!expand || (route.provider !== 'aliyun' && !files.some((file) => file.folder))) return files;
  return expand(files, await providerContext(route, tab, projection, fetcher, {}));
}

export async function resolveProvider(
  route: Route, tabId: number, listing: Projection, files: Selection[], fetcher: typeof fetch, options: ResolveOptions = {},
) {
  const ctx = await providerContext(route, tabId, listing, fetcher, options);
  const data = await adapters[route.provider].resolve(files, ctx);

  return data.map((row) => {
    if (!row.source) return row;
    const url = safeUrl(row.source.url);
    const candidates = row.mirrors ?? row.mirror ?? row.source.mirrors ?? [];
    const mirrors = [...new Set(candidates)].filter(value => {
      const mirror = safeUrl(value);
      return mirror && mirror.href !== url?.href && isDownload(route, mirror, profile === 'classroom');
    }).slice(0, 8);
    const source = { ...row.source };
    if (mirrors.length) source.mirrors = mirrors;
    else delete source.mirrors;
    return url && isDownload(route, url, profile === 'classroom') && isSource(source) ? { ...row, source } :
      { file: row.file, source: null, error: 'PROVIDER_ERROR' } satisfies Resolution;
  });
}

export async function cleanupTempFiles(
  route: Route, tabId: number, listing: Projection, files: TempSaved[], fetcher: typeof fetch,
) {
  const adapter = adapters[route.provider];
  if (!adapter.cleanupTempFiles) throw new Error('Unsupported cleanup');
  await adapter.cleanupTempFiles(files, await providerContext(route, tabId, listing, fetcher, {}));
}
