import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Event as ProgressEvent, Reply, Request, Snapshot } from '@linkswift/protocol';
import type { Resolution } from '../../src/adapters';
import { projectPage } from '../../src/bridge/project';
import { detectRoute } from '../../src/shared/routes';
import { cookieDiscovery, requestDestination, scopedCookies } from '../../src/worker/cookies';
import { browserFetch } from '../../src/worker/http';
import { createLogger } from '../../src/worker/logger';
import { contentSender, oauthSender, uiSender } from '../../src/worker/sender';
import { exportHeaders } from '../../src/worker/export-headers';
import { migrateSettings, probeProfile, SettingsStore } from '../../src/worker/settings';
import { DebugTransport, NativeTransport, pickDirectory, probeEngine } from '../../src/worker/transport';
import { JobStore } from '../../src/worker/job-store';
import type { StoredJob } from '../../src/worker/job-store';
import { resolveProvider, selections } from '../../src/worker/provider';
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
    await expect(store.update(patch, { key: 'idm', value: 'invalid/id', origin: 'http://127.0.0.1:1001' })).rejects.toThrow('IDM Client ID');
    expect(local.set).not.toHaveBeenCalled();
    expect(session.set).not.toHaveBeenCalled();

    await expect(store.update(patch, { key: 'idm', value: 'valid-id_12', origin: 'http://127.0.0.1:1001' })).resolves.toMatchObject(patch);
    expect(local.set).toHaveBeenCalledExactlyOnceWith({
      'linkswift.settings': expect.objectContaining(patch), 'linkswift.secret.idm': 'valid-id_12',
    });
    await expect(store.update({ ...patch, persistRpcSecrets: false })).resolves.toMatchObject(patch);
    await expect(store.getSecret('idm')).resolves.toBe('valid-id_12');
    await expect(store.update({}, { key: 'idm', value: '', origin: 'http://127.0.0.1:1001' })).rejects.toThrow('IDM Client ID');
  });

  it.each(['http://localhost:6800', 'http://127.1:80', 'http://127.0.0.1:0', 'http://127.0.0.1/a?token',
    'http://127.0.0.1/a#', 'http://127.0.0.1/%zz', 'http://127.0.0.1/a b', '', null])(
    'rejects invalid endpoint %s for both testing and saving without writing a secret', async (endpoint) => {
      const local = area();
      const store = new SettingsStore(local, area());
      expect(probeProfile('aria2', (await store.get()).rpc.aria2, { endpoint })).toBeNull();
      await expect(store.update({ rpc: { aria2: { endpoint } } },
        { key: 'aria2', value: 'new', origin: 'http://127.0.0.1:16800' })).rejects.toThrow('RPC');
      expect(local.set).not.toHaveBeenCalled();
    });

  it('rolls back staged session keys when committing an RPC endpoint fails', async () => {
    const local = area({ 'linkswift.settings': { persistRpcSecrets: false } });
    const session = area({ 'linkswift.secret.aria2': 'old' });
    const store = new SettingsStore(local, session);
    local.set.mockRejectedValueOnce(new Error('quota'));
    await expect(store.update({ rpc: { aria2: { endpoint: 'http://127.0.0.1:9999/' } } },
      [{ key: 'aria2', value: 'new', origin: 'http://127.0.0.1:9999', previousOrigin: 'http://127.0.0.1:16800' },
        { key: 'motrix', value: 'new', origin: 'http://127.0.0.1:16800' }])).rejects.toThrow('quota');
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
  const cookies = {
    getAllCookieStores: async () => [{ id: '0', tabIds: [5, 9] }],
    get: async () => null,
  };
  async function oauthFixture(live = false) {
    vi.resetModules();
    vi.stubGlobal('__LINKSWIFT_PROFILE__', live ? 'live' : 'classroom');
    const { beginOAuth, completeOAuth, cachedOAuth } = await import('../../src/worker/oauth');
    const route = live ? detectRoute('https://pan.baidu.com/disk/main', 'live')! :
      detectRoute('http://127.0.0.1:2345/ui/mockdrive/home')!;
    const stores = [{ id: '0', tabIds: [5, 9] }, { id: '1', tabIds: [6, 10] }];
    const values = new Map([['0', 'private-session'], ['1', 'private-session']]);
    const get = vi.fn(async ({ storeId, name }: chrome.cookies.CookieDetails) => {
      const value = values.get(storeId!);
      return value && name === (live ? 'BDUSS' : 'mock_session') ? { value } : null;
    });
    const session = area();
    const create = vi.fn(async ({ windowId }: chrome.tabs.CreateProperties) => ({ id: windowId === 2 ? 10 : 9 }));
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      cookies: { getAllCookieStores: async () => stores, get, getAll: async () => [] },
      tabs: { create, sendMessage }, storage: { session },
    });
    async function start(tab = 5) {
      const windowId = tab === 5 ? 1 : 2;
      const consent = tab + 4;
      expect(await beginOAuth(route, '', { tab, windowId, document: 'original' })).toBe(true);
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ windowId }));
      const { state } = session.state['linkswift.oauth.pending.' + consent] as { state: string };
      const url = new URL(live ? 'https://openapi.baidu.com/oauth/2.0/login_success' : '/oauth/callback', route.page);
      url.hash = 'state=' + state + '&access_token=token-' + tab;
      return () => completeOAuth(consent, url);
    }
    const read = (tab = 5, page = route) => cachedOAuth(page, cookieDiscovery(chrome.cookies, tab));
    return { start, read, session, values, get, route, stores, sendMessage };
  }

  it('isolates identical sessions by store, provider and origin and never reads the legacy global slot', async () => {
    const { start, read, route, session, sendMessage } = await oauthFixture();
    session.state['linkswift.oauth.token.mockdrive.' + route.page.origin] = { token: 'legacy', expires: Date.now() + 60000 };
    expect(await read()).toBeUndefined();
    const finish = await start();
    expect(JSON.stringify(session.state)).not.toContain('private-session');
    expect(await Promise.all([finish(), finish()])).toEqual([true, false]);
    expect(await read(6)).toBeUndefined();
    expect(await read(99)).toBeUndefined();
    expect(await read(5, detectRoute('http://127.0.0.1:2345/ui/baidu/home')!)).toBeUndefined();
    expect(await read(5, detectRoute('http://127.0.0.1:2346/ui/mockdrive/home')!)).toBeUndefined();
    expect(await (await start(6))()).toBe(true);
    expect(await read(6)).toBe('token-6');
    expect(await read()).toBe('token-5');
    expect(JSON.stringify(session.state)).not.toContain('private-session');
    expect(JSON.stringify(sendMessage.mock.calls)).not.toMatch(/token-|private-session/);
  });

  it('revalidates the login before provider requests and evicts tokens on logout or account change', async () => {
    const { start, route, session, values } = await oauthFixture();
    values.clear();
    const finish = await start();
    values.set('0', 'signed-in');
    expect(await finish()).toBe(true);
    const { resolveProvider } = await import('../../src/worker/provider');
    async function authorization() {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ items: [] }));
      await resolveProvider(route, 5, { files: [], storage: {}, share: {} }, [{ id: '1', name: 'file', size: null }], fetcher);
      return new Headers(fetcher.mock.calls[0]![1]?.headers).get('Authorization');
    }
    expect(await authorization()).toBe('Bearer token-5');
    values.set('0', 'different-login');
    expect(await authorization()).toBeNull();
    expect(session.state).toEqual({});
    values.set('0', 'signed-in');
    expect(await authorization()).toBeNull();
    expect(await (await start())()).toBe(true);
    values.clear();
    expect(await authorization()).toBeNull();
    expect(session.state).toEqual({});
  });

  it('evicts the prior account even if another login interrupts consent and later switches back', async () => {
    const { start, read, values } = await oauthFixture(true);
    expect(await (await start())()).toBe(true);
    const finish = await start();
    values.set('0', 'other-login');
    expect(await finish()).toBe(false);
    values.set('0', 'private-session');
    expect(await read()).toBeUndefined();
  });

  it.each(['logout', 'switched login', 'different store', 'closed source', 'missing login'])(
    'rejects consent with an unverifiable context (%s)', async scenario => {
      const { start, values, stores, session, sendMessage } = await oauthFixture();
      if (scenario === 'missing login') values.clear();
      const finish = await start();
      if (scenario === 'logout') values.clear();
      if (scenario === 'switched login') values.set('0', 'other');
      if (scenario === 'different store') stores[1].tabIds.push(stores[0].tabIds.pop()!);
      if (scenario === 'closed source') stores[0].tabIds.shift();
      expect(await finish()).toBe(false);
      expect(session.state).toEqual({});
      expect(sendMessage).toHaveBeenCalledWith(5, { type: 'oauth.result', ok: false }, { documentId: 'original' });
    });

  it('uses Baidu login cookies only in the initiating store and fails closed on lookup errors or expiry', async () => {
    const { start, read, get, session } = await oauthFixture(true);
    expect(await (await start())()).toBe(true);
    expect(await read()).toBe('token-5');
    expect(get).toHaveBeenCalledWith({ name: 'BDUSS', storeId: '0', url: 'https://pan.baidu.com/' });
    expect(JSON.stringify(session.state)).not.toContain('private-session');
    get.mockRejectedValueOnce(new Error('private-session'));
    expect(await read()).toBeUndefined();
    const record = Object.values(session.state)[0] as { expires: number };
    record.expires = Date.now() - 1;
    expect(await read()).toBeUndefined();
    expect(session.state).toEqual({});
  });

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
    vi.stubGlobal('chrome', { cookies, tabs: { create }, storage: { session } });

    expect(await beginOAuth(route, clientId, { tab: 5 })).toBe(true);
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
    vi.stubGlobal('chrome', { cookies, tabs, storage: { session: area() } });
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
    vi.stubGlobal('chrome', { cookies, tabs: { create }, storage: { session: area() } });

    expect(await beginOAuth(route, 'custom-client', { tab: 5 })).toBe(true);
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
    expect(await submit()).toBe('duplicate');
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
    vi.stubGlobal('chrome', { storage: { session }, tabs: { get: async () => ({ url: route.page.href }) },
      scripting: { executeScript: async () => [{ result: { files: [], storage: {}, share: { pwd_id: 'key' } } }] },
    });
    const send = vi.fn(async (request: Request): Promise<Reply> => ({
      v: 1, id: request.id, ok: true, snapshot: request.op === 'submit' ? snapshot('1', 'failed') : snapshot('2'),
    }));
    const source = { url: route.page.href, headers: [], cookies: [] };
    const refresh = vi.fn(async () => source);
    const create = () => new JobQueue(async () => ({ send, close: vi.fn() }), refresh);
    await create().submit(route, 1, jobId, { id: 'file', name: 'f', size: '1', meta }, source);
    expect(await create().control(jobId, 'resume')).toBe(true);
    const safe = provider === '123pan' ? meta : { shareDigest: expect.stringMatching(/^[a-f0-9]{64}$/) };
    expect(refresh).toHaveBeenCalledWith(expect.anything(), 1, expect.objectContaining({ meta: safe }),
      provider === '123pan' ? undefined : expect.objectContaining({ projection: expect.objectContaining({ share: { pwd_id: 'key' } }) }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'subscribe', afterSeq: '2' }));
  });

  it('rebinds only a matching share on cold start, without persisting share credentials', async () => {
    const origin = 'http://127.0.0.1:1234';
    const route = detectRoute(origin + '/ui/quark/share?shareId=private')!;
    const source = { url: origin + '/file?ticket=private', headers: [], cookies: [] };
    const storage = { session: area(), local: area() };
    const query = vi.fn().mockResolvedValue([{ id: 17, url: origin + '/ui/quark/share?shareId=other' }]);
    vi.stubGlobal('chrome', { storage, tabs: { query },
      scripting: { executeScript: async () => [{ result: { files: [], storage: {}, share: { pwd_id: 'private' } } }] },
    });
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
    expect(refresh).toHaveBeenCalledWith(expect.anything(), 18, expect.objectContaining({ meta: { shareDigest: expect.any(String) } }),
      expect.objectContaining({ projection: expect.objectContaining({ share: { pwd_id: 'private' } }) }));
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
    storage.session.set.mockRejectedValueOnce(new Error('quota')).mockRejectedValueOnce(new Error('quota'));
    expect(await submit()).toBe('storage');
    expect(send).not.toHaveBeenCalled();
    expect(storage.local.state).toEqual({});
    expect(await queue.list()).toEqual([]);
    storage.session.set.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('quota')).mockRejectedValueOnce(new Error('quota'));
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
    const mismatch = transport.send(subscribe);
    next.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ ...incoming, snapshot: { ...snapshot('5'), jobId: id } }) }));
    await expect(mismatch).rejects.toThrow();
    fetcher.mockResolvedValueOnce(Response.json({ v: 1, id, ok: true, chunks: [], next: null }));
    await expect(transport.send({ v: 1, id, op: 'get', jobId })).rejects.toThrow('Invalid debug reply');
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

    const updated = await store.update({ engine: { downloadDir: '/tmp/downloads' } },
      { key: 'aria2', value: 'secret-token', origin: 'http://127.0.0.1:16800' });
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
      secret: { key: 'motrix', value: 'motrix-token', origin: new URL(endpoint).origin, previousOrigin: 'http://127.0.0.1:16800' },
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

describe('concurrent recovery and native liveness', () => {
  const route = detectRoute('http://127.0.0.1:1234/ui/mockdrive/home')!;
  const source = { url: route.page.origin + '/file', headers: [], cookies: [] };
  const spec = { jobId, provider: 'mockdrive', fileId: 'file', fileName: 'f', expectedBytes: '1', expectedSha256: null };
  const missing = { v: 1, id, ok: false, error: 'NOT_FOUND' } as const;
  const ack = (value: Snapshot): Reply => ({ v: 1, id, ok: true, snapshot: value });
  function recover(send: (request: Request) => Promise<Reply>, refresh = async () => source, value: Snapshot | null = null) {
    const session = area({ ['linkswift.job.' + jobId]: { spec, providerTab: 1, mode: 'home', snapshot: value,
      origin: route.page.origin, path: route.page.pathname, fileMeta: {} } });
    vi.stubGlobal('chrome', { storage: { session, local: area() }, tabs: { get: async () => ({ url: route.page.href }) } });
    return new JobQueue(async () => ({ send, close: vi.fn() }), refresh);
  }

  it('retries failed initialization after backoff and reports recovery', async () => {
    vi.useFakeTimers();
    try {
      const local = area();
      local.get.mockRejectedValueOnce(new Error('unavailable'));
      vi.stubGlobal('chrome', { storage: { local, session: area() } });
      const queue = new JobQueue(async () => ({ send: vi.fn(), close: vi.fn() }), async () => null);
      await expect(queue.list()).rejects.toThrow('unavailable');
      expect(queue.restoreError).toBeTruthy();
      const retry = queue.list();
      expect(local.get).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(100);
      expect(await retry).toEqual([]);
      expect(queue.restoreError).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('stops polling missing jobs and permits removal, same-row and newly resolved submissions', async () => {
    vi.useFakeTimers();
    try {
      let submits = 0;
      const send = vi.fn(async (request: Request) => {
        if (request.op !== 'submit') return missing;
        if (++submits === 1) throw new Error('lost');
        return ack({ ...snapshot('2', 'completed'), jobId: request.spec.jobId });
      });
      vi.stubGlobal('chrome', { storage: { local: area(), session: area() } });
      const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
      const input = { id: 'file', name: 'f', size: '1' };
      expect(await queue.submit(route, 1, jobId, input, source)).toBe('rejected');
      expect(await queue.list()).toMatchObject([{ missing: true }]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(send).toHaveBeenCalledTimes(2);
      expect(await queue.submit(route, 1, jobId, input, source)).toBe('submitted');
      expect(await queue.submit(route, 1, crypto.randomUUID(), input, source)).toBe('submitted');
      expect(await queue.control(jobId, 'remove')).toBe(true);
      expect(await queue.list()).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it('releases a missing subscription and supports explicit resubmit with immediate completion', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async (request: Request) => request.op === 'submit' ? ack(snapshot('3', 'completed')) : missing);
      const queue = recover(send, undefined, snapshot('1'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(send).toHaveBeenCalledOnce();
      expect(await queue.list()).toMatchObject([{ missing: true }]);
      expect(await queue.control(jobId, 'resubmit')).toBe(true);
      expect(await chrome.storage.local.get(null)).toEqual({});
      expect(await new JobStore().load()).toMatchObject([{ snapshot: { phase: 'completed' } }]);
    } finally { vi.useRealTimers(); }
  });

  it('preserves cancellation when the submit ack arrives after the terminal cancel', async () => {
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Reply>();
    const send = vi.fn(async (request: Request) => {
      if (request.op === 'submit') {
        entered.resolve();
        return response.promise;
      }
      return ack(snapshot('2', 'canceled'));
    });
    vi.stubGlobal('chrome', { storage: { local: area(), session: area() } });
    const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
    const submit = queue.submit(route, 1, jobId, { id: 'file', name: 'f', size: null }, source);
    await entered.promise;
    expect(await queue.control(jobId, 'cancel')).toBe(true);
    response.resolve(ack(snapshot('1')));
    expect(await submit).toBe('rejected');
    expect(await queue.list()).toMatchObject([{ snapshot: { phase: 'canceled' } }]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('waits for durable cancellation and surfaces a failed write before retry', async () => {
    const send = vi.fn(async () => ack(snapshot('3', 'canceled')));
    const queue = recover(send, undefined, snapshot('1'));
    await queue.event({ v: 1, event: 'progress', snapshot: snapshot('1') });
    const write = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    vi.mocked(chrome.storage.local.set).mockImplementationOnce(() => {
      entered.resolve();
      return write.promise;
    });
    const cancel = queue.control(jobId, 'cancel');
    await entered.promise;
    expect(send).not.toHaveBeenCalled();
    write.reject(new Error('unavailable'));
    expect(await cancel).toBe(false);
    await queue.event({ v: 1, event: 'progress', snapshot: snapshot('2') });
    expect(await queue.list()).toMatchObject([{ cancelRequested: true, problem: 'cancelStorage' }]);
    expect(send).not.toHaveBeenCalled();
    expect(await queue.control(jobId, 'cancel')).toBe(true);
    expect(await queue.list()).toMatchObject([{ problem: undefined, snapshot: { phase: 'canceled' } }]);
  });

  it('keeps the cancel error through failed background saves until progress durably commits the intent', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => ack(snapshot('5', 'canceled')));
      const queue = recover(send, undefined, snapshot('1'));
      await queue.event({ v: 1, event: 'progress', snapshot: snapshot('1') });
      const write = vi.mocked(chrome.storage.local.set);
      const save = write.getMockImplementation()!;
      write.mockRejectedValue(new Error('full'));
      expect(await queue.control(jobId, 'cancel')).toBe(false);
      for (const seq of ['2', '3']) {
        await queue.event({ v: 1, event: 'progress', snapshot: snapshot(seq) });
        await vi.advanceTimersByTimeAsync(1500);
        expect(await queue.list()).toMatchObject([{ problem: 'cancelStorage', cancelRequested: true }]);
        expect(send).not.toHaveBeenCalled();
      }
      write.mockImplementation(save);
      await queue.event({ v: 1, event: 'progress', snapshot: snapshot('4') });
      await vi.advanceTimersByTimeAsync(500);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'cancel' }));
      expect(await queue.list()).toMatchObject([{ snapshot: { phase: 'canceled' }, problem: undefined }]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['retry', 'completed', 'failed', 'canceled'] as const)('settles a failed cancel write on %s', async outcome => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => ack(snapshot('4', 'canceled')));
      const queue = recover(send, undefined, snapshot('1'));
      await queue.event({ v: 1, event: 'progress', snapshot: snapshot('1') });
      vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('full'));
      expect(await queue.control(jobId, 'cancel')).toBe(false);
      expect(queue.problemFor(jobId)).toBe('cancelStorage');
      if (outcome !== 'retry') await queue.event({ v: 1, event: 'progress', snapshot: snapshot('3', outcome) });
      await vi.advanceTimersByTimeAsync(1000);
      expect(send).toHaveBeenCalledTimes(outcome === 'retry' ? 1 : 0);
      if (outcome === 'retry') expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'cancel' }));
      expect(queue.problemFor(jobId)).not.toBe('cancelStorage');
      expect((await queue.list())[0].cancelRequested).toBeFalsy();
    } finally { vi.useRealTimers(); }
  });

  it('allows resume after a transitional cancel ends in failed IO', async () => {
    const send = vi.fn(async (request: Request) => ack(snapshot(request.op === 'resume' ? '4' : '2')));
    const queue = recover(send, undefined, snapshot('1'));
    expect(await queue.control(jobId, 'cancel')).toBe(true);
    await queue.event({ v: 1, event: 'progress', snapshot: { ...snapshot('3', 'failed'), error: 'IO' } });
    expect(await queue.list()).toMatchObject([{ problem: 'engine' }]);
    expect(await new JobStore().load()).toMatchObject([{ cancelRequested: false }]);
    expect(await queue.control(jobId, 'resume')).toBe(true);
  });

  it('checks failed jobs exactly once on cold start', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => ack(snapshot('2', 'completed')));
      const queue = recover(send, undefined, snapshot('1', 'failed'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'get' }));
      expect(await queue.list()).toMatchObject([{ snapshot: { phase: 'completed' } }]);
    } finally { vi.useRealTimers(); }
  });

  it('bounds all background calls while allowing interactive controls through', async () => {
    const gate = Promise.withResolvers<void>();
    const saturated = Promise.withResolvers<void>();
    let pending = 0;
    let peak = 0;
    vi.stubGlobal('chrome', { storage: { local: area(), session: area() } });
    const queue = new JobQueue(async () => ({
      close: vi.fn(),
      send: async request => {
        const jobId = request.op === 'submit' ? request.spec.jobId : 'jobId' in request ? request.jobId : '';
        if (request.op !== 'pause') {
          peak = Math.max(peak, ++pending);
          if (request.op === 'subscribe') {
            if (pending === 8) saturated.resolve();
            await gate.promise;
          }
          pending--;
        }
        return ack({ ...snapshot(request.op === 'pause' ? '2' : '1'), jobId });
      },
    }), async () => null);
    const inputs = Array.from({ length: 30 }, (_, i) => ({
      id: crypto.randomUUID(), source, file: { id: String(i), name: String(i), size: null },
    }));
    const submit = queue.submitMany(route, 1, inputs);
    await saturated.promise;
    await submit;
    expect(await queue.control(inputs[0].id, 'pause')).toBe(true);
    gate.resolve();
    expect(peak).toBe(8);
  });

  it.each(['paused', 'needs_source', 'failed'] as const)('releases a %s subscription and resumes on a new native port', async phase => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('chrome', { storage: { session: area() }, tabs: { get: async () => ({ url: route.page.href }) } });
      const disconnect = vi.fn();
      const offline = vi.fn();
      let receive!: (value: unknown) => void;
      const postMessage = vi.fn((request: Request) => {
        const seq = request.op === 'resume' || (request.op === 'subscribe' && request.afterSeq === '3') ? '3' : '1';
        receive({ ...ack(snapshot(seq)), id: request.id });
      });
      const connect = vi.fn(() => ({
        onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
        onDisconnect: { addListener: vi.fn() }, postMessage, disconnect,
      } as unknown as chrome.runtime.Port));
      const transport = new NativeTransport(connect, event => void queue.event(event), offline);
      const queue = new JobQueue(async () => transport, async () => source);
      expect(await queue.submit(route, 1, jobId, { id: 'file', name: 'f', size: '1' }, source)).toBe('submitted');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(disconnect).not.toHaveBeenCalled();
      receive({ v: 1, event: 'progress', snapshot: snapshot('2', phase) });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.connection).toBeNull();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(offline).not.toHaveBeenCalled();
      expect(await queue.list()).toMatchObject([{ snapshot: { phase }, problem: undefined }]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(connect).toHaveBeenCalledOnce();
      expect(await queue.control(jobId, 'resume')).toBe(true);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(postMessage.mock.lastCall![0]).toMatchObject({ op: 'subscribe', afterSeq: '3' });
      expect(disconnect).toHaveBeenCalledOnce();
      transport.close();
    } finally { vi.useRealTimers(); }
  });

  it('ignores an old subscription failure after a pause and resume', async () => {
    vi.useFakeTimers();
    try {
      const old = Promise.withResolvers<Reply>();
      const send = vi.fn(async (request: Request) => {
        if (request.op === 'subscribe' && request.afterSeq === '1') return old.promise;
        return ack(snapshot('3'));
      });
      const queue = recover(send, undefined, snapshot('1'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'subscribe', afterSeq: '1' }));
      await queue.event({ v: 1, event: 'progress', snapshot: snapshot('2', 'paused') });
      expect(await queue.control(jobId, 'resume')).toBe(true);
      expect(send.mock.lastCall![0]).toMatchObject({ op: 'subscribe', afterSeq: '3' });
      old.reject(new Error('late'));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await queue.list()).toMatchObject([{ problem: undefined, snapshot: { seq: '3' } }]);
      expect(send).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });

  it('cancels idle release on fresh progress but ignores stale and repeated stationary events', async () => {
    vi.useFakeTimers();
    try {
      const disconnect = vi.fn();
      let receive!: (value: unknown) => void;
      const client = new NativeTransport(() => ({
        onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
        onDisconnect: { addListener: vi.fn() }, postMessage: vi.fn(), disconnect,
      } as unknown as chrome.runtime.Port), vi.fn());
      const subscribed = client.send({ v: 1, id, op: 'subscribe', afterSeq: '0', jobId });
      receive(ack(snapshot('2', 'paused')));
      await subscribed;
      await vi.advanceTimersByTimeAsync(14_000);
      receive({ v: 1, event: 'progress', snapshot: snapshot('3', 'queued') });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(disconnect).not.toHaveBeenCalled();
      receive({ v: 1, event: 'progress', snapshot: snapshot('4', 'paused') });
      await vi.advanceTimersByTimeAsync(14_000);
      receive({ v: 1, event: 'progress', snapshot: snapshot('3') });
      receive({ v: 1, event: 'progress', snapshot: snapshot('5', 'paused') });
      await vi.advanceTimersByTimeAsync(1000);
      expect(disconnect).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('keeps a mixed queue alive and rejects a stale subscribe reply overtaken by a pause', async () => {
    vi.useFakeTimers();
    try {
      const other = crypto.randomUUID();
      const disconnect = vi.fn();
      let receive!: (value: unknown) => void;
      const client = new NativeTransport(() => ({
        onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
        onDisconnect: { addListener: vi.fn() }, postMessage: vi.fn(), disconnect,
      } as unknown as chrome.runtime.Port), vi.fn());
      const subscribe = (jobId: string) => client.send({ v: 1, id, op: 'subscribe', afterSeq: '0', jobId });
      const a = subscribe(jobId);
      receive({ v: 1, event: 'progress', snapshot: snapshot('2', 'paused') });
      receive(ack(snapshot('1')));
      await a;
      const b = subscribe(other);
      receive(ack({ ...snapshot('4', 'verifying'), jobId: other }));
      await b;
      receive({ v: 1, event: 'progress', snapshot: { ...snapshot('3', 'paused'), jobId: other } });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(disconnect).not.toHaveBeenCalled();
      receive({ v: 1, event: 'progress', snapshot: { ...snapshot('5', 'needs_source'), jobId: other } });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(disconnect).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('rejects mismatched RPC operations and job IDs and releases idle ports only after completion', async () => {
    vi.useFakeTimers();
    try {
      const disconnect = vi.fn();
      let receive!: (value: unknown) => void;
      const client = new NativeTransport(() => ({
        onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
        onDisconnect: { addListener: vi.fn() }, postMessage: vi.fn(), disconnect,
      } as unknown as chrome.runtime.Port), vi.fn());
      const get = { v: 1, id, op: 'get', jobId } satisfies Request;
      for (const reply of [{ v: 1, id, ok: true, path: null, cancelled: true }, ack({ ...snapshot('1'), jobId: crypto.randomUUID() })]) {
        const sent = client.send(get);
        receive(reply);
        await expect(sent).rejects.toThrow();
      }
      disconnect.mockClear();
      const probe = client.send(get);
      receive(missing);
      await probe;
      await vi.advanceTimersByTimeAsync(16_000);
      expect(disconnect).toHaveBeenCalledOnce();
      const subscribed = client.send({ ...get, op: 'subscribe', afterSeq: '0' });
      receive(ack(snapshot('1')));
      await subscribed;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(disconnect).toHaveBeenCalledOnce();
      receive({ v: 1, event: 'progress', snapshot: snapshot('2', 'completed') });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(disconnect).toHaveBeenCalledTimes(2);
      const late = client.send({ ...get, op: 'subscribe', afterSeq: '0' });
      receive({ v: 1, event: 'progress', snapshot: snapshot('2', 'completed') });
      receive(ack(snapshot('1')));
      await late;
      await vi.advanceTimersByTimeAsync(16_000);
      expect(disconnect).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });

  it.each(['refresh', 'second lookup', 'submit', 'resume'])('invalidates manual recovery at %s', async (boundary) => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let gets = 0;
    let cancels = 0;
    const send = vi.fn(async (request: Request): Promise<Reply> => {
      if (request.op === 'get') {
        if (++gets === 2 && boundary === 'second lookup') {
          reached.resolve();
          await release.promise;
        }
        return missing;
      }
      if (request.op === 'cancel') {
        if (++cancels === 1 && boundary === 'submit') return missing;
        return ack(snapshot('4', 'canceled'));
      }
      if (request.op === 'submit' || request.op === 'resume') {
        reached.resolve();
        await release.promise;
      }
      return ack(snapshot('3'));
    });
    const queue = recover(send, async () => {
      if (boundary === 'refresh') {
        reached.resolve();
        await release.promise;
      }
      return source;
    }, boundary === 'resume' ? snapshot('1', 'paused') : null);
    const resume = queue.control(jobId, 'resume');
    await reached.promise;
    const cancel = queue.control(jobId, 'cancel');
    if (boundary !== 'second lookup') expect(await cancel).toBe(true);
    release.resolve();
    expect(await cancel).toBe(true);
    expect(await resume).toBe(false);
    const ops = send.mock.calls.map(([request]) => request.op);
    if (boundary === 'submit') expect(ops).toEqual(['get', 'get', 'submit', 'cancel', 'cancel']);
    else expect(ops).not.toContain('submit');
    expect(ops).not.toContain('subscribe');
    expect((await queue.list()).every((job) => job.snapshot?.phase === 'canceled')).toBe(true);
  });

  it('never dispatches a recovered submit when cancel races the pre-submit write', async () => {
    const send = vi.fn(async (): Promise<Reply> => missing);
    const queue = recover(send);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(chrome.storage.session.set).mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const resume = queue.control(jobId, 'resume');
    await entered.promise;
    const cancel = queue.control(jobId, 'cancel');
    release.resolve();
    expect(await cancel).toBe(true);
    expect(await resume).toBe(false);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'submit' }));
  });

  it.each(['pause', 'cancel'] as const)('waits for the subscribed terminal state after a slow %s ack', async (op) => {
    const send = vi.fn(async () => ack(snapshot('2')));
    const queue = recover(send, undefined, snapshot('1'));
    expect(await queue.control(jobId, op)).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'subscribe', afterSeq: '2' }));
    const final = snapshot('3', op === 'pause' ? 'paused' : 'canceled');
    await queue.event({ v: 1, event: 'progress', snapshot: final });
    expect(await queue.list()).toMatchObject([{ snapshot: final }]);
  });

  it('keeps cancel intent after restart when the engine has only acknowledged a transitional snapshot', async () => {
    vi.useFakeTimers();
    try {
      const queue = recover(async () => ack(snapshot('2')), undefined, snapshot('1'));
      expect(await queue.control(jobId, 'cancel')).toBe(true);
      const refresh = vi.fn(async () => source);
      const send = vi.fn(async () => ack(snapshot('4', 'canceled')));
      const restored = new JobQueue(async () => ({ send, close: vi.fn() }), refresh);
      expect(await restored.control(jobId, 'resume')).toBe(false);
      await restored.event({ v: 1, event: 'progress', snapshot: { ...snapshot('3', 'needs_source'), error: 'AUTH_EXPIRED' } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(refresh).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'cancel' }));
      expect(await restored.list()).toMatchObject([{ snapshot: { phase: 'canceled' } }]);
    } finally { vi.useRealTimers(); }
  });

  it('reconciles a cancel conflict after completion while disconnected', async () => {
    vi.useFakeTimers();
    try {
      const completed = snapshot('3', 'completed');
      const send = vi.fn(async (request: Request): Promise<Reply> =>
        request.op === 'get' ? ack(completed) : { v: 1, id, ok: false, error: 'CONFLICT' });
      send.mockRejectedValueOnce(new Error('offline'));
      const queue = recover(send, undefined, snapshot('1'));
      expect(await queue.control(jobId, 'cancel')).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(await new JobStore().load()).toMatchObject([{ cancelRequested: true }]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await queue.list()).toMatchObject([{ snapshot: completed, problem: undefined }]);
      expect(await chrome.storage.local.get(null)).toEqual({});
      expect(await new JobStore().load()).toMatchObject([{ snapshot: completed, cancelRequested: false }]);
      const restored = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
      expect(await restored.list()).toMatchObject([{ snapshot: completed }]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(send.mock.calls.map(([request]) => request.op)).toEqual(['cancel', 'cancel', 'get']);
    } finally { vi.useRealTimers(); }
  });

  it('reconnects without a watcher', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => ack(snapshot('2')));
      const queue = recover(send, undefined, snapshot('1'));
      await queue.event({ v: 1, event: 'progress', snapshot: snapshot('2') });
      queue.disconnected();
      await vi.advanceTimersByTimeAsync(1000);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'subscribe', afterSeq: '2' }));
    } finally { vi.useRealTimers(); }
  });

  it.each(['silent', 'picker', 'late traffic'])('shares health checks and protects valid traffic on a %s port', async (mode) => {
    vi.useFakeTimers();
    try {
      const postMessage = vi.fn();
      const disconnect = vi.fn();
      const notify = vi.fn();
      let receive!: (value: unknown) => void;
      const connect = vi.fn(() => ({
        onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
        onDisconnect: { addListener: vi.fn() }, postMessage, disconnect,
      } as unknown as chrome.runtime.Port));
      const transport = new NativeTransport(connect, vi.fn(), notify);
      const picker = mode === 'picker' ? pickDirectory(transport, '').catch(() => null) : undefined;
      const requests = Promise.allSettled(Array.from({ length: 3 }, () =>
        transport.send({ v: 1, id: crypto.randomUUID(), op: 'get', jobId })));
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await requests).every((result) => result.status === 'rejected')).toBe(true);
      expect(postMessage).toHaveBeenCalledTimes(4);
      if (mode === 'late traffic') receive({ v: 1, event: 'progress', snapshot: snapshot('4') });
      await vi.advanceTimersByTimeAsync(2000);
      if (mode !== 'picker') {
        expect(disconnect).toHaveBeenCalledOnce();
        expect(notify).toHaveBeenCalledOnce();
        expect((await probeEngine(transport, extensionId)).connected).toBe(false);
        expect(connect).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(500);
        const retry = probeEngine(transport, extensionId);
        expect(connect).toHaveBeenCalledTimes(2);
        receive({ ...missing, id: postMessage.mock.lastCall![0].id });
        expect((await retry).connected).toBe(true);
      } else expect(disconnect).not.toHaveBeenCalled();
      transport.close();
      await picker;
    } finally { vi.useRealTimers(); }
  });
});

describe('queue persistence and identity', () => {
  const route = detectRoute('http://127.0.0.1:1234/ui/mockdrive/home')!;
  const source = { url: route.page.origin + '/file', headers: [], cookies: [] };
  const job: StoredJob = {
    spec: { jobId, provider: 'mockdrive', fileId: 'file', fileName: 'file', expectedBytes: '1', expectedSha256: null },
    snapshot: snapshot('1'), providerTab: 1, mode: 'home', origin: route.page.origin, path: route.page.pathname,
    fileMeta: {}, created: 1,
  };
  const quota = new DOMException('quota', 'QuotaExceededError');

  it.each(['completed', 'canceled', 'cancel', 'renewed', 'delete'] as const)(
    'survives a crash before retries following a partial %s write', async transition => {
      vi.useFakeTimers();
      try {
        for (const failed of ['local', 'session']) {
          const local = area();
          const session = area();
          vi.stubGlobal('chrome', { storage: { local, session } });
          const store = new JobStore();
          await store.save(job);
          const deleting = transition === 'delete';
          const next = transition === 'cancel' ? { ...job, cancelRequested: true } :
            transition === 'renewed' ? { ...job, renewed: true } :
              { ...job, snapshot: snapshot('2', transition === 'completed' ? 'completed' : 'canceled') };
          if (failed === 'local') local.set.mockRejectedValueOnce(quota);
          else if (deleting) session.remove.mockRejectedValueOnce(quota);
          else session.set.mockRejectedValueOnce(quota).mockRejectedValueOnce(quota);
          await expect(deleting ? store.remove(jobId) : store.save(next)).rejects.toThrow();
          // Simulate the worker dying without running even the first retry.
          vi.clearAllTimers();
          const recovered = await new JobStore().load();
          if (deleting) expect(recovered).toEqual([]);
          else if (transition === 'cancel') expect(recovered).toMatchObject([{ cancelRequested: true }]);
          else if (transition === 'renewed') expect(recovered).toMatchObject([{ renewed: true }]);
          else expect(recovered).toMatchObject([{ snapshot: next.snapshot }]);
          expect(await new JobStore().load()).toEqual(recovered);
          if (deleting || transition === 'completed' || transition === 'canceled') expect(local.state).toEqual({});
        }
      } finally { vi.useRealTimers(); }
    });

  it('persists renewal even if a newer session record has lost the flag', async () => {
    const local = area({ ['linkswift.resume.' + jobId]: { ...job, revision: 2, renewed: true } });
    const session = area({ ['linkswift.job.' + jobId]: { ...job, revision: 3, renewed: false } });
    vi.stubGlobal('chrome', { storage: { local, session } });
    expect(await new JobStore().load()).toMatchObject([{ renewed: true }]);
    expect(session.state['linkswift.job.' + jobId]).toMatchObject({ renewed: true });
  });

  it('keeps unrelated progress on its original 500ms deadline during immediate saves and retries', async () => {
    vi.useFakeTimers();
    try {
      const session = area();
      vi.stubGlobal('chrome', { storage: { session } });
      const store = new JobStore();
      const other = crypto.randomUUID();
      const progress = (seq: string) => store.save({ ...job, spec: { ...job.spec, jobId: other },
        snapshot: { ...snapshot(seq), jobId: other } }, true);
      progress('2');
      await vi.advanceTimersByTimeAsync(200);
      session.set.mockRejectedValueOnce(new Error('unavailable'));
      await expect(store.save(job)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(100);
      progress('3');
      await store.saveMany([{ ...job, snapshot: snapshot('2', 'paused') }]);
      await vi.advanceTimersByTimeAsync(199);
      expect(session.set).toHaveBeenCalledTimes(3);
      for (const [values] of session.set.mock.calls) expect(Object.keys(values)).toEqual(['linkswift.job.' + jobId]);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.set).toHaveBeenCalledTimes(4);
      expect(session.set.mock.lastCall![0]).toEqual({ ['linkswift.job.' + other]: expect.objectContaining({
        snapshot: expect.objectContaining({ seq: '3' }),
      }) });
    } finally { vi.useRealTimers(); }
  });

  it('promotes only the target ID, preserves newer progress and never replays it after removal', async () => {
    vi.useFakeTimers();
    try {
      const session = area();
      vi.stubGlobal('chrome', { storage: { session } });
      const store = new JobStore();
      const key = 'linkswift.job.' + jobId;
      store.save({ ...job, snapshot: snapshot('3') }, true);
      await store.save({ ...job, snapshot: snapshot('2') });
      expect(session.state[key]).toMatchObject({ revision: 1, snapshot: { seq: '3' } });
      store.save({ ...job, snapshot: snapshot('4') }, true);
      await store.save({ ...job, snapshot: snapshot('5', 'paused') });
      expect(session.state[key]).toMatchObject({ revision: 3, snapshot: { seq: '5', phase: 'paused' } });
      store.save({ ...job, snapshot: snapshot('6') }, true);
      await store.remove(jobId);
      await vi.advanceTimersByTimeAsync(1000);
      expect(session.set).toHaveBeenCalledTimes(2);
      expect(session.state[key]).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('acknowledges normal saves independently of a failed terminal group', async () => {
    vi.useFakeTimers();
    try {
      const session = area();
      vi.stubGlobal('chrome', { storage: { local: area(), session } });
      const store = new JobStore();
      session.set.mockRejectedValueOnce(new Error('unavailable'));
      const terminal = store.save({ ...job, snapshot: snapshot('2', 'completed') });
      const other = crypto.randomUUID();
      const ok = store.save({ ...job, spec: { ...job.spec, jobId: other }, snapshot: null });
      expect((await Promise.allSettled([terminal, ok])).map(row => row.status)).toEqual(['rejected', 'fulfilled']);
      expect(session.state['linkswift.job.' + other]).toBeDefined();
    } finally { vi.useRealTimers(); }
  });

  it.each(['local.set', 'session.set', 'local.remove', 'session.remove'])('recovers a failed %s on restart', async (op) => {
    vi.useFakeTimers();
    try {
      const local = area();
      const session = area();
      vi.stubGlobal('chrome', { storage: { local, session } });
      const store = new JobStore();
      if (op === 'local.set') local.set.mockRejectedValueOnce(quota);
      await store.save(job)?.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(200);
      expect(await new JobStore().load()).toMatchObject([{ snapshot: job.snapshot }]);
      expect(local.state['linkswift.resume.' + jobId]).toBeTruthy();
      if (op === 'session.remove') {
        session.remove.mockRejectedValueOnce(quota);
        await expect(store.remove(jobId)).rejects.toThrow();
      } else {
        if (op === 'local.remove') local.remove.mockRejectedValueOnce(quota);
        if (op === 'session.set') session.set.mockRejectedValueOnce(quota).mockRejectedValueOnce(quota);
        await store.save({ ...job, snapshot: snapshot('2', 'completed') })?.catch(() => undefined);
        if (op === 'session.set') expect(local.state['linkswift.resume.' + jobId]).toMatchObject({ terminal: true });
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(local.state).toEqual({});
      expect((await new JobStore().load()).map((row) => row.snapshot)).toEqual(
        op === 'session.remove' ? [] : [snapshot('2', 'completed')]);
    } finally { vi.useRealTimers(); }
  });

  it('reclaims stale pages and rows and never replays an older failed write over a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const session = area({
        'linkswift.row.1.old': { discardAfter: 1 },
        'linkswift.row.1.batch.expired': { discardAfter: 1 },
        'linkswift.row.1.batch.expired.100': [],
        'linkswift.oauth': { persisted: true },
      });
      vi.stubGlobal('chrome', { storage: { local: area(), session } });
      const store = new JobStore();
      await store.save(job);
      const waiting = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      session.set.mockImplementationOnce(() => {
        started.resolve();
        return waiting.promise;
      }).mockRejectedValueOnce(quota);
      const old = store.save({ ...job, snapshot: snapshot('2') })?.catch(() => undefined);
      await started.promise;
      const terminal = store.save({ ...job, snapshot: snapshot('3', 'failed') });
      waiting.reject(quota);
      await Promise.all([old, terminal]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(Object.keys(session.state).sort()).toEqual(['linkswift.job.' + jobId, 'linkswift.oauth']);
      expect(await new JobStore().load()).toMatchObject([{ snapshot: snapshot('3', 'failed') }]);
    } finally { vi.useRealTimers(); }
  });

  it('coalesces 100 failed removals into a single bounded retry stream', async () => {
    vi.useFakeTimers();
    try {
      const session = area();
      vi.stubGlobal('chrome', { storage: { local: area(), session } });
      const store = new JobStore();
      session.remove.mockRejectedValue(quota);
      await Promise.allSettled(Array.from({ length: 100 }, () => store.remove(crypto.randomUUID())));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(session.remove).toHaveBeenCalledTimes(4);
      expect(session.remove.mock.lastCall![0]).toHaveLength(100);
    } finally { vi.useRealTimers(); }
  });

  it('rechecks expiration before reclamation and protects durable cleanup bindings', async () => {
    const key = 'linkswift.row.1.batch.' + jobId;
    const cleanup = 'linkswift.row.1.' + jobId;
    const expired = { [key]: { discardAfter: 1 }, [key + '.10']: ['pending'],
      [cleanup]: { discardAfter: 1, result: { file: { tempSaved: {} } } } };
    const session = area(expired);
    session.state[key] = { discardAfter: Date.now() + 60_000, offset: 10 };
    session.get.mockResolvedValueOnce(expired);
    session.set.mockRejectedValueOnce(quota);
    vi.stubGlobal('chrome', { storage: { local: area(), session } });
    await new JobStore().save(job);
    expect(session.remove).not.toHaveBeenCalled();
    expect(session.state[key + '.10']).toEqual(['pending']);
    expect(session.state[cleanup]).toBeDefined();
  });

  it('protects submitted metadata and live selections under terminal quota pressure', async () => {
    const live = 'linkswift.row.1.' + crypto.randomUUID();
    const submitted = 'linkswift.row.1.' + jobId;
    const row = { discardAfter: Date.now() + 60_000 };
    const session = area({ [live]: row, [submitted]: row });
    vi.stubGlobal('chrome', { storage: { local: area(), session } });
    const store = new JobStore();
    await store.save(job);
    session.set.mockRejectedValueOnce(quota);
    await store.save({ ...job, snapshot: snapshot('2', 'completed') });
    expect(session.state[live]).toEqual(row);
    expect(session.state[submitted]).toEqual(row);
    expect(await new JobStore().load()).toMatchObject([{ snapshot: snapshot('2', 'completed') }]);
  });

  it('bounds retry attempts under persistent quota pressure and flushes remaining dirty records on a new save', async () => {
    vi.useFakeTimers();
    try {
      const session = area();
      vi.stubGlobal('chrome', { storage: { local: area(), session } });
      const store = new JobStore();
      session.set.mockRejectedValue(quota);
      await expect(store.save({ ...job, snapshot: snapshot('3', 'canceled') })).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(session.set.mock.calls.length).toBeLessThanOrEqual(8);
      session.set.mockImplementation(async (values) => { Object.assign(session.state, structuredClone(values)); });
      await store.save({ ...job, snapshot: snapshot('2') });
      expect(await new JobStore().load()).toMatchObject([{ snapshot: snapshot('3', 'canceled') }]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['accountId', 'userId'])('scopes submissions by %s from the live page projection', async (key) => {
    const page = detectRoute('https://cloud.189.cn/web/main', 'live')!;
    const selected = { fileId: 'same', fileName: 'same.txt', size: 1, accessToken: 'private', [key]: 'first' };
    vi.stubGlobal('location', page.page);
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { querySelector: (selector: string) =>
      selector === '.c-file-list' ? { __vue__: { selectedList: [selected] } } : null });
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('chrome', { storage: { session: area(), local: area() } });
    const send = vi.fn(async (request: Request): Promise<Reply> => ({
      v: 1, id: request.id, ok: true, snapshot: { ...snapshot('1'), jobId: request.op === 'submit' ?
        request.spec.jobId : 'jobId' in request ? request.jobId : jobId },
    }));
    const queue = new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
    const project = (value: string | number) => {
      selected[key] = value;
      const listing = projectPage({ provider: page.provider, href: page.page.href, selection: true, classroom: false })!;
      return selections(listing.files)[0];
    };
    expect(project('bad\nvalue').meta).toEqual({});
    expect(project(Number.MAX_SAFE_INTEGER + 1).meta).toEqual({});
    expect(await queue.submit(page, 1, crypto.randomUUID(), project('first'), source)).toBe('submitted');
    expect(await queue.submit(page, 1, crypto.randomUUID(), project(42), source)).toBe('submitted');
    expect(await queue.submit(page, 1, crypto.randomUUID(), project('42'), source)).toBe('duplicate');
    expect(send.mock.calls.filter(([request]) => request.op === 'submit')).toHaveLength(2);
  });

  it('uses fresh IDs for changed destinations and terminal retries, also after losing session storage', async () => {
    const storage = { local: area(), session: area() };
    vi.stubGlobal('chrome', { storage });
    const phases: Snapshot['phase'][] = ['queued', 'completed', 'canceled', 'failed', 'completed'];
    const ids: string[] = [];
    const create = () => new JobQueue(async () => ({
      close: vi.fn(), send: async request => {
        const submit = request.op === 'submit';
        const id = submit ? request.spec.jobId : 'jobId' in request ? request.jobId : jobId;
        if (submit) ids.push(id);
        return { v: 1, id: request.id, ok: true, snapshot: {
          ...snapshot('1', submit ? phases.shift()! : 'queued'), jobId: id,
        } };
      },
    }), async () => source);
    const queue = create();
    const file = { id: 'f', name: 'same', size: null };
    expect(await queue.submit(route, 1, jobId, file, source, '/first')).toBe('submitted');
    for (const expected of ['submitted', 'rejected', 'submitted']) {
      expect(await queue.submit(route, 1, jobId, file, source, '/second')).toBe(expected);
    }
    storage.session = area();
    const cold = create();
    expect(await cold.submit(route, 1, jobId, file, source, '/first')).toBe('duplicate');
    expect(await cold.submit(route, 1, jobId, file, source, '/second')).toBe('submitted');
    expect(new Set(ids).size).toBe(5);
  });

  it('skips a more active recovery tab on the wrong account or drive', async () => {
    const bound = { ...job, fileMeta: { accountId: 'me', driveId: 'disk' }, snapshot: snapshot('1', 'paused') };
    const tabs = [1, 2, 3].map(id => ({ id, url: route.page.href, active: id === 1 }));
    vi.stubGlobal('chrome', {
      storage: { local: area(), session: area({ ['linkswift.job.' + jobId]: bound }) },
      tabs: { get: async () => tabs[0], query: async () => tabs },
      scripting: { executeScript: async ({ target }: { target: { tabId: number } }) => [{ result: {
        files: [{ id: 'file', name: 'file', meta: {
          accountId: target.tabId === 1 ? 'other' : 'me', driveId: target.tabId === 2 ? 'other' : 'disk',
        } }], storage: {}, share: {},
      } }] },
    });
    const refresh = vi.fn(async () => source);
    const queue = new JobQueue(async () => ({
      close: vi.fn(), send: async request => ({ v: 1, id: request.id, ok: true, snapshot: snapshot('2') }),
    }), refresh);
    expect(await queue.control(jobId, 'resume')).toBe(true);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(expect.anything(), 3, expect.anything(),
      expect.objectContaining({ tab: 3, projection: expect.objectContaining({ files: [expect.objectContaining({ meta: bound.fileMeta })] }) }));
  });

  it('reserves active destinations across overlapping clicks, drives, subfolders, overrides and restart', async () => {
    const storage = { local: area(), session: area() };
    vi.stubGlobal('chrome', { storage });
    const send = vi.fn(async (request: Request): Promise<Reply> => ({
      v: 1, id: request.id, ok: true, snapshot: { ...snapshot('1'), jobId: request.op === 'submit' ?
        request.spec.jobId : 'jobId' in request ? request.jobId : jobId },
    }));
    const create = () => new JobQueue(async () => ({ send, close: vi.fn() }), async () => null);
    const queue = create();
    const row = (driveId = 'A', relativePath = 'dir/sub', accountId = 'first') => ({
      id: crypto.randomUUID(), source, file: { id: 'same', name: 'same', relativePath, size: '1', meta: { driveId, accountId } },
    });
    const first = row();
    const [batch, repeated] = await Promise.all([
      queue.submitMany(route, 1, [first, row('A', 'dir\\sub'), row('B'), row('A', 'dir/other'), row('A', 'dir/sub', 'second')]),
      queue.submitMany(route, 1, [row()]),
    ]);
    expect(batch).toEqual(['submitted', 'duplicate', 'submitted', 'submitted', 'submitted']);
    expect(repeated).toEqual(['duplicate']);
    storage.session = area();
    expect(await create().submitMany(route, 1, [row()])).toEqual(['duplicate']);
    expect(await queue.submitMany(route, 1, [first], undefined, false, true)).toEqual(['submitted']);
    const submits = send.mock.calls.map(([request]) => request).filter((request) => request.op === 'submit');
    expect(new Set(submits.map((request) => request.spec.jobId)).size).toBe(5);
  });

  it.each([true, false])('bounds 100 identical UC scopes including partitioned get fallback (partial %s)', async partial => {
    const page = detectRoute('https://drive.uc.cn/list', 'live')!;
    const partitionKey = { topLevelSite: 'https://uc.cn', hasCrossSiteAncestor: false };
    let active = 0;
    let peak = 0;
    const get = vi.fn(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return null;
    });
    const getAll = vi.fn(async () => partial ? [{ name: '__pus', value: 'fixture', path: '/', domain: '.uc.cn' }] : []);
    const api = { get, getAll, getAllCookieStores: async () => [{ id: 'store', tabIds: [1] }],
      getPartitionKey: async () => ({ partitionKey }) } as unknown as typeof chrome.cookies;
    const discovery = cookieDiscovery(api, 1);
    const rows = await Promise.all(Array.from({ length: 100 }, (_, i) =>
      scopedCookies(api, page, new URL('https://drive.uc.cn/file?i=' + i), 1, false, undefined, discovery)));
    expect(rows.every(row => row.length === Number(partial))).toBe(true);
    expect(getAll).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(partial ? 10 : 12);
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(1);
  });

  it('discovers store and partition once while filtering 101 URLs for 100 files', async () => {
    const files = Array.from({ length: 100 }, (_, i) => ({ id: String(i), name: String(i), size: '1' }));
    const cookies = {
      getAllCookieStores: vi.fn(async () => [{ id: 'store', tabIds: [1] }]),
      getPartitionKey: vi.fn(async () => ({})),
      getAll: vi.fn(async () => [{ name: 'mock_session', domain: '127.0.0.1', path: '/files/7', value: 'scoped' }]),
    };
    vi.stubGlobal('chrome', { storage: { session: area() }, cookies });
    const results = await resolveProvider(route, 1, { files, share: {}, storage: {} }, files, async () =>
      Response.json({ items: files.map(({ id }) => ({ id, url: route.page.origin + '/files/' + id })) }));
    expect(results.filter((row) => row.source?.cookies.length).map((row) => row.file.id)).toEqual(['7']);
    expect(cookies.getAllCookieStores).toHaveBeenCalledOnce();
    expect(cookies.getPartitionKey).toHaveBeenCalledOnce();
    expect(cookies.getAll).toHaveBeenCalledTimes(101);
  });
});
