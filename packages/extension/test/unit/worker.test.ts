import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Event as ProgressEvent, Reply, Request, Snapshot } from '@linkswift/protocol';
import type { Resolution } from '../../src/adapters';
import { detectRoute } from '../../src/shared/routes';
import { requestDestination, scopedCookies } from '../../src/worker/cookies';
import { browserFetch } from '../../src/worker/http';
import { createLogger } from '../../src/worker/logger';
import { contentSender, oauthSender, uiSender } from '../../src/worker/sender';
import { exportHeaders } from '../../src/worker/export-headers';
import { migrateSettings, probeProfile, SettingsStore } from '../../src/worker/settings';
import { DebugTransport, NativeTransport, probeEngine } from '../../src/worker/transport';
import { JobQueue } from '../../src/worker/jobs';
import { handleReplay } from '../../../../mock-drive/src/providers.mjs';
import type { PageMessage, ReplyData, UIMessage } from '../../src/shared/messages';

const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
const id = 'b25fbc03-8a90-4f31-a19b-711cf02bf01a';
const jobId = 'f331bd84-ab88-4945-95d0-3f911a2012d2';
const area = (initial: Record<string, unknown> = {}) => {
  const state = structuredClone(initial);
  return {
    state,
    get: vi.fn(async (key: string | null) => structuredClone(key === null ? state : { [key]: state[key] })),
    set: vi.fn(async (updates: Record<string, unknown>) => { Object.assign(state, structuredClone(updates)); }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key];
    }),
  };
};
const snapshot = (seq: string, phase: Snapshot['phase'] = 'downloading'): Snapshot => ({
  jobId, seq, phase, mode: 'range', committedBytes: '0', totalBytes: '1', bytesPerSecond: 0, etaSeconds: null,
  chunkCounts: { inFlight: 0, pending: 1, committed: 0 }, sha256: null, error: null,
});
afterEach(() => vi.unstubAllGlobals());

describe('settings migration and serialized writes', () => {
  it('fills missing and scalar state and migrates the selected legacy RPC profile', () => {
    const config = migrateSettings({
      rpc: { aria2: 7 }, debug: false, cli: 'malformed', setting_aria2_rpc: [
        { domain: 'http://localhost', port: 16800, path: '/inactive' },
        { default: true, domain: 'http://localhost', port: 15700, path: '/rpc', secret: 'legacy-secret' },
      ],
    });
    expect(config.rpc.aria2.endpoint).toBe('http://127.0.0.1:15700/rpc');
    expect(config.debug.enabled).toBe(false);
    expect(config.cli.shell).toBe('bash');
    expect(JSON.stringify(config)).not.toContain('legacy-secret');
  });

  it('adds Motrix defaults to stored settings and preserves existing RPC profiles', () => {
    const rpc = {
      aria2: { endpoint: 'http://127.0.0.1:6800/jsonrpc', directory: '/tmp/aria2', username: '' },
      abdm: { endpoint: 'http://127.0.0.1:15152/start-headless-download', directory: '/tmp/abdm', username: '' },
      idm: { endpoint: 'http://127.0.0.1:1002/', directory: '', username: '' },
      bitcomet: { endpoint: 'http://127.0.0.1:8081/panel/task_add_httpftp_result', directory: '/tmp/bitcomet', username: 'user' },
    };
    expect(migrateSettings({ version: 1, exporter: 'aria2', rpc })).toMatchObject({
      externalDownloader: 'aria2',
      rpc: { ...rpc, motrix: { endpoint: 'http://127.0.0.1:16800/jsonrpc', directory: '', username: '' } },
    });
  });

  it.each(['motrix', 'aria2', 'abdm', 'idm', 'bitcomet', 'cli', undefined])(
    'migrates the v1 exporter %s and preserves explicit new defaults', (exporter) => {
      expect(migrateSettings({ version: 1, exporter })).toMatchObject({
        version: 2, downloadMode: 'auto', externalDownloader: exporter && exporter !== 'cli' ? exporter : 'none',
      });
      expect(migrateSettings({ version: 1, exporter, downloadMode: 'browser', externalDownloader: 'none' }))
        .toMatchObject({ downloadMode: 'browser', externalDownloader: 'none' });
      expect(migrateSettings(undefined)).toMatchObject({ downloadMode: 'auto', externalDownloader: 'none' });
    },
  );

  it('requires a valid IDM client ID and saves the profile and its secret together', async () => {
    const local = area();
    const session = area();
    const store = new SettingsStore(local, session);
    const patch = { externalDownloader: 'idm' };
    await expect(store.update(patch)).rejects.toThrow('IDM Client ID');
    await expect(store.update(patch, { key: 'idm', value: 'invalid/id' })).rejects.toThrow('IDM Client ID');
    expect(local.set).not.toHaveBeenCalled();
    expect(session.set).not.toHaveBeenCalled();

    await expect(store.update(patch, { key: 'idm', value: 'valid-id_12' })).resolves.toMatchObject(patch);
    expect(local.set).toHaveBeenCalledExactlyOnceWith({
      'linkswift.settings': expect.objectContaining(patch), 'linkswift.secret.idm': 'valid-id_12',
    });
    await expect(store.update({ ...patch, persistRpcSecrets: false })).resolves.toMatchObject(patch);
    await expect(store.getSecret('idm')).resolves.toBe('valid-id_12');
    await expect(store.update({}, { key: 'idm', value: '' })).rejects.toThrow('IDM Client ID');
  });

  it.each(['http://localhost:6800', 'http://127.1:80', 'http://127.0.0.1:0', 'http://127.0.0.1/a?token',
    'http://127.0.0.1/a#', 'http://127.0.0.1/%zz', 'http://127.0.0.1/a b', '', null])(
    'rejects invalid endpoint %s for both testing and saving without writing a secret', async (endpoint) => {
      const local = area();
      const store = new SettingsStore(local, area());
      expect(probeProfile('aria2', (await store.get()).rpc.aria2, { endpoint })).toBeNull();
      await expect(store.update({ rpc: { aria2: { endpoint } } }, { key: 'aria2', value: 'new' })).rejects.toThrow('RPC');
      expect(local.set).not.toHaveBeenCalled();
    });

  it('rolls back staged session keys when committing an RPC endpoint fails', async () => {
    const local = area({ 'linkswift.settings': { persistRpcSecrets: false } });
    const session = area({ 'linkswift.secret.aria2': 'old' });
    const store = new SettingsStore(local, session);
    local.set.mockRejectedValueOnce(new Error('quota'));
    await expect(store.update({ rpc: { aria2: { endpoint: 'http://127.0.0.1:9999/' } } },
      [{ key: 'aria2', value: 'new' }, { key: 'motrix', value: 'new' }])).rejects.toThrow('quota');
    expect(session.state).toEqual({ 'linkswift.secret.aria2': 'old' });
    expect((await store.get()).rpc.aria2.endpoint).toContain('16800');
  });

  it('serializes overlapping settings updates and recovers after a failed write', async () => {
    const storage = area({ 'linkswift.settings': { rpc: false } });
    const store = new SettingsStore(storage, area());
    storage.set.mockRejectedValueOnce(new Error('failed'));
    await expect(store.update({ externalDownloader: 'abdm' })).rejects.toThrow('failed');
    await Promise.all([
      store.update({ rpc: { aria2: { endpoint: 'http://127.0.0.1:1234/jsonrpc' } } }),
      store.update({ rpc: { aria2: { directory: '/tmp/downloads' } } }),
      store.update({ cli: { shell: 'powershell' } }),
    ]);
    expect(await store.get()).toMatchObject({
      rpc: { aria2: { endpoint: 'http://127.0.0.1:1234/jsonrpc', directory: '/tmp/downloads' } },
      cli: { shell: 'powershell', tool: 'curl' },
    });
  });

  it('trims stored Baidu client IDs and allows clearing a saved override', async () => {
    const storage = area({ 'linkswift.settings': { baiduClientId: ' old-client ' } });
    const store = new SettingsStore(storage, area());
    expect((await store.get()).baiduClientId).toBe('old-client');
    expect((await store.update({ baiduClientId: ' custom-client ' })).baiduClientId).toBe('custom-client');
    await store.update({ baiduClientId: '' });
    expect(storage.state['linkswift.settings']).toMatchObject({ baiduClientId: '' });
  });
});

describe('Baidu OAuth', () => {
  it.each([
    { clientId: '', expected: 'omiOnr2tYnN9vSyDErcVFWpPU2mZA7YO' },
    { clientId: ' \t ', expected: 'omiOnr2tYnN9vSyDErcVFWpPU2mZA7YO' },
    { clientId: ' custom-client ', expected: 'custom-client' },
  ])('opens live consent with client ID "$clientId"', async ({ clientId, expected }) => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    vi.resetModules();
    const { beginOAuth } = await import('../../src/worker/oauth');
    const route = detectRoute('https://pan.baidu.com/disk/main', 'live')!;
    const create = vi.fn<(options: { url: string }) => Promise<{ id: number }>>().mockResolvedValue({ id: 9 });
    const session = area();
    vi.stubGlobal('chrome', { tabs: { create }, storage: { session } });

    expect(await beginOAuth(route, clientId)).toBe(true);
    const target = new URL(create.mock.calls[0]![0].url);
    expect(target.origin + target.pathname).toBe('https://openapi.baidu.com/oauth/2.0/authorize');
    expect(target.searchParams.get('client_id')).toBe(expected);
    expect(target.searchParams.get('redirect_uri')).toBe('oob');
    expect(session.state['linkswift.oauth.pending.9']).toMatchObject({
      state: target.searchParams.get('state'), redirectUri: 'oob', origin: route.page.origin, provider: 'baidu',
    });
  });

  it('reports a rejected callback to the initiating document without forwarding the fragment', async () => {
    vi.resetModules();
    const { beginOAuth, completeOAuth } = await import('../../src/worker/oauth');
    const route = detectRoute('http://127.0.0.1:1234/ui/mockdrive/home')!;
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const tabs = { create: async () => ({ id: 9 }), sendMessage };
    vi.stubGlobal('chrome', { tabs, storage: { session: area() } });
    await beginOAuth(route, '', { tab: 5, document: 'original' });
    const callback = new URL('/oauth/callback#state=bad&access_token=private', route.page);
    expect(await completeOAuth(9, callback)).toBe(false);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(5, { type: 'oauth.result', ok: false }, { documentId: 'original' });
  });

  it('uses the local consent endpoint and classroom client ID in classroom mode', async () => {
    vi.resetModules();
    const { beginOAuth } = await import('../../src/worker/oauth');
    const route = detectRoute('http://127.0.0.1:2345/ui/mockdrive/home')!;
    const create = vi.fn<(options: { url: string }) => Promise<{ id: number }>>().mockResolvedValue({ id: 9 });
    vi.stubGlobal('chrome', { tabs: { create }, storage: { session: area() } });

    expect(await beginOAuth(route, 'custom-client')).toBe(true);
    const target = new URL(create.mock.calls[0]![0].url);
    expect(target.origin + target.pathname).toBe(route.page.origin + '/oauth/authorize');
    expect(target.searchParams.get('client_id')).toBe('linkswift-classroom');
    expect(target.searchParams.get('redirect_uri')).toBe(route.page.origin + '/oauth/callback');
  });
});

describe('worker trust and credential scope', () => {
  const content = {
    id: extensionId, frameId: 0, documentLifecycle: 'active', tab: { id: 8 },
    url: 'http://127.0.0.1:2345/ui/quark/home', origin: 'http://127.0.0.1:2345',
  } as chrome.runtime.MessageSender;

  it('rejects a tab that navigated to another origin or an unsupported path', () => {
    for (const url of ['http://127.0.0.1:9999/ui/mcloud/home', content.origin + '/api/mcloud/files']) {
      const tab = { ...content.tab!, url };
      expect(contentSender({ ...content, tab, origin: undefined }, extensionId)).toBeNull();
    }
  });

  it('rejects cross-frame, mismatched origin, unauthorized routes and foreign extensions', () => {
    expect(contentSender(content, extensionId)?.provider).toBe('quark');
    expect(contentSender({ ...content, frameId: 1 }, extensionId)).toBeNull();
    expect(contentSender({ ...content, documentLifecycle: 'cached' }, extensionId)).toBeNull();
    expect(contentSender({ ...content, id: 'other' }, extensionId)).toBeNull();
    expect(contentSender({ ...content, origin: 'http://127.0.0.1:1' }, extensionId)).toBeNull();
    expect(contentSender({ ...content, url: 'http://127.0.0.1:2345/api/quark/files' }, extensionId)).toBeNull();
    expect(uiSender({ id: extensionId, url: `chrome-extension://${extensionId}/popup.html` }, extensionId)).toBe(true);
    expect(uiSender({ id: extensionId, url: `chrome-extension://${extensionId}/sidepanel.html?tab=settings` }, extensionId)).toBe(true);
    expect(uiSender({ id: extensionId, url: `chrome-extension://${extensionId}/popup.html#settings` }, extensionId)).toBe(true);
    expect(uiSender({ ...content, url: `chrome-extension://${extensionId}/other.html` }, extensionId)).toBe(false);
    expect(oauthSender({ ...content, url: content.origin + '/oauth/callback#state=expected' }, extensionId)?.pathname)
      .toBe('/oauth/callback');
  });

  it('reads an HttpOnly cookie from the sender store and filters names, paths, and partitions', async () => {
    const route = detectRoute(content.url!)!;
    const certificate = { domain: '127.0.0.1', hostOnly: true, httpOnly: true, secure: false, path: '/' };
    const getAll = vi.fn(async ({ partitionKey }: chrome.cookies.GetAllDetails) => partitionKey ? [
      { ...certificate, name: 'mock_session', value: 'other-partition', partitionKey: { topLevelSite: 'http://wrong.site' } },
    ] : [
      { ...certificate, name: 'mock_session', value: 'bad-path', path: '/unrelated' },
      { ...certificate, name: 'mock_session', value: 'fixture' },
      { ...certificate, name: 'irrelevant', value: 'secret' },
    ]);
    const cookies = {
      getAll, getAllCookieStores: async () => [{ id: 'other', tabIds: [9] }, { id: 'sender', tabIds: [8] }],
      getPartitionKey: async () => ({ partitionKey: { topLevelSite: 'http://127.0.0.1', hasCrossSiteAncestor: false } }),
    } as unknown as typeof chrome.cookies;
    const target = new URL('/replay/quark/fixture', route.page);
    expect(await scopedCookies(cookies, route, target, 8, true)).toEqual([{ name: 'mock_session', value: 'fixture' }]);
    expect(getAll.mock.calls[0][0]).toMatchObject({ url: target.href, storeId: 'sender' });
    expect(await scopedCookies(cookies, route, new URL('http://127.0.0.1:9/replay/quark/fixture'), 8, true)).toEqual([]);
    expect(() => requestDestination(route, new URL('https://untrusted.invalid/private'), true)).toThrow('Denied');
    expect(requestDestination(route, new URL('https://drive-pc.quark.cn/1/download?ve=1'), true).href)
      .toBe(content.origin + '/replay/quark/1/download?ve=1');
  });

  it.each([
    { bulk: 'empty', hasBulkCookie: false },
    { bulk: 'partial', hasBulkCookie: true },
  ])('reads missing HttpOnly cookies by name when the bulk lookup is $bulk', async ({ hasBulkCookie }) => {
    const route = detectRoute('https://pan.quark.cn/list', 'live')!;
    const target = new URL('https://drive-pc.quark.cn/1/download?ve=1');
    const filter = { url: target.origin + target.pathname, storeId: 'sender' };
    const partitionKey = { topLevelSite: 'https://quark.cn', hasCrossSiteAncestor: false };
    const cookie = { domain: '.quark.cn', hostOnly: false, httpOnly: true, secure: true, path: '/1' };
    const bulkCookie = { name: '__pugs', value: 'bulk' };
    const getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) =>
      hasBulkCookie && !details.partitionKey ? [{ ...cookie, ...bulkCookie }] : []);
    const get = vi.fn(async ({ name, partitionKey: key }: chrome.cookies.CookieDetails) => {
      if (name === '__pus' && key) throw new Error('Partition lookup unavailable');
      if (name === '__pus') return { ...cookie, name, value: 'standard' };
      if (name === '__puus' && key) return { ...cookie, name, value: 'partitioned', partitionKey: key };
      if (name === '__kp' && !key) return { ...cookie, name, value: 'bad-path', path: '/10' };
      return null;
    });
    const cookies = {
      get, getAll, getAllCookieStores: async () => [{ id: 'other', tabIds: [9] }, { id: 'sender', tabIds: [8] }],
      getPartitionKey: async () => ({ partitionKey }),
    } as unknown as typeof chrome.cookies;

    expect(await scopedCookies(cookies, route, target, 8, false)).toEqual([
      ...(hasBulkCookie ? [bulkCookie] : []),
      { name: '__pus', value: 'standard' },
      { name: '__puus', value: 'partitioned' },
    ]);
    expect(getAll.mock.calls).toEqual([[filter], [{ ...filter, partitionKey }]]);
    expect(get.mock.calls.filter(([details]) => details.name === '__pus')).toEqual([
      [{ ...filter, name: '__pus', partitionKey }], [{ ...filter, name: '__pus' }],
    ]);
    expect(get.mock.calls.filter(([details]) => details.name === '__puus')).toEqual([
      [{ ...filter, name: '__puus', partitionKey }],
    ]);
    expect(get.mock.calls.filter(([details]) => details.name === '__pugs')).toHaveLength(hasBulkCookie ? 0 : 2);
  });

  it.each([
    { scope: 'domain cookie', domain: '.quark.cn', hostOnly: false, pagePermitted: true, forwards: true },
    { scope: 'page host-only cookie', domain: 'pan.quark.cn', hostOnly: true, pagePermitted: true, forwards: false },
    { scope: 'domain cookie without page permission', domain: '.quark.cn', hostOnly: false, pagePermitted: false, forwards: false },
  ])('scopes a $scope for a live Quark CDN download without host permission', async ({ domain, hostOnly, pagePermitted, forwards }) => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    vi.resetModules();
    const { resolveProvider } = await import('../../src/worker/provider');
    const route = detectRoute('https://pan.quark.cn/list', 'live')!;
    const target = new URL('https://dl-c-sz-u.drive.quark.cn/file?token=fixture');
    const lookupUrl = route.page.origin + target.pathname;
    const contains = vi.fn(async ({ origins }: chrome.permissions.Permissions) => origins?.[0] === 'https://drive-pc.quark.cn/*' ||
      origins?.[0] === 'https://drive-social-api.quark.cn/*' || (pagePermitted && origins?.[0] === route.page.origin + '/*'));
    const getAll = vi.fn<(details: chrome.cookies.GetAllDetails) => Promise<chrome.cookies.Cookie[]>>().mockResolvedValue([]);
    const get = vi.fn(async ({ url, name }: chrome.cookies.CookieDetails) => url === lookupUrl && name === '__pus'
      ? { name, value: 'fixture', domain, hostOnly, path: '/file', httpOnly: true, secure: true } : null);
    vi.stubGlobal('chrome', {
      permissions: { contains }, storage: { session: area() },
      cookies: { getAll, get, getAllCookieStores: async () => [{ id: 'sender', tabIds: [8] }] },
    });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code: 0, data: { token: 'social' } }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: [{ fid: 'file', download_url: target.href }] }));
    const file = { id: 'file', name: 'fixture', size: '1', sha256: null, folder: false };

    const [resolved] = await resolveProvider(route, 8, { files: [], storage: {}, share: {} }, [file], fetcher);

    expect(resolved?.source).toMatchObject({
      url: target.href, cookies: forwards ? [{ name: '__pus', value: 'fixture' }] : [],
    });
    expect(contains.mock.calls.slice(-2)).toEqual([
      [{ origins: [target.origin + '/*'] }], [{ origins: [route.page.origin + '/*'] }],
    ]);
    expect(getAll.mock.calls.slice(2)).toEqual(pagePermitted ? [[{ url: lookupUrl, storeId: 'sender' }]] : []);
    expect(get.mock.calls.filter(([{ url, name }]) => url === lookupUrl && name === '__pus'))
      .toHaveLength(pagePermitted ? 1 : 0);
  });

  it('installs an exact scoped Chrome header rule and removes it on failure', async () => {
    const updateSessionRules = vi.fn<(input: chrome.declarativeNetRequest.UpdateRuleOptions) => Promise<void>>().mockResolvedValue(undefined);
    const api = { updateSessionRules, getSessionRules: async () => [] } as unknown as typeof chrome.declarativeNetRequest;
    const network = vi.fn<typeof fetch>(async () => { throw new Error('failed'); });
    const http = browserFetch(api, extensionId, network);
    await expect(http('http://127.0.0.1:1234/api?q=1', { headers: {
      Cookie: 'mock_session=fixture', 'User-Agent': 'fixture agent', Authorization: 'Bearer fixture',
      oRiGiN: 'http://127.0.0.1:1234', ReFeReR: 'http://127.0.0.1:1234/',
    } })).rejects.toThrow('failed');
    expect(updateSessionRules.mock.calls[1]?.[0]).toMatchObject({ addRules: [{
      condition: { initiatorDomains: [extensionId], regexFilter: '^http://127\\.0\\.0\\.1:1234/api\\?q=1$', tabIds: [-1] },
      action: { requestHeaders: [
        { header: 'cookie', operation: 'set', value: 'mock_session=fixture' },
        { header: 'user-agent', operation: 'set', value: 'fixture agent' },
        { header: 'referer', operation: 'set', value: 'http://127.0.0.1:1234/' },
        { header: 'origin', operation: 'set', value: 'http://127.0.0.1:1234' },
      ] },
    }] });
    expect([...new Headers(network.mock.calls[0]?.[1]?.headers)]).toEqual([['authorization', 'Bearer fixture']]);
    expect(updateSessionRules.mock.calls[2]?.[0]).toEqual({ removeRuleIds: [1] });
  });

  it('logs only bounded metadata from the allowlist', () => {
    const sink = vi.fn();
    const logger = createLogger(sink);
    const supplied = {
      provider: 'quark' as const, status: 401, count: 4, url: 'https://site.test/?token=secret',
      headers: { Cookie: 'secret', Authorization: 'Bearer secret' }, response: 'secret',
    };
    logger('provider_error', supplied);
    expect(sink).toHaveBeenCalledWith({ event: 'provider_error', provider: 'quark', status: 401, count: 4 });
    expect(JSON.stringify(sink.mock.calls)).not.toContain('secret');
  });
});

describe('native IPC and the queue', () => {
  const privatePath = '/Users/fixture-person/Documents/linkswift-host';

  it.each([
    ['Specified native messaging host not found', 'not_found', '尚未注册本地下载引擎（请运行注册脚本写入当前扩展 ID）。'],
    ['Native messaging host is not registered', 'not_found', '尚未注册本地下载引擎（请运行注册脚本写入当前扩展 ID）。'],
    ['Access to the native messaging host is FORBIDDEN', 'forbidden', '当前扩展 ID 未授权访问本地下载引擎（请用下方扩展 ID 重新运行注册脚本）。'],
    ['Native host has exited', 'exited', '已找到注册清单，但无法启动本地下载引擎（macOS 请重新运行 install-host.sh；Windows 请确认 linkswift-host.exe 未被拦截或移动）。'],
    ['Failed to start native messaging host: Permission denied', 'exited', '已找到注册清单，但无法启动本地下载引擎（macOS 请重新运行 install-host.sh；Windows 请确认 linkswift-host.exe 未被拦截或移动）。'],
  ])('sanitizes an onDisconnect diagnostic for %s', async (message, reason, error) => {
    let disconnect!: () => void;
    let lastError: { message: string } | undefined;
    const readLastError = vi.fn(() => lastError);
    vi.stubGlobal('chrome', { runtime: { get lastError() { return readLastError(); } } });
    const port = {
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: (listener: () => void) => { disconnect = listener; } },
      postMessage: () => {
        lastError = { message: `${message}: ${privatePath}` };
        disconnect();
        lastError = undefined;
      },
    } as unknown as chrome.runtime.Port;
    const client = new NativeTransport(() => port, vi.fn());

    expect(await probeEngine(client, extensionId)).toEqual({
      connected: false, hostName: 'org.linkswift.engine', extensionId, reason, error,
    });
    expect(readLastError).toHaveBeenCalledOnce();
  });

  it('reads runtime.lastError on a thrown connect and exposes a generic IPC error', async () => {
    const lastError = vi.fn(() => ({ message: `Access forbidden at ${privatePath}` }));
    vi.stubGlobal('chrome', { runtime: { get lastError() { return lastError(); } } });
    const client = new NativeTransport(() => { throw new Error(privatePath); }, vi.fn());

    await expect(client.send({ v: 1, op: 'get', id, jobId })).rejects.toMatchObject({
      message: 'Native host disconnected', reason: 'forbidden',
    });
    expect(lastError).toHaveBeenCalledOnce();
    expect(await probeEngine(client, extensionId)).toEqual({
      connected: false, hostName: 'org.linkswift.engine', extensionId, reason: 'forbidden',
      error: '当前扩展 ID 未授权访问本地下载引擎（请用下方扩展 ID 重新运行注册脚本）。',
    });
  });

  it('keeps thrown connection failures sanitized with or without a recognized diagnostic', async () => {
    vi.stubGlobal('chrome', { runtime: {} });
    const connect = vi.fn<() => chrome.runtime.Port>()
      .mockImplementationOnce(() => { throw new Error(`Error when communicating with ${privatePath}`); })
      .mockImplementation(() => { throw new Error(privatePath); });
    const client = new NativeTransport(connect, vi.fn());
    expect(await probeEngine(client, extensionId)).toMatchObject({ connected: false, reason: 'exited' });
    expect(await probeEngine(client, extensionId)).toEqual({
      connected: false, hostName: 'org.linkswift.engine', extensionId,
      error: '未连接本地下载引擎，请检查安装注册状态或重载扩展后重试。',
    });
  });

  it('reports a sanitized timeout and preserves the IPC error message', async () => {
    vi.useFakeTimers();
    try {
      const port = {
        onMessage: { addListener: vi.fn() },
        onDisconnect: { addListener: vi.fn() },
        postMessage: vi.fn(),
      } as unknown as chrome.runtime.Port;
      const client = new NativeTransport(() => port, vi.fn());
      const request = client.send({ v: 1, op: 'get', id, jobId });
      const assertion = expect(request).rejects.toMatchObject({ message: 'Native host timed out' });
      const result = probeEngine(client, extensionId);
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(await result).toEqual({
        connected: false, hostName: 'org.linkswift.engine', extensionId, reason: 'timeout',
        error: '连接本地下载引擎超时，请稍后重试或检查引擎进程。',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('correlates replies and reconnects after a native disconnect', async () => {
    vi.stubGlobal('chrome', { runtime: { lastError: undefined } });
    let received!: (message: unknown) => void;
    let disconnected!: () => void;
    const port = () => ({
      postMessage: vi.fn(),
      disconnect: vi.fn(), onMessage: { addListener: (receive: typeof received) => { received = receive; } },
      onDisconnect: { addListener: (receive: typeof disconnected) => { disconnected = receive; } },
    }) as unknown as chrome.runtime.Port;
    const connect = vi.fn(port);
    const progress = vi.fn<(event: ProgressEvent) => void>();
    const client = new NativeTransport(connect, progress);
    const request = { v: 1, op: 'get', id, jobId } satisfies Request;
    const first = client.send(request);
    received({ v: 1, event: 'progress', snapshot: snapshot('1') });
    expect(progress).toHaveBeenCalledTimes(1);
    const reply = { v: 1, id, ok: true, snapshot: snapshot('1') };
    received(reply);
    await expect(first).resolves.toEqual(reply);
    const dropped = client.send(request);
    disconnected();
    await expect(dropped).rejects.toMatchObject({ message: 'Native host disconnected' });
    const retried = client.send(request);
    received(reply);
    await expect(retried).resolves.toEqual(reply);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('recovers a lost submit reply by querying before retry and subscribes from the returned sequence', async () => {
    const session = area();
    vi.stubGlobal('chrome', { storage: { session } });
    const send = vi.fn(async (request: Request): Promise<Reply> => {
      if (request.op === 'submit') throw new Error('ack lost');
      return { v: 1, id: request.id, ok: true, snapshot: snapshot('7') };
    });
    const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
    const route = detectRoute('http://127.0.0.1:1234/ui/mockdrive/home')!;
    const submit = () => queue.submit(route, 1, jobId, { id: 'file', name: 'f', size: '1' },
      { url: route.page.href, headers: [], cookies: [] });
    expect(await submit()).toBe('submitted');
    expect(await submit()).toBe('submitted');
    expect(send.mock.calls.map(([request]) => request.op)).toEqual(['submit', 'get', 'subscribe']);
    expect(send.mock.lastCall![0]).toMatchObject({ afterSeq: '7' });
  });

  it.each(['list', 'cancel', 'offline', 'missing'])('reconciles an empty snapshot on %s', async (action) => {
    const spec = { jobId, provider: 'mockdrive', fileId: 'file', fileName: 'f', expectedBytes: '1', expectedSha256: null };
    const session = area({ 'linkswift.jobs': [{ spec, providerTab: 1, mode: 'home', snapshot: null,
      origin: 'http://127.0.0.1:1234', path: '/ui/mockdrive/home', fileMeta: {} }] });
    vi.stubGlobal('chrome', { storage: { session } });
    const send = vi.fn(async (request: Request): Promise<Reply> => {
      if (action === 'offline') throw new Error('offline');
      if (action === 'missing') return { v: 1, id, ok: false, error: 'NOT_FOUND' };
      return { v: 1, id, ok: true, snapshot: request.op === 'cancel' ? snapshot('4', 'canceled') : snapshot('3') };
    });
    const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
    if (action === 'list') {
      await queue.list();
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'subscribe', afterSeq: '3' })));
      expect(await queue.list()).toMatchObject([{ snapshot: { seq: '3' } }]);
    } else {
      expect(await queue.control(jobId, 'cancel')).toBe(action !== 'offline');
      if (action === 'cancel') {
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'cancel', jobId }));
        expect(await queue.list()).toMatchObject([{ snapshot: { phase: 'canceled' } }]);
      } else expect(await queue.list()).toHaveLength(action === 'missing' ? 0 : 1);
    }
    expect(send.mock.calls[0][0]).toMatchObject({ op: 'get', jobId });
  });

  it.each([
    ['123pan', { s3keyFlag: 'flag', etag: 'hash' }],
    ['uc', { stoken: 'share', share_fid_token: 'ticket', pwd_id: 'key' }],
    ['quark', { stoken: 'share', shareFidToken: 'ticket', pwd_id: 'key' }],
  ] as const)('resumes a failed %s job with its original metadata and subscribes again', async (provider, meta) => {
    const session = area();
    const route = detectRoute('http://127.0.0.1:1234/ui/' + provider + '/share')!;
    vi.stubGlobal('chrome', { storage: { session }, tabs: { get: async () => ({ url: route.page.href }) } });
    const send = vi.fn(async (request: Request): Promise<Reply> => ({
      v: 1, id: request.id, ok: true, snapshot: request.op === 'submit' ? snapshot('1', 'failed') : snapshot('2'),
    }));
    const source = { url: route.page.href, headers: [], cookies: [] };
    const refresh = vi.fn(async () => source);
    const create = () => new JobQueue(async () => ({ send, close: vi.fn() }), refresh);
    await create().submit(route, 1, jobId, { id: 'file', name: 'f', size: '1', meta }, source);
    expect(await create().control(jobId, 'resume')).toBe(true);
    expect(refresh).toHaveBeenCalledWith(expect.anything(), 1, expect.objectContaining({ meta }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'subscribe', afterSeq: '2' }));
  });

  it('rebinds only a matching share on cold start, without persisting share credentials', async () => {
    const origin = 'http://127.0.0.1:1234';
    const route = detectRoute(origin + '/ui/quark/share?shareId=private')!;
    const source = { url: origin + '/file?ticket=private', headers: [], cookies: [] };
    const storage = { session: area(), local: area() };
    const query = vi.fn().mockResolvedValue([{ id: 17, url: origin + '/ui/quark/share?shareId=other' }]);
    vi.stubGlobal('chrome', { storage, tabs: { query } });
    const send = vi.fn(async (request: Request): Promise<Reply> => ({
      v: 1, id: request.id, ok: true, snapshot: request.op === 'resume' ? snapshot('3') : snapshot('2', 'paused'),
    }));
    const refresh = vi.fn(async () => source);
    const create = () => new JobQueue(async () => ({ send, close: vi.fn() }), refresh);
    await create().submit(route, 1, jobId, {
      id: 'file', name: 'name', size: '1', meta: { stoken: 'private', share_fid_token: 'private', pwd_id: 'private' },
    }, source);
    expect(JSON.stringify(storage.local.state)).not.toContain('private');
    expect(Object.keys(storage.local.state)).toEqual(['linkswift.resume.' + jobId]);
    storage.session = area();
    const cold = create();
    expect(await cold.control(jobId, 'resume')).toBe(false);
    expect(await cold.list()).toMatchObject([{ problem: 'source', snapshot: { phase: 'paused' } }]);
    expect(refresh).not.toHaveBeenCalled();
    query.mockResolvedValue([{ id: 18, url: route.page.href }]);
    expect(await cold.control(jobId, 'resume')).toBe(true);
    expect(refresh).toHaveBeenCalledWith(expect.anything(), 18, expect.objectContaining({ meta: {} }));
    expect(send.mock.calls.filter(([request]) => request.op === 'submit')).toHaveLength(1);
    await cold.event({ v: 1, event: 'progress', snapshot: snapshot('4', 'completed') });
    expect(storage.local.state).toEqual({});
  });

  it('coalesces progress by job and immediately commits transitions without rewriting history', async () => {
    vi.useFakeTimers();
    try {
      const ids = Array.from({ length: 256 }, () => crypto.randomUUID());
      const rows = ids.map((id, i) => ({
        spec: { jobId: id, provider: 'mockdrive', fileName: 'f', fileId: String(i) },
        snapshot: { ...snapshot('1', i < 16 ? 'downloading' : 'completed'), jobId: id },
        providerTab: 1, mode: 'home', origin: 'http://127.0.0.1:1234', path: '/ui/mockdrive/home', fileMeta: {},
      }));
      const session = area({ 'linkswift.jobs': rows });
      const local = area();
      vi.stubGlobal('chrome', { storage: { local, session } });
      const send = vi.fn(async (request: Request): Promise<Reply> => ({
        v: 1, id: request.id, ok: true, snapshot: { ...snapshot('1'), jobId: 'jobId' in request ? request.jobId : jobId },
      }));
      const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
      const update = vi.fn();
      const stop = await queue.watch(update);
      expect(update.mock.calls[0][0].jobs).toHaveLength(256);
      expect(session.state).not.toHaveProperty('linkswift.jobs');
      session.set.mockClear();
      local.set.mockClear();
      update.mockClear();
      for (const seq of ['2', '3', '4', '5']) {
        for (const id of ids.slice(0, 16)) {
          await queue.event({ v: 1, event: 'progress', snapshot: { ...snapshot(seq), jobId: id } });
        }
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(session.set).toHaveBeenCalledTimes(2);
      expect(local.set).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(4);
      for (const [delta] of update.mock.calls) expect(delta.jobs).toHaveLength(16);
      for (const [changes] of session.set.mock.calls) expect(Object.keys(changes)).toEqual(ids.slice(0, 16).map((id) => 'linkswift.job.' + id));
      const latest = { ...snapshot('6', 'paused'), jobId: ids[0] };
      await queue.event({ v: 1, event: 'progress', snapshot: latest });
      expect(session.set.mock.lastCall![0]).toEqual({ ['linkswift.job.' + ids[0]]: expect.objectContaining({ snapshot: latest }) });
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops after one expired-link renewal and never renews a canceled job', async () => {
    const route = detectRoute('http://127.0.0.1:1234/ui/mockdrive/home')!;
    const source = { url: route.page.origin + '/file', headers: [], cookies: [] };
    const expired = (seq: string): Snapshot => ({ ...snapshot(seq, 'needs_source'), error: 'AUTH_EXPIRED' });
    const storage = { local: area(), session: area() };
    const query = vi.fn();
    vi.stubGlobal('chrome', { storage, tabs: { get: async () => ({ url: route.page.href }), query } });
    const send = vi.fn(async (request: Request): Promise<Reply> => ({
      v: 1, id: request.id, ok: true, snapshot: request.op === 'resume' ? expired('3') :
        request.op === 'cancel' ? snapshot('4', 'canceled') : snapshot('1'),
    }));
    const refresh = vi.fn(async () => source);
    const create = () => new JobQueue(async () => ({ send, close: vi.fn() }), refresh);
    const queue = create();
    await queue.submit(route, 1, jobId, { id: 'file', name: 'sample', size: '1' }, source);
    await queue.event({ v: 1, event: 'progress', snapshot: expired('2') });
    await vi.waitFor(async () => expect(await queue.list()).toMatchObject([{ snapshot: expired('3') }]));
    await create().event({ v: 1, event: 'progress', snapshot: expired('4') });
    expect(refresh).toHaveBeenCalledOnce();
    expect(send.mock.calls.filter(([request]) => request.op === 'resume')).toHaveLength(1);
    expect(query).not.toHaveBeenCalled();

    storage.local = area();
    storage.session = area();
    const waiting = Promise.withResolvers<typeof source>();
    refresh.mockReturnValueOnce(waiting.promise);
    const next = create();
    await next.submit(route, 1, jobId, { id: 'file', name: 'sample', size: '1' }, source);
    await next.event({ v: 1, event: 'progress', snapshot: expired('2') });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(await next.control(jobId, 'cancel')).toBe(true);
    waiting.resolve(source);
    await new Promise((done) => setTimeout(done, 0));
    expect(send.mock.calls.filter(([request]) => request.op === 'resume')).toHaveLength(1);
  });

  it('rolls back an unsubmitted job on persistence failure but keeps an acknowledged download', async () => {
    const route = detectRoute('http://127.0.0.1:1234/ui/mockdrive/home')!;
    const source = { url: route.page.origin + '/file', headers: [], cookies: [] };
    const storage = { local: area(), session: area() };
    vi.stubGlobal('chrome', { storage });
    const send = vi.fn(async (request: Request): Promise<Reply> => ({
      v: 1, id: request.id, ok: true, snapshot: snapshot('1', 'failed'),
    }));
    const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
    const submit = () => queue.submit(route, 1, jobId, { id: 'file', name: 'sample', size: '1' }, source);
    storage.session.set.mockRejectedValueOnce(new Error('quota'));
    expect(await submit()).toBe('storage');
    expect(send).not.toHaveBeenCalled();
    expect(storage.local.state).toEqual({});
    expect(await queue.list()).toEqual([]);
    storage.session.set.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('quota'));
    expect(await submit()).toBe('submitted');
    expect(await queue.list()).toMatchObject([{ id: jobId, problem: 'storage' }]);
    expect(send).toHaveBeenCalledOnce();
  });

  it('keeps the newest sequence, re-subscribes after disconnect, and persists snapshots without sources', async () => {
    const storage = area();
    vi.stubGlobal('chrome', { storage: { session: storage } });
    const send = vi.fn(async (request: Request) => ({ v: 1 as const, id: request.id, ok: true as const, snapshot: snapshot('1') }));
    const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
    const route = detectRoute('http://127.0.0.1:1234/ui/mockdrive/home')!;
    await queue.submit(route, 1, jobId, { id: 'file', name: 'fixture', size: '1' }, {
      url: 'http://127.0.0.1:1234/files/file?token=secret', headers: [['authorization', 'Bearer secret']], cookies: [],
    });
    await queue.event({ v: 1, event: 'progress', snapshot: snapshot('2') });
    await queue.event({ v: 1, event: 'progress', snapshot: snapshot('1') });
    queue.disconnected();
    const realTime = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realTime + 2000);
    expect(await queue.list()).toMatchObject([{ id: jobId, snapshot: { seq: '2' } }]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'subscribe', afterSeq: '2' })));
    expect(JSON.stringify(storage.state)).not.toContain('secret');
  });
});

describe('Aliyun share worker', () => {
  it('resolves a blocked MockDrive share, submits its directory and refreshes the copy before cleanup', async () => {
    const origin = 'http://127.0.0.1:1234';
    const page = origin + '/s/fixtureShare?case=share-blocked';
    const context = { origin, aliyunFiles: new Map(), records: { replay: [] as { path: string; body: unknown }[] } };
    const session = area();
    const receive = vi.fn();
    const rules = new Map<number, chrome.declarativeNetRequest.Rule>();
    const port = {
      onMessage: { addListener: (cb: (data: unknown) => void) => { receive.mockImplementation(cb); } },
      onDisconnect: { addListener: vi.fn() },
      postMessage: vi.fn((request: Request) => {
        if (request.op !== 'submit' && request.op !== 'subscribe' && request.op !== 'resume') {
          throw new Error('Unexpected native request');
        }
        queueMicrotask(() => receive({
          v: 1, id: request.id, ok: true, snapshot: {
            ...snapshot(request.op === 'resume' ? '2' : '1'),
            jobId: request.op === 'submit' ? request.spec.jobId : request.jobId,
          },
        }));
      }),
    };
    let listener!: (message: PageMessage | UIMessage, sender: chrome.runtime.MessageSender, respond: (reply: ReplyData) => void) => void;
    const sender = { id: extensionId, frameId: 0, tab: { id: 8 }, documentId: 'document', url: page } as chrome.runtime.MessageSender;
    const sendMessage = (message: PageMessage | UIMessage, from = sender) =>
      new Promise<ReplyData>((resolve) => listener(message, from, resolve));
    vi.stubGlobal('chrome', {
      runtime: {
        id: extensionId, connectNative: () => port,
        onMessage: { addListener: (handler: typeof listener) => { listener = handler; } },
      },
      storage: { session: { ...session, remove: async (key: string) => { delete session.state[key]; } }, local: area({ 'linkswift.settings': { downloadMode: 'engine' } }) },
      tabs: { onRemoved: { addListener: vi.fn() }, get: async () => ({ url: page }) },
      scripting: { executeScript: async ({ args }: { args: { selection: boolean }[] }) => [{
        result: {
          files: args[0]?.selection ? [{ id: 'folder', folder: true, name: 'Selected', size: null }] : [],
          storage: { token: JSON.stringify({ access_token: 'fixture-aliyun' }) },
          share: { shareId: 'fixtureShare', shareToken: 'fixture-aliyun-share' },
        },
      }] },
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async ({ addRules, removeRuleIds }: chrome.declarativeNetRequest.UpdateRuleOptions) => {
          for (const id of removeRuleIds ?? []) rules.delete(id);
          for (const rule of addRules ?? []) rules.set(rule.id, rule);
        },
      },
    });
    let malformedTrash = true;
    vi.stubGlobal('fetch', async (target: string, init: RequestInit) => {
      const url = new URL(target);
      if (malformedTrash && url.pathname.endsWith('/recyclebin/trash')) return Response.json({});
      const headers = new Headers(init.headers);
      for (const rule of rules.values()) {
        if (rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(target)) {
          for (const change of rule.action.requestHeaders ?? []) headers.set(change.header, change.value!);
        }
      }
      const input = Object.assign(Readable.from([Buffer.from(String(init.body))]), {
        method: init.method, headers: Object.fromEntries(headers),
      });
      let status = 500;
      let responseHeaders: HeadersInit = {};
      let body = '';
      await handleReplay(input, {
        writeHead(code: number, values: HeadersInit) { status = code; responseHeaders = values; },
        end(value: string) { body = value; },
      }, url, context, 'aliyun', url.pathname.slice('/replay/aliyun'.length));
      return new Response(body, { status, headers: responseHeaders });
    });

    vi.resetModules();
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'classroom');
    await import('../../src/worker/index');
    const blocked = await sendMessage({ type: 'resolve', files: [] });
    if (!blocked.ok || !blocked.rows) throw new Error(blocked.ok ? 'Missing worker rows' : blocked.error);
    expect(blocked.rows).toMatchObject([
      { error: 'SHARE_SAVE_REQUIRED', relativePath: 'Selected' },
      { error: 'SHARE_SAVE_REQUIRED', relativePath: 'Selected/子目录' },
    ]);
    vi.resetModules();
    await import('../../src/worker/index');
    const rowId = blocked.rows[1]!.id;
    const saved = await sendMessage({ type: 'saveShareToDrive', rowId });
    if (!saved.ok || !saved.rows?.[0]?.tempSaved) throw new Error('Missing saved metadata');
    const { tempSaved } = saved.rows[0];
    expect(saved.rows[0]).toMatchObject({ relativePath: 'Selected/子目录', requiredHeaders: ['referer'] });
    expect(await sendMessage({ type: 'download', rowIds: [rowId] })).toMatchObject({
      ok: true, download: { plan: { mode: 'engine', target: 'engine' }, failed: [] },
    });
    expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      op: 'submit', spec: expect.objectContaining({ fileId: 'unicode', relativePath: 'Selected/子目录' }),
    }));

    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: 'subscribe' })));
    vi.resetModules();
    await import('../../src/worker/index');
    expect(await sendMessage({ type: 'control', action: 'resume', jobId: rowId }, {
      id: extensionId, url: `chrome-extension://${extensionId}/popup.html`,
    })).toEqual({ ok: true });
    expect(context.records.replay.at(-1)).toMatchObject({
      path: '/v2/file/get_download_url', body: { drive_id: tempSaved.driveId, file_id: tempSaved.fileId },
    });

    expect(await sendMessage({ type: 'cleanup_temp_save', rowId }, { ...sender, documentId: 'other' }))
      .toMatchObject({ ok: false });
    const reopened = { ...sender, tab: { id: 9 }, documentId: 'fresh' } as chrome.runtime.MessageSender;
    const removeTab = vi.mocked(chrome.tabs.onRemoved.addListener).mock.lastCall![0];
    removeTab(8, { windowId: 1, isWindowClosing: false });
    vi.resetModules();
    await import('../../src/worker/index');
    expect(await sendMessage({ type: 'pending_cleanup' }, reopened)).toMatchObject({
      rows: [{ id: rowId, cleanupOnly: true, tempSaved }],
    });
    expect(await sendMessage({ type: 'cleanup_temp_save', rowId }, reopened)).toMatchObject({ ok: false });
    expect(await sendMessage({ type: 'pending_cleanup' }, reopened)).toMatchObject({ rows: [{ id: rowId }] });
    malformedTrash = false;
    expect(await sendMessage({ type: 'cleanup_temp_save', rowId }, reopened)).toEqual({ ok: true });
    expect(await sendMessage({ type: 'pending_cleanup' }, reopened)).toEqual({ ok: true, rows: [] });
    expect(context.records.replay.at(-1)).toMatchObject({
      path: '/v2/recyclebin/trash', body: { drive_id: tempSaved.driveId, file_id: tempSaved.fileId },
    });
    expect(context.aliyunFiles.has(tempSaved.fileId)).toBe(false);
  });
});

describe('optional loopback debugger', () => {
  it('sends the bearer in HTTP headers and sends authentication before WS subscription', async () => {
    const token = 'synthetic-loopback-token';
    const incoming = { v: 1, id, ok: true, snapshot: snapshot('4') };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(incoming));
    class FakeSocket extends EventTarget {
      static OPEN = 1;
      static recent: FakeSocket;
      readyState = 0;
      sent: unknown[] = [];
      constructor(readonly url: string) {
        super();
        FakeSocket.recent = this;
      }
      send(frame: string) { this.sent.push(JSON.parse(frame)); }
      close() { this.readyState = 3; }
      open() {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      }
    }
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('WebSocket', FakeSocket);
    const update = vi.fn();
    const disconnected = vi.fn();
    const transport = new DebugTransport('http://127.0.0.1:4321', token, update, disconnected);
    await expect(transport.send({ v: 1, id, op: 'get', jobId })).resolves.toEqual(incoming);
    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:4321/v1/rpc', expect.objectContaining({
      redirect: 'error', credentials: 'omit', headers: expect.objectContaining({ Authorization: 'Bearer ' + token }),
    }));
    const subscribe: Request = { v: 1, id, op: 'subscribe', jobId, afterSeq: '4' };
    const reply = transport.send(subscribe);
    const socket = FakeSocket.recent;
    socket.open();
    expect(socket.url).toBe('ws://127.0.0.1:4321/v1/events');
    expect(socket.sent).toEqual([{ type: 'auth', token }, subscribe]);
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(incoming) }));
    await expect(reply).resolves.toEqual(incoming);
    const event = { v: 1, event: 'progress', snapshot: snapshot('5') };
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
    expect(update).toHaveBeenCalledWith(event);
    socket.dispatchEvent(new Event('close'));
    expect(disconnected).toHaveBeenCalledOnce();
    const retry = transport.send({ ...subscribe, afterSeq: '5' });
    const next = FakeSocket.recent;
    expect(next).not.toBe(socket);
    next.open();
    expect(next.sent).toEqual([{ type: 'auth', token }, { ...subscribe, afterSeq: '5' }]);
    next.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(incoming) }));
    await expect(retry).resolves.toEqual(incoming);
    transport.close();
    expect(disconnected).toHaveBeenCalledTimes(2);

    const session = area({ 'linkswift.jobs': [{ snapshot: snapshot('5'), spec: {
      jobId, provider: 'mockdrive', fileId: 'file', fileName: 'name',
    }, providerTab: 1, mode: 'home', origin: 'http://127.0.0.1:1234', path: '/ui/mockdrive/home' }] });
    vi.stubGlobal('chrome', { storage: { session } });
    const queue = new JobQueue(async () => transport, async () => null);
    disconnected.mockImplementation(() => queue.disconnected());
    await queue.list();
    await vi.waitFor(() => expect(FakeSocket.recent).not.toBe(next));
    const subscribed = FakeSocket.recent;
    subscribed.open();
    const request = subscribed.sent[1] as Request;
    subscribed.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ ...incoming, id: request.id, snapshot: snapshot('6') }),
    }));
    await vi.waitFor(async () => expect(await queue.list()).toMatchObject([{ snapshot: { seq: '6' } }]));
    subscribed.dispatchEvent(new Event('close'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3000);
    await queue.list();
    await vi.waitFor(() => expect(FakeSocket.recent).not.toBe(subscribed));
    FakeSocket.recent.open();
    expect(FakeSocket.recent.sent[1]).toMatchObject({ op: 'subscribe', jobId, afterSeq: '6' });
    transport.close();
    expect(() => new DebugTransport('https://elsewhere.invalid', token, update)).toThrow('Invalid debug settings');
  });
});

describe('directory settings, secret persistence, header policy and RPC push', () => {
  it('persists RPC secrets by default, migrates to session when disabled, and tracks recent directories', async () => {
    const local = area();
    const session = area();
    const store = new SettingsStore(local, session);
    expect((await store.get()).persistRpcSecrets).toBe(true);

    const updated = await store.update({ engine: { downloadDir: '/tmp/downloads' } }, { key: 'aria2', value: 'secret-token' });
    expect(updated.engine.downloadDir).toBe('/tmp/downloads');
    expect(updated.recentDirs).toEqual(['/tmp/downloads']);
    expect(local.state['linkswift.secret.aria2']).toBe('secret-token');
    expect(session.state['linkswift.secret.aria2']).toBeUndefined();
    expect(await store.getSecret('aria2')).toBe('secret-token');

    await store.update({ persistRpcSecrets: false });
    expect(local.state['linkswift.secret.aria2']).toBeUndefined();
    expect(session.state['linkswift.secret.aria2']).toBe('secret-token');
    expect(await store.getSecret('aria2')).toBe('secret-token');

    await store.setDirectory('rpc.abdm', '/tmp/abdm');
    await store.update({ persistRpcSecrets: true });
    expect(local.state['linkswift.secret.aria2']).toBe('secret-token');
    expect(session.state['linkswift.secret.aria2']).toBeUndefined();
    expect((await store.get()).recentDirs).toEqual(['/tmp/abdm', '/tmp/downloads']);
  });

  it('forwards minimum required headers without leaking unrelated cookies', () => {
    const entry: Resolution = {
      file: { id: 'f1', name: 'video.mp4', size: '10' },
      requiredHeaders: ['referer'],
      source: {
        url: 'https://cdn.example.test/video.mp4',
        headers: [['referer', 'https://www.alipan.com/'], ['user-agent', 'Browser/1.0']],
        cookies: [{ name: 'sid', value: 'secret' }],
      },
    };
    expect(exportHeaders(entry, 'minimum')).toEqual({ referer: 'https://www.alipan.com/' });
    expect(exportHeaders(entry, 'always')).toEqual({
      referer: 'https://www.alipan.com/', 'user-agent': 'Browser/1.0', cookie: 'sid=secret',
    });
    expect(exportHeaders(entry, 'never')).toEqual({});
  });

  it('tests and pushes to Motrix using its own endpoint, token, directory, and source headers', async () => {
    const origin = 'http://127.0.0.1:1234';
    const endpoint = 'http://127.0.0.1:16801/jsonrpc';
    const url = origin + '/files/clip.mp4';
    const pageSender = {
      id: extensionId, frameId: 0, tab: { id: 8 }, url: origin + '/ui/mockdrive/home',
    } as chrome.runtime.MessageSender;
    const popupSender = { id: extensionId, url: `chrome-extension://${extensionId}/popup.html` };
    let listener!: (message: PageMessage | UIMessage, sender: chrome.runtime.MessageSender, respond: (reply: ReplyData) => void) => void;
    const send = (message: PageMessage | UIMessage, sender: chrome.runtime.MessageSender) =>
      new Promise<ReplyData>((resolve) => listener(message, sender, resolve));
    const fetcher = vi.fn(async (target: string, init: RequestInit) => {
      if (target === origin + '/api/mockdrive/resolve') return Response.json({ items: [{ id: 'clip', url }] });
      const { id: requestId, method } = JSON.parse(String(init.body));
      return Response.json({ jsonrpc: '2.0', id: requestId, result: method === 'aria2.getVersion' ? { version: '1.37.0' } : '0123456789abcdef' });
    });
    vi.stubGlobal('chrome', {
      runtime: { id: extensionId, onMessage: { addListener: (handler: typeof listener) => { listener = handler; } } },
      storage: { local: area({ 'linkswift.secret.aria2': 'separate-token' }), session: area() },
      tabs: { onRemoved: { addListener: vi.fn() } },
      cookies: { getAllCookieStores: async () => [] },
      scripting: { executeScript: async () => [{
        result: { files: [], storage: { mock_access_token: 'source-token' }, share: {} },
      }] },
      declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => undefined },
    });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'classroom');
    vi.resetModules();
    await import('../../src/worker/index');

    await expect(send({
      type: 'settings.update',
      patch: { externalDownloader: 'motrix', forwardCredentials: 'always', rpc: { motrix: { endpoint, directory: '/tmp/motrix' } } },
      secret: { key: 'motrix', value: 'motrix-token' },
    }, popupSender)).resolves.toMatchObject({ ok: true });
    await expect(send({ type: 'rpc.test', target: 'motrix' }, popupSender))
      .resolves.toEqual({ ok: true, connection: 'Motrix · Aria2 1.37.0' });
    expect(fetcher.mock.lastCall?.[0]).toBe(endpoint);
    expect(JSON.parse(String(fetcher.mock.lastCall?.[1].body))).toMatchObject({
      jsonrpc: '2.0', method: 'aria2.getVersion', params: ['token:motrix-token'],
    });
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(send({ type: 'rpc.test', target: 'motrix' }, popupSender))
      .resolves.toEqual({ ok: false, error: '导出失败：导出器返回异常状态码。' });

    const resolved = await send({ type: 'resolve', files: [{ id: 'clip', name: 'clip.mp4', size: '5' }] }, pageSender);
    expect(resolved).toMatchObject({ ok: true, rows: [{ name: 'clip.mp4' }] });
    if (!resolved.ok || !resolved.rows?.[0]) throw new Error('Resolve failed');
    const rowId = resolved.rows[0].id;
    await expect(send({ type: 'download', rowIds: [rowId] }, pageSender))
      .resolves.toMatchObject({ ok: true, download: { plan: { mode: 'auto', target: 'motrix' }, failed: [] } });
    expect(fetcher.mock.lastCall?.[0]).toBe(endpoint);
    expect(JSON.parse(String(fetcher.mock.lastCall?.[1].body))).toMatchObject({
      jsonrpc: '2.0', method: 'aria2.addUri',
      params: ['token:motrix-token', [url], {
        out: 'clip.mp4', dir: '/tmp/motrix', 'user-agent': 'LinkSwift-MockDrive/1.0', referer: origin + '/',
        header: ['user-agent: LinkSwift-MockDrive/1.0', 'referer: ' + origin + '/', 'authorization: Bearer source-token'],
      }],
    });
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(send({ type: 'download', rowIds: [rowId] }, pageSender)).resolves.toEqual({
      ok: true, download: {
        plan: { version: expect.any(String), mode: 'auto', target: 'motrix' },
        failed: [{ id: rowId, error: '导出失败：导出器返回异常状态码。' }],
        links: { copy: url, requiresHeaders: true },
      },
    });
    await expect(send({ type: 'copy_direct', rowIds: [rowId] }, { ...pageSender, documentId: 'other' }))
      .resolves.toMatchObject({ ok: false });
  });

  it('persists picked directories and uses Settings paths for external and engine downloads', async () => {
    const origin = 'http://127.0.0.1:1234';
    const page = origin + '/ui/aliyun/home';
    const local = area();
    const session = area();
    const receive = vi.fn();
    const broadcast = vi.fn(async () => undefined);
    const port = {
      onMessage: { addListener: (cb: (data: unknown) => void) => { receive.mockImplementation(cb); } },
      onDisconnect: { addListener: vi.fn() },
      postMessage: vi.fn((request: Request) => {
        if (request.op === 'pick_directory') {
          queueMicrotask(() => receive({ v: 1, id: request.id, ok: true, path: '/tmp/picked', cancelled: false }));
          return;
        }
        if (request.op === 'submit') {
          queueMicrotask(() => receive({
            v: 1, id: request.id, ok: true,
            snapshot: { ...snapshot('1'), jobId: request.spec.jobId, saveDir: request.spec.saveDir, relativePath: request.spec.relativePath },
          }));
        }
      }),
    };
    let listener!: (message: PageMessage | UIMessage, sender: chrome.runtime.MessageSender, respond: (reply: ReplyData) => void) => void;
    const pageSender = { id: extensionId, frameId: 0, tab: { id: 8 }, documentId: 'doc', url: page } as chrome.runtime.MessageSender;
    const popupSender = { id: extensionId, url: `chrome-extension://${extensionId}/popup.html` } as chrome.runtime.MessageSender;
    const sendMessage = (message: PageMessage | UIMessage, from: chrome.runtime.MessageSender) =>
      new Promise<ReplyData>((resolve) => listener(message, from, resolve));
    const rpcCalls: { url: string; body: string }[] = [];

    vi.stubGlobal('chrome', {
      runtime: {
        id: extensionId, connectNative: () => port, sendMessage: broadcast,
        onMessage: { addListener: (handler: typeof listener) => { listener = handler; } },
      },
      storage: { local, session },
      tabs: { onRemoved: { addListener: vi.fn() } },
      scripting: { executeScript: async () => [{
        result: { files: [{ id: 'course', name: 'Course', size: null, folder: true, meta: { driveId: 'd1' } }], storage: { token: JSON.stringify({ access_token: 'tok' }) }, share: {} },
      }] },
      declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => undefined },
    });
    vi.stubGlobal('fetch', async (target: string | URL, init: RequestInit = {}) => {
      const url = typeof target === 'string' ? target : target.href;
      if (url.endsWith('/jsonrpc')) {
        const body = String(init.body ?? '');
        rpcCalls.push({ url, body });
        const parsed = JSON.parse(body) as { id: number; method: string };
        return Response.json({
          jsonrpc: '2.0', id: parsed.id,
          result: parsed.method === 'aria2.getVersion' ? { version: '1.37.0', enabledFeatures: ['HTTPS'] } : '0123456789abcdef',
        });
      }
      if (url.includes('/adrive/v3/file/list')) {
        const body = JSON.parse(String(init.body ?? '{}')) as { parent_file_id?: string };
        if (body.parent_file_id === 'course') {
          return Response.json({ items: [{ file_id: 'week1', name: 'Week1', type: 'folder' }], next_marker: '' });
        }
        return Response.json({ items: [{ file_id: 'file-1', name: 'clip.mp4', type: 'file', size: 5 }], next_marker: '' });
      }
      if (url.includes('/v2/file/get_download_url')) {
        return Response.json({ url: origin + '/files/clip.mp4', expiration: new Date(Date.now() + 60_000).toISOString() });
      }
      return new Response('not found', { status: 404 });
    });

    vi.resetModules();
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'classroom');
    await import('../../src/worker/index');

    const picked = await sendMessage({ type: 'pick_directory', persistTarget: 'engine' }, popupSender);
    expect(picked).toMatchObject({ ok: true, directory: { path: '/tmp/picked', cancelled: false } });
    expect(broadcast).toHaveBeenCalledWith({
      type: 'settings.directory', target: 'engine', path: '/tmp/picked', recentDirs: ['/tmp/picked'],
    });
    await expect(sendMessage({ type: 'pick_directory', persistTarget: 'engine' } as unknown as PageMessage, pageSender))
      .resolves.toMatchObject({ ok: false });

    const pagePick = await sendMessage({ type: 'pick_directory' }, pageSender);
    expect(pagePick).toMatchObject({ ok: false });

    await sendMessage({ type: 'settings.update', patch: {
      externalDownloader: 'aria2', rpc: { aria2: { endpoint: origin + '/jsonrpc', directory: '/tmp/rpc' } },
    } }, popupSender);
    await expect(sendMessage({ type: 'rpc.test', target: 'aria2' }, pageSender)).resolves.toMatchObject({ ok: false });
    await expect(sendMessage({ type: 'rpc.test', target: 'aria2' }, popupSender)).resolves.toEqual({
      ok: true, connection: 'Aria2 1.37.0',
    });

    const resolved = await sendMessage({ type: 'resolve', files: [] }, pageSender);
    if (!resolved.ok || !resolved.rows?.[0]) throw new Error('Resolve failed');
    const rowId = resolved.rows[0].id;
    await expect(sendMessage({ type: 'download', rowIds: [rowId] }, pageSender)).resolves.toMatchObject({
      ok: true, download: { plan: { mode: 'auto', target: 'aria2' }, failed: [] },
    });
    expect(JSON.parse(rpcCalls.at(-1)!.body).params[1]).toMatchObject({
      dir: '/tmp/rpc/Course/Week1', out: 'clip.mp4', referer: origin + '/',
    });
    expect(JSON.parse(rpcCalls.at(-1)!.body).params[1].header).toEqual(['referer: ' + origin + '/']);

    await sendMessage({ type: 'settings.update', patch: { downloadMode: 'engine' } }, popupSender);
    const stale = await sendMessage({ type: 'download', rowIds: [rowId], planVersion: resolved.downloadPlan?.version }, pageSender);
    expect(stale).toMatchObject({ ok: false, downloadPlan: { target: 'engine' } });
    expect(port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'submit' }));
    await expect(sendMessage({ type: 'download', rowIds: [rowId], planVersion: stale.downloadPlan?.version }, pageSender)).resolves.toMatchObject({
      ok: true, download: { plan: { mode: 'engine', target: 'engine' }, failed: [] },
    });
    expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      op: 'submit', spec: expect.objectContaining({ saveDir: '/tmp/picked', relativePath: 'Course/Week1' }),
    }));
  });
});
