import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineConfig, Request, Snapshot } from '@linkswift/protocol';
import { adapters } from '../../src/adapters';
import { buildCliBatch, sendAria2 } from '../../src/exports';
import type { Projection } from '../../src/bridge/project';
import { WORKER_API_VERSION, type ReplyData } from '../../src/shared/messages';
import { Destinations } from '../../src/worker/destination';
import { createLogger } from '../../src/worker/logger';
import { migrateSettings, SettingsStore } from '../../src/worker/settings';

function area() {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(names: string | string[] | null) {
      const keys = names === null ? Object.keys(data) : [names].flat();
      return structuredClone(Object.fromEntries(keys.map(key => [key, data[key]])));
    },
    async set(values: Record<string, unknown>) { Object.assign(data, structuredClone(values)); },
    async remove(names: string | string[]) { for (const key of [names].flat()) delete data[key]; },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('validated settings and backups', () => {
  it('keeps the old defaults and merges partial imports without overwriting unrelated fields', async () => {
    const store = new SettingsStore(area(), area());
    expect(migrateSettings({ engine: { proxyUrl: 'http://me:pw@host', maxBytesPerSec: -1 } })).toMatchObject({
      engine: { downloadDir: '', maxBytesPerSec: 0, concurrencyPreset: 'balanced', proxyUrl: '' },
      providerRoutes: {}, conflictPolicy: 'rename', autoFailoverToEngine: false, subdirTemplate: 'none',
      notifications: { onComplete: false, onError: false }, locale: 'zh-CN',
    });
    await store.update({ providerRoutes: { baidu: 'motrix' }, notifications: { onComplete: true } },
      [{ key: 'motrix', value: 'rpc-private', origin: 'http://127.0.0.1:16800' },
        { key: 'debug', value: 'debug-private-value', origin: 'http://127.0.0.1:17300' }]);
    const update = { providerRoutes: { quark: 'browser' }, notifications: { onError: true }, locale: 'en',
      engine: { proxyUrl: 'socks5://localhost:1080', concurrencyPreset: 'aggressive', maxBytesPerSec: 4321 } };
    expect(await store.import(JSON.stringify(update))).toMatchObject({
      ...update, providerRoutes: { baidu: 'motrix', quark: 'browser' }, notifications: { onComplete: true, onError: true },
    });
    expect(JSON.stringify(await store.export())).not.toContain('private');
    const second = new SettingsStore(area(), area());
    await second.import(await store.export(true));
    expect(await second.get()).toEqual(await store.get());
    expect(await second.getSecret('debug')).toBe('debug-private-value');
    expect((await second.downloadSettings('baidu')).secret).toBe('rpc-private');
  });

  it.each([
    { engine: { maxBytesPerSec: 0.1 } }, { engine: { maxBytesPerSec: -1 } },
    { engine: { concurrencyPreset: 'fast' } }, { engine: { proxyUrl: 'socks5://user:pw@lan' } },
    { providerRoutes: { other: 'browser' } }, { providerRoutes: { uc: 'copy' } },
    { notifications: { onError: 'yes' } }, { subdirTemplate: '../' }, { conflictPolicy: 'allow' },
    { locale: 'other' }, { autoFailoverToEngine: 1 }, { rpc: { motrix: { endpoint: 'https://lan/' } } },
    { debug: { origin: 'http://192.168.0.2/' } }, { rpc: { aria2: { password: 'forbidden' } } },
    { locale: 'en', secrets: [{ key: 'aria2', value: 'unbound' }] },
    { recentDirs: ['../bad'] }, { version: 1 }, { version: 2, secrets: [{ key: 'debug', value: 'bad\nkey' }] },
  ])('rejects malformed imports atomically (%j)', async patch => {
    const local = area();
    const store = new SettingsStore(local, area());
    await expect(store.import(patch)).rejects.toThrow();
    expect(local.data).toEqual({});
  });

  it('limits remote profiles and detaches credentials when an endpoint changes origin', async () => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    vi.resetModules();
    const { SettingsStore, rpcEndpoint } = await import('../../src/worker/settings');
    const store = new SettingsStore(area(), area());
    await store.update({}, { key: 'aria2', value: 'private', origin: 'http://127.0.0.1:16800' });
    const endpoint = 'https://downloader.example:9443/jsonrpc';
    await store.import({ rpc: { aria2: { endpoint } } });
    expect(await store.getSecret('aria2')).toBeUndefined();
    expect((await store.get()).rpc.aria2.endpoint).toBe(endpoint);
    expect(rpcEndpoint('http://192.168.1.2:6800', 'motrix')).toBe('http://192.168.1.2:6800/');
    for (const invalid of ['https://a:b@lan/', 'https://lan/?', 'http://lan/#', 'ws://lan', 'http://lan:0/']) {
      expect(rpcEndpoint(invalid, 'aria2')).toBeNull();
    }
    for (const target of ['abdm', 'bitcomet', 'idm'] as const) expect(rpcEndpoint(endpoint, target)).toBeNull();
    await expect(store.import({ debug: { origin: endpoint } })).rejects.toThrow();
  });
});

describe('destinations, RPC and scripts', () => {
  it('freezes the selection date and checks the full portable path', () => {
    const file = { id: '1', name: 'one', size: null, relativePath: 'CON/ok?' };
    for (const [template, prefix] of [['date', '2026-12-01/'], ['provider', 'baidu/'],
      ['provider_date', 'baidu/2026-12-01/'], ['none', '']] as const) {
      const destinations = new Destinations(template, 'baidu', '2026-12-01');
      expect(destinations.allocate(file)?.relativePath).toBe(prefix + '_CON/ok_');
      expect(destinations.allocate({ ...file, relativePath: '../bad' })).toBeUndefined();
    }
    expect(() => new Destinations('date', 'baidu', '..')).toThrow();
  });

  const file = { name: "a'b.txt", url: 'https://a.test/file?x=1&y=2', relativePath: 'dir', headers: { referer: 'https://a.test/' } };
  it('serializes multiple input records, escapes both shells and refuses injected options', () => {
    const files = [file, { ...file, name: 'second' }];
    expect(buildCliBatch(files, 'aria2c')).toContain("  out=a'b.txt\n  dir=dir\n  header=referer: https://a.test/\nhttps://");
    expect(buildCliBatch(files, 'bash')).toContain("'a'\"'\"'b.txt'");
    expect(buildCliBatch(files, 'powershell', 'aria2c')).toContain("a''b.txt");
    for (const format of ['bash', 'powershell', 'aria2c'] as const) {
      expect(() => buildCliBatch([{ ...file, headers: { key: 'x\n  out=bad' } }], format)).toThrow();
    }
  });

  it.each(['bash', 'powershell', 'aria2c'] as const)('reserves case-insensitive %s paths across script chunks', format => {
    const destinations = new Destinations('provider', 'aliyun');
    const entry = { ...file, name: 'report.txt' };
    const chunk = Array.from({ length: 1000 }, (_, i) => ({ ...entry, name: i ? 'file' + i : 'report.txt' }));
    buildCliBatch(chunk, format, 'curl', destinations);
    const script = buildCliBatch([
      { ...entry, name: 'report (2).txt' }, { ...entry, name: 'REPORT.txt', relativePath: 'DIR' },
      { ...entry, relativePath: 'other' },
    ], format, 'curl', destinations);
    expect(script).toContain('REPORT (3).txt');
    expect(script).toContain('report (2).txt');
    expect(script).toContain('report.txt');
    expect(script).toContain('aliyun/other');
    expect(buildCliBatch([entry, entry], format)).toContain('report (2).txt');
    expect(entry.name).toBe('report.txt');
  });

  it.each(['rename', 'skip', 'overwrite'] as const)('encodes %s and mirrors in aria2.addUri', async conflictPolicy => {
    const mirrors = ['https://a.test/other'];
    const response = await sendAria2({ endpoint: 'https://lan/rpc' }, { ...file, conflictPolicy, mirrors }, async (_, init) => {
      const body = JSON.parse(String(init.body));
      expect(body.params).toMatchObject([[file.url, ...mirrors], {
        'allow-overwrite': String(conflictPolicy === 'overwrite'), 'auto-file-renaming': String(conflictPolicy === 'rename'),
      }]);
      return Response.json({ jsonrpc: '2.0', id: body.id, result: '0123456789abcdef' });
    });
    expect(response.ok).toBe(true);
  });

  it('keeps only the latest 200 sanitized diagnostic entries, isolated from readers', () => {
    const log = createLogger(() => undefined);
    for (let count = 0; count < 201; count++) {
      const metadata = { count, url: 'https://host/?token=private', headers: { authorization: 'private' } };
      log('worker_error', metadata);
    }
    const entries = log.entries();
    expect(entries).toHaveLength(200);
    expect(entries[0].count).toBe(1);
    expect(entries.at(-1)?.count).toBe(200);
    entries[0].secret = 'private';
    expect(JSON.stringify(log.entries())).not.toContain('private');
  });
});

const id = 'abcdefghijklmnopabcdefghijklmnop';
const popup = { id, url: 'chrome-extension://' + id + '/popup.html' };
const endpoint = 'https://nas.example:9443/jsonrpc';
const signedUrl = 'https://vod.xunlei.com/video?access_token=private-source';

async function worker(legacy = false) {
  vi.resetModules();
  vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
  const local = area();
  const session = area();
  const tab = { id: 1, url: 'https://pan.xunlei.com/' };
  const page = { id, tab, frameId: 0, url: tab.url, documentId: 'original' };
  const file = { id: 'one', name: 'one.txt', size: '2', meta: { downloadUrl: signedUrl },
    expectedHash: { algorithm: 'md5', value: 'a'.repeat(32) } };
  const listing: Projection = { files: [file], share: {}, storage: {} };
  const executeScript = vi.fn(async () => [{ result: listing }]);
  const contains = vi.fn(async (permission: chrome.permissions.Permissions) =>
    permission.permissions?.[0] === 'notifications' || permission.origins?.[0] === 'https://nas.example:9443/*');
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    return Response.json({ id: body.id, jsonrpc: '2.0',
      result: body.method === 'aria2.getVersion' ? { version: '1.37' } : '0123456789abcdef' });
  });
  const notify = vi.fn(async () => 'notification');
  const download = vi.fn(async () => 1);
  const requests: Request[] = [];
  let receive!: (message: unknown) => void;
  let phase: Snapshot['phase'] = 'queued';
  let jobId = '';
  let seq = 0;
  let config: EngineConfig = { maxBytesPerSec: '0', concurrencyPreset: 'balanced', proxyUrl: '' };
  const snapshot = (): Snapshot => ({
    jobId, seq: String(++seq), phase, mode: 'range', totalBytes: '2', committedBytes: '0', bytesPerSecond: 0,
    etaSeconds: null, error: null, sha256: null, chunkCounts: { pending: 1, inFlight: 0, committed: 0 },
  });
  const port = {
    onMessage: { addListener(fn: typeof receive) { receive = fn; } },
    onDisconnect: { addListener: vi.fn() }, disconnect: vi.fn(),
    postMessage(request: Request) {
      requests.push(request);
      const reply = (body: object) => queueMicrotask(() => receive({ v: 1, id: request.id, ok: true, ...body }));
      switch (request.op) {
        case 'get_info': return legacy ? reply({ ok: false, error: 'INVALID' }) : reply({ info: {
          engineVersion: '0.1.1', protocolVersion: 1, platform: 'darwin', arch: 'arm64', capabilities: ['private?token=secret'], config,
        } });
        case 'set_config': config = { ...config, ...request.config }; return reply({ config });
        case 'get_config': return reply({ config });
        case 'reveal_in_folder': return reply({ revealed: true, path: '/private/path' });
        case 'set_priority': return reply({ snapshot: { ...snapshot(), priority: request.priority } });
        case 'pause_all': phase = 'paused'; return reply({ affected: 1 });
        case 'clear_history': return reply({ cleared: phase === 'failed' ? 0 : 1 });
        case 'submit': jobId = request.spec.jobId; break;
        case 'resume': phase = 'downloading'; break;
      }
      reply({ snapshot: snapshot() });
    },
  };
  let listener!: (message: unknown, sender: object, reply: (data: ReplyData) => void) => void;
  const onConnect = { addListener: vi.fn() };
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('chrome', {
    runtime: { id, getManifest: () => ({ version: '0.1.2' }), connectNative: () => port, onConnect,
      onMessage: { addListener(fn: typeof listener) { listener = fn; } } },
    storage: { local, session }, tabs: { onRemoved: { addListener: vi.fn() }, get: async () => tab },
    scripting: { executeScript }, permissions: { contains }, downloads: { download }, notifications: { create: notify },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => undefined },
  });
  const restart = async () => { vi.resetModules(); await import('../../src/worker/index'); };
  await restart();
  const send = (message: unknown, sender: object = popup) => new Promise<ReplyData>(done => listener(message, sender, done));
  const resolve = async () => {
    const reply = await send({ type: 'resolve', files: [] }, page);
    if (!reply.ok || !reply.rows || !reply.downloadPlan) throw new Error(JSON.stringify(reply));
    return { rowIds: reply.rows.map(row => row.id), planVersion: reply.downloadPlan.version };
  };
  const progress = (state: Snapshot['phase']) => {
    phase = state;
    receive({ v: 1, event: 'progress', snapshot: snapshot() });
  };
  return { local, contains, page, send, resolve, requests, fetcher, download, notify, progress, executeScript, restart, session, listing, onConnect };
}

describe('MV3 worker integration', () => {
  it('versions settings, the polling response and the initial queue port snapshot', async () => {
    const { send, onConnect } = await worker();
    const workerApiVersion = WORKER_API_VERSION;
    expect(await send({ type: 'settings' })).toMatchObject({ ok: true, workerApiVersion, settings: { version: 2 } });
    expect(await send({ type: 'queue' })).toEqual({ ok: true, workerApiVersion, jobs: [] });
    const postMessage = vi.fn();
    const onDisconnect = { addListener: vi.fn() };
    onConnect.addListener.mock.lastCall![0]({ name: 'linkswift.queue', sender: popup, postMessage, onDisconnect, onMessage: { addListener: vi.fn() } });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ workerApiVersion, deliveryId: 1, reset: true, jobs: [], removed: [] }));
    onDisconnect.addListener.mock.lastCall![0]();
  });

  it('bounds each port independently, ignores old acknowledgements and sends the latest change or removal', async () => {
    const { onConnect, send, page, resolve, progress } = await worker();
    vi.useFakeTimers();
    function open() {
      const postMessage = vi.fn();
      const disconnect = vi.fn();
      const onMessage = { addListener: vi.fn() };
      const onDisconnect = { addListener: vi.fn() };
      onConnect.addListener.mock.lastCall![0]({ name: 'linkswift.queue', sender: popup, postMessage, disconnect, onMessage, onDisconnect });
      return { postMessage, disconnect, ack: (ack: number) => onMessage.addListener.mock.lastCall![0]({ ack }) };
    }
    const slow = open();
    const fast = open();
    await vi.advanceTimersByTimeAsync(0);
    fast.ack(1);
    const request = await resolve();
    const jobId = request.rowIds[0];
    await send({ type: 'download', ...request }, page);
    await vi.advanceTimersByTimeAsync(200);
    for (const phase of ['downloading', 'verifying', 'completed'] as const) {
      fast.ack(fast.postMessage.mock.calls.length);
      progress(phase);
      await vi.advanceTimersByTimeAsync(200);
      expect(fast.postMessage.mock.lastCall![0]).toMatchObject({ jobs: [{ id: jobId, snapshot: { phase } }] });
    }
    expect(fast.postMessage).toHaveBeenCalledTimes(5);
    slow.ack(42);
    expect(slow.postMessage).toHaveBeenCalledOnce();
    slow.ack(1);
    expect(slow.postMessage).toHaveBeenCalledTimes(2);
    expect(slow.postMessage.mock.lastCall![0]).toMatchObject({ deliveryId: 2, jobs: [{ id: jobId, snapshot: { phase: 'completed' } }] });
    await send({ type: 'queue.clearHistory' });
    await vi.advanceTimersByTimeAsync(200);
    slow.ack(1);
    expect(slow.postMessage).toHaveBeenCalledTimes(2);
    slow.ack(2);
    expect(slow.postMessage.mock.lastCall![0]).toMatchObject({ deliveryId: 3, jobs: [], removed: [jobId] });
    slow.ack(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fast.disconnect).toHaveBeenCalledOnce();
    expect(slow.disconnect).not.toHaveBeenCalled();
  });

  it.each(['reset', 'delta'])('disconnects and unsubscribes when posting a %s throws', async failure => {
    const { onConnect, send, page, resolve, progress } = await worker();
    vi.useFakeTimers();
    const disconnect = vi.fn(() => { throw new Error('already closed'); });
    const postMessage = vi.fn<() => void>(() => { throw new Error('lost receiver'); });
    if (failure === 'delta') postMessage.mockImplementationOnce(() => undefined);
    const onMessage = { addListener: vi.fn() };
    onConnect.addListener.mock.lastCall![0]({ name: 'linkswift.queue', sender: popup, onMessage,
      postMessage, disconnect, onDisconnect: { addListener: vi.fn() } });
    await vi.advanceTimersByTimeAsync(0);
    onMessage.addListener.mock.lastCall![0]({ ack: 1 });
    await send({ type: 'download', ...await resolve() }, page);
    await vi.advanceTimersByTimeAsync(200);
    expect(disconnect).toHaveBeenCalledOnce();
    progress('completed');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(postMessage).toHaveBeenCalledTimes(failure === 'delta' ? 2 : 1);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('rejects incompatible UI writes before dispatch and still serves reads', async () => {
    const { send, requests } = await worker();
    const clientApiVersion = WORKER_API_VERSION + 1;
    const jobId = '11111111-1111-4111-8111-111111111111';
    const before = await send({ type: 'settings', clientApiVersion });
    expect(before).toMatchObject({ ok: true, workerApiVersion: WORKER_API_VERSION });
    for (const message of [
      { type: 'queue.clearHistory' }, { type: 'queue.pauseAll' }, { type: 'queue.resumeAll' },
      { type: 'control', action: 'cancel', jobId }, { type: 'job.setPriority', jobId, priority: 'high' },
      { type: 'settings.update', patch: { locale: 'en' } }, { type: 'settings.import', data: { locale: 'en' } },
      { type: 'pick_directory', persistTarget: 'engine' }, { type: 'engine.setSpeedLimit', maxBytesPerSec: 900 },
    ]) {
      expect(await send({ ...message, clientApiVersion })).toEqual({
        ok: false, reason: 'api_version_mismatch', retryable: false,
        error: expect.stringContaining('版本不匹配'), workerApiVersion: WORKER_API_VERSION,
      });
    }
    expect(await send({ type: 'settings' })).toEqual(before);
    expect(requests).toHaveLength(0);
    expect(await send({ type: 'queue', clientApiVersion })).toMatchObject({ ok: true, jobs: [] });
    expect(await send({ type: 'settings.update', clientApiVersion: WORKER_API_VERSION, patch: { locale: 'en' } }))
      .toMatchObject({ ok: true, settings: { locale: 'en' } });
  });

  it('handshakes, syncs settings and handles quick updates and backups only from the UI', async () => {
    const { send, page, requests } = await worker();
    expect(await send({ type: 'engine.info' })).toMatchObject({
      engine: { connected: true, versionMismatch: true, engineInfo: { engineVersion: '0.1.1' } },
    });
    expect(await send({ type: 'settings.import', data: { engine: { proxyUrl: 'system', concurrencyPreset: 'aggressive' },
      rpc: { motrix: { endpoint } }, secrets: [{ key: 'motrix', value: 'private-key' }] } })).toMatchObject({ ok: true });
    expect(await send({ type: 'engine.setSpeedLimit', maxBytesPerSec: 900 })).toMatchObject({ ok: true });
    const config = { maxBytesPerSec: '900', proxyUrl: 'system', concurrencyPreset: 'aggressive' };
    expect(requests.at(-1)).toMatchObject({ op: 'set_config', config });
    expect(await send({ type: 'engine.getConfig' })).toEqual({ ok: true, config });
    expect(await send({ type: 'engine.setSpeedLimit', maxBytesPerSec: -1 })).toMatchObject({ ok: false });
    expect(JSON.stringify(await send({ type: 'settings.export' }))).not.toContain('private-key');
    expect(JSON.stringify(await send({ type: 'settings.export', includeSecrets: true }))).toContain('private-key');
    for (const type of ['settings.export', 'settings.import', 'engine.info', 'queue.pauseAll', 'diagnostics.export']) {
      expect(await send({ type, includeSecrets: true }, page)).toMatchObject({ ok: false });
    }
  });

  it('supports a legacy host without leaking unsupported fields into its strict v1 decoder', async () => {
    const { send, resolve, page, requests } = await worker(true);
    expect(await send({ type: 'engine.status' })).toMatchObject({ engine: { connected: true } });
    await send({ type: 'download', ...await resolve() }, page);
    const submit = requests.find(request => request.op === 'submit');
    expect(submit).toBeDefined();
    expect(submit?.spec).not.toHaveProperty('expectedHash');
    expect(submit?.source).not.toHaveProperty('mirrors');
    expect(requests.some(request => request.op === 'set_config')).toBe(false);
  });

  it('rejects unbound and mismatched RPC secrets before any write or connection test', async () => {
    const { send, local, session, fetcher } = await worker();
    const patch = { rpc: { motrix: { endpoint } }, persistRpcSecrets: false };
    const secret = { key: 'motrix', value: 'stale-secret' };
    const previousOrigin = 'http://127.0.0.1:16800';
    for (const update of [secret, { ...secret, origin: previousOrigin },
      { ...secret, origin: new URL(endpoint).origin, previousOrigin: 'https://old.example' }]) {
      expect(await send({ type: 'settings.update', patch, secret: update }))
        .toMatchObject({ ok: false, error: '连接地址已更改，请核对地址后重新输入密钥。' });
    }
    expect(await send({ type: 'rpc.test', target: 'motrix', draft: { endpoint, secret: secret.value, origin: previousOrigin } }))
      .toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(local.data['linkswift.settings']).toBeUndefined();
    expect(JSON.stringify([local.data, session.data])).not.toContain('stale-secret');
  });

  it.each([true, false])('serializes competing origin changes and rejects stale drafts atomically (persist %s)', async persistRpcSecrets => {
    const { send, local, session } = await worker();
    const previousOrigin = 'http://127.0.0.1:16800';
    const origin = new URL(endpoint).origin;
    const update = { type: 'settings.update', patch: { rpc: { aria2: { endpoint } }, persistRpcSecrets },
      secrets: [{ key: 'aria2', value: 'intended', origin, previousOrigin }] };
    const stale = { type: 'settings.update', patch: { locale: 'en' }, secrets: [
      { key: 'motrix', value: 'excluded', origin: previousOrigin },
      { key: 'aria2', value: 'stale', origin: previousOrigin },
    ] };
    const [first, second] = await Promise.all([send(update), send(stale)]);
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: false });
    expect(await send({ ...update, secrets: [{ ...update.secrets[0], value: 'stale' }] })).toMatchObject({ ok: false });
    expect((persistRpcSecrets ? local : session).data['linkswift.secret.aria2']).toBe('intended');
    expect(JSON.stringify([local.data, session.data])).not.toMatch(/stale|excluded/);
    expect(await send({ type: 'settings' })).toMatchObject({ settings: { locale: 'zh-CN' } });
    expect(await send({ type: 'settings.update', patch: { rpc: { aria2: { endpoint: origin + '/other' } } },
      secret: { key: 'aria2', value: 'same-origin', origin } })).toMatchObject({ ok: true });
    expect((persistRpcSecrets ? local : session).data['linkswift.secret.aria2']).toBe('same-origin');
  });

  it('checks exact permission for every test and send and uses only the routed target credential', async () => {
    const { send, resolve, page, fetcher, contains } = await worker();
    expect(await send({ type: 'settings.update', patch: {
      externalDownloader: 'abdm', providerRoutes: { xunlei: 'motrix' }, rpc: { motrix: { endpoint } },
      conflictPolicy: 'overwrite', subdirTemplate: 'provider',
    }, secrets: [
      { key: 'motrix', value: 'right', origin: new URL(endpoint).origin, previousOrigin: 'http://127.0.0.1:16800' },
      { key: 'abdm', value: 'wrong', origin: 'http://127.0.0.1:15151' },
    ] })).toMatchObject({ ok: true });
    const test = { type: 'rpc.test', target: 'motrix' };
    expect(await send(test)).toMatchObject({ ok: true });
    const message = { type: 'download', ...await resolve() };
    expect(await send(message, page)).toMatchObject({ download: { plan: { target: 'motrix' }, failed: [] } });
    const [url, init] = fetcher.mock.lastCall!;
    expect(url).toBe(endpoint);
    const [token, urls, options] = JSON.parse(String(init.body)).params;
    expect(token).toBe('token:right');
    expect(urls).toHaveLength(9);
    expect(urls[0]).toBe(signedUrl);
    expect(options).toMatchObject({ dir: 'xunlei', 'allow-overwrite': 'true', 'auto-file-renaming': 'false' });
    contains.mockResolvedValue(false);
    expect(await send(test)).toMatchObject({ ok: false });
    expect(await send(message, page)).toMatchObject({ download: { failed: [{ id: message.rowIds[0] }] } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(contains.mock.calls).toEqual(Array(4).fill([{ origins: ['https://nas.example:9443/*'] }]));
  });

  it('fails over only failed external rows, forwards integrity and mirror metadata, and exports redacted diagnostics', async () => {
    const { send, resolve, page, fetcher, requests, session, listing } = await worker();
    listing.files.push({ id: 'two', name: 'two.txt', meta: { downloadUrl: 'https://vod.xunlei.com/other' } });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await send({ type: 'settings.update', patch: { externalDownloader: 'aria2', autoFailoverToEngine: true,
      engine: { downloadDir: '/private/path', proxyUrl: 'http://private.host' }, rpc: { aria2: { endpoint } },
      subdirTemplate: 'provider_date', conflictPolicy: 'skip' },
      secret: { key: 'aria2', value: 'private-key', origin: new URL(endpoint).origin, previousOrigin: 'http://127.0.0.1:16800' } });
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await send({ type: 'download', ...await resolve() }, page)).toMatchObject({ download: { failed: [] } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const submitted = requests.filter(request => request.op === 'submit');
    expect(submitted).toHaveLength(1);
    const [submit] = submitted;
    expect(submit.spec.fileId).toBe('one');
    expect(submit.spec).toMatchObject({ conflictPolicy: 'skip', relativePath: expect.stringMatching(/^xunlei\/\d{4}-\d\d-\d\d$/),
      expectedHash: { algorithm: 'md5', value: 'a'.repeat(32) } });
    expect(submit.source.mirrors).toHaveLength(8);
    expect(JSON.stringify(session.data)).not.toContain('private-source');
    session.data['linkswift.oauth.token.baidu.https://pan.baidu.com.0'] = { token: 'private-oauth', digest: 'private-digest' };
    const report = await send({ type: 'diagnostics.export' });
    if (!report.ok || !report.json) throw new Error('Missing diagnostics');
    expect(JSON.parse(report.json)).toMatchObject({
      extensionVersion: '0.1.2', profile: 'live', versionMismatch: true, queue: { queued: 1 },
      logs: expect.arrayContaining([expect.objectContaining({ event: 'failover', provider: 'xunlei' })]),
    });
    expect(report.json).not.toMatch(/private|secret|token|cookie|authorization|nas\.example/i);
  });

  it.each(['timeout', 'drop', 'invalid', 'conflicting', 'opaque', 'refused', 'dns', 'rejection', 'http'] as const)(
    'gates engine failover on the external RPC outcome (%s)', async scenario => {
      const { send, resolve, page, fetcher, requests } = await worker();
      await send({ type: 'settings.update', patch: { externalDownloader: 'aria2', autoFailoverToEngine: true,
        rpc: { aria2: { endpoint } } } });
      const request = await resolve();
      fetcher.mockImplementationOnce(async (_, init) => {
        const { id } = JSON.parse(String(init.body));
        switch (scenario) {
          case 'timeout': throw new DOMException('late', 'TimeoutError');
          case 'drop': return new Response(new ReadableStream({ start(controller) { controller.error(new Error('reset')); } }));
          case 'invalid': return new Response('{');
          case 'conflicting': return Response.json({ id, jsonrpc: '2.0', error: { code: 1 }, result: '0123456789abcdef' });
          case 'opaque': throw new TypeError('Failed to fetch');
          case 'refused': throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
          case 'dns': throw new Error('net::ERR_NAME_NOT_RESOLVED');
          case 'rejection': return Response.json({ id, jsonrpc: '2.0', error: { code: -32602 } });
          case 'http': return new Response(null, { status: 400 });
        }
      });
      const reply = await send({ type: 'download', ...request }, page);
      expect(fetcher).toHaveBeenCalledOnce();
      const submissions = requests.filter(request => request.op === 'submit');
      if (['timeout', 'drop', 'invalid', 'conflicting', 'opaque'].includes(scenario)) {
        expect(reply).toMatchObject({ download: { failed: [{
          id: request.rowIds[0], error: expect.stringContaining('检查下载器队列'), ambiguous: true,
        }] } });
        expect(reply).not.toHaveProperty('download.links.copy');
        expect(submissions).toHaveLength(0);
      } else {
        expect(reply).toMatchObject({ download: { failed: [] } });
        expect(submissions).toHaveLength(1);
      }
    });

  it('binds sensitive batch scripts to the document and honors browser overrides', async () => {
    const { send, resolve, page, download } = await worker();
    await send({ type: 'settings.update', patch: {
      downloadMode: 'engine', providerRoutes: { xunlei: 'browser' }, conflictPolicy: 'overwrite', subdirTemplate: 'provider',
    } });
    const request = await resolve();
    const batch = { type: 'cli.batchExport', format: 'aria2c', rowIds: request.rowIds };
    expect(await send(batch, page)).toEqual({ ok: true, sensitive: true });
    expect(await send({ ...batch, confirmed: true }, { ...page, documentId: 'new' })).toMatchObject({ ok: false });
    expect(await send({ ...batch, confirmed: true }, page)).toMatchObject({ copy: expect.stringContaining(signedUrl) });
    expect(await send({ type: 'download', ...request }, page)).toMatchObject({ download: { plan: { target: 'browser' } } });
    expect(download).toHaveBeenCalledWith({ url: signedUrl, filename: 'xunlei/one.txt', conflictAction: 'overwrite' });
  });

  it.each(['completed', 'failed'] as const)('notifies once per %s transition and clears only disposable history', async phase => {
    const { send, resolve, page, notify, progress, contains, local, session, restart } = await worker();
    await send({ type: 'settings.update', patch: { notifications: { onComplete: true, onError: true } } });
    const request = await resolve();
    const jobId = request.rowIds[0];
    await send({ type: 'download', ...request }, page);
    expect(await send({ type: 'job.setPriority', jobId, priority: 'invalid' })).toMatchObject({ ok: false });
    expect(await send({ type: 'job.setPriority', jobId, priority: 'high' })).toEqual({ ok: true });
    expect(await send({ type: 'queue' })).toMatchObject({ jobs: [{ snapshot: { priority: 'high' } }] });
    expect(await send({ type: 'queue.pauseAll' })).toEqual({ ok: true, affected: 1 });
    expect(await send({ type: 'queue' })).toMatchObject({ jobs: [{ snapshot: { phase: 'paused' } }] });
    progress(phase);
    progress(phase);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(contains).toHaveBeenCalledWith({ permissions: ['notifications'] });
    expect(await send({ type: 'job.reveal', jobId })).toEqual({ ok: true });
    const failed = phase === 'failed';
    expect(await send({ type: 'queue.clearHistory' })).toEqual({ ok: true, cleared: failed ? 0 : 1 });
    const jobs = failed ? [{ id: jobId, snapshot: { phase } }] : [];
    expect(await send({ type: 'queue' })).toMatchObject({ jobs });
    if (failed) {
      expect(local.data['linkswift.resume.' + jobId]).toMatchObject({ snapshot: { phase } });
      await session.remove('linkswift.job.' + jobId);
      await restart();
      expect(await send({ type: 'queue' })).toMatchObject({ jobs });
    } else expect(local.data['linkswift.resume.' + jobId]).toBeUndefined();
  });

  it('clears canceled jobs from both storage areas', async () => {
    const { send, resolve, page, progress, local, session } = await worker();
    const request = await resolve();
    await send({ type: 'download', ...request }, page);
    progress('canceled');
    const id = request.rowIds[0];
    await vi.waitFor(() => expect(session.data['linkswift.job.' + id]).toMatchObject({ snapshot: { phase: 'canceled' } }));
    expect(await send({ type: 'queue.clearHistory' })).toEqual({ ok: true, cleared: 1 });
    expect(await send({ type: 'queue' })).toMatchObject({ jobs: [] });
    expect(local.data['linkswift.resume.' + id]).toBeUndefined();
    expect(session.data['linkswift.job.' + id]).toBeUndefined();
  });

  it('keeps the original selection date across midnight', async () => {
    const { send, resolve, page, download } = await worker();
    await send({ type: 'settings.update', patch: { downloadMode: 'browser', subdirTemplate: 'date' } });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 16, 23, 59, 59));
    const selection = await resolve();
    vi.setSystemTime(new Date(2026, 11, 17, 0, 0, 1));
    await send({ type: 'download', ...selection }, page);
    expect(download).toHaveBeenCalledWith(expect.objectContaining({ filename: '2026-12-16/one.txt' }));
  });

  it('suppresses notifications without permission', async () => {
    const { send, resolve, page, notify, progress, contains } = await worker();
    await send({ type: 'settings.update', patch: { notifications: { onError: true } } });
    await send({ type: 'download', ...await resolve() }, page);
    contains.mockResolvedValue(false);
    progress('failed');
    await vi.waitFor(() => expect(contains).toHaveBeenCalled());
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['https://pan.xunlei.com/s/id', 'https://yun.139.com/link/id'])('explains unsupported shares on %s', async url => {
    const { send, page, executeScript } = await worker();
    const sender = { ...page, url, tab: { id: 1, url } };
    expect(await send({ type: 'resolve', files: [] }, sender)).toMatchObject({ ok: false, error: expect.stringContaining('转存') });
    await send({ type: 'settings.update', patch: { locale: 'en' } });
    expect(await send({ type: 'resolve', files: [] }, sender)).toMatchObject({ ok: false, error: expect.stringContaining('Save') });
    expect(executeScript).not.toHaveBeenCalled();
  });
});

describe('incremental folder listings', () => {
  it('retries Aliyun at the same marker without consuming pages or losing queued children', async () => {
    vi.useFakeTimers();
    const root = { id: 'root', name: 'dir', size: null, folder: true, meta: { driveId: 'disk' } };
    const request = vi.fn<(url: URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ next_marker: 'second', items: [
        { file_id: 'one', name: 'one' }, { file_id: 'sub', name: 'child', type: 'folder' },
      ] }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '4' } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ items: [{ file_id: 'one', name: 'repeat' }, { file_id: 'two', name: 'two' }] }))
      .mockResolvedValueOnce(Response.json({ items: [{ file_id: 'three', name: 'three' }] }));
    const page = adapters.aliyun.expandPage!([root], {
      page: new URL('https://alipan.com/drive'), request, storage: { token: '{"access_token":"token"}' },
    });
    await vi.advanceTimersByTimeAsync(3999);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    const result = await page;
    expect(result.items).toMatchObject([{ id: 'one' }, { id: 'two' }, { id: 'three', relativePath: 'dir/child' }]);
    expect(result.cursor).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(5);
    const pages = request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(pages.map(body => body.marker)).toEqual([undefined, 'second', 'second', 'second', undefined]);
    expect(pages.at(-1).parent_file_id).toBe('sub');
  });

  it('checkpoints exhausted Baidu retries and resumes the original offset with HTTP-date and network backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const root = { id: 'd', name: 'dir', folder: true, size: null, meta: { path: '/dir' } };
    const list = Array.from({ length: 1000 }, (_, fs_id) => ({ fs_id, filename: String(fs_id) }));
    const request = vi.fn<(url: URL) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ errno: 0, list }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(null, { status: 502, headers: { 'Retry-After': 'Thu, 01 Jan 2026 00:00:05 GMT' } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ errno: 0, list: [{ fs_id: 1, filename: 'dup' }, { fs_id: 1000, filename: 'last' }] }));
    const ctx = { page: new URL('https://pan.baidu.com/disk/main'), storage: { baidu_access_token: 'token' }, request };
    const initial = adapters.baidu.expandPage!([root], ctx);
    await vi.advanceTimersByTimeAsync(999);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    const first = await initial;
    expect(first.items).toHaveLength(1000);
    expect(first.cursor).toMatchObject({ pages: 1, entries: 1000, found: true, pending: [{ start: 1000 }] });
    const next = adapters.baidu.expandPage!([], ctx, first.cursor);
    await vi.advanceTimersByTimeAsync(3999);
    expect(request).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(await next).toMatchObject({ items: [{ name: 'last' }] });
    expect(request.mock.calls.map(([url]) => url.searchParams.get('start'))).toEqual(['0', '1000', '1000', '1000', '1000']);
  });

  it('never retries a permanent folder denial and continues to the next selection', async () => {
    const root = { id: 'd', name: 'dir', folder: true, size: null, meta: { path: '/dir' } };
    const request = vi.fn(async () => new Response(null, { status: 403, headers: { 'Retry-After': '30' } }));
    const ctx = { page: new URL('https://pan.baidu.com/disk/main'), storage: { baidu_access_token: 'token' }, request };
    const other = { id: 'ok', name: 'other', size: null };
    expect(await adapters.baidu.expandPage!([root, other], ctx)).toMatchObject({ items: [{ error: 'AUTH_REQUIRED' }, other] });
    expect(request).toHaveBeenCalledOnce();
  });

  it('resumes Baidu breadth-first traversal and retains MD5 while discarding malformed hashes', async () => {
    const root = { id: 'd', name: 'folder', folder: true, size: null, meta: { path: '/root' } };
    const request = vi.fn(async (url: URL) => {
      const path = url.searchParams.get('dir')!;
      const list: object[] = [{ fs_id: path, filename: path.slice(1), md5: 'A'.repeat(32) }];
      if (path === '/root') {
        list.push(...Array.from({ length: 5 }, (_, i) => ({ path: '/root/' + i, isdir: 1 })));
      } else list.push({ fs_id: 'bad', filename: 'bad', md5: 'invalid' });
      return Response.json({ errno: 0, list });
    });
    const ctx = { page: new URL('https://pan.baidu.com/disk/main'), storage: { baidu_access_token: 'private-token' }, request };
    const first = await adapters.baidu.expandPage!([root], ctx);
    expect(first.cursor?.pages).toBe(4);
    expect(JSON.stringify(first.cursor)).not.toContain('private');
    expect(first.items[0]).toMatchObject({ expectedHash: { algorithm: 'md5', value: 'a'.repeat(32) } });
    expect(first.items[2]).not.toHaveProperty('expectedHash');
    const rest = await adapters.baidu.expandPage!([], ctx, structuredClone(first.cursor));
    expect(rest.cursor).toBeUndefined();
    expect(rest.items).toMatchObject([{ relativePath: 'folder/3' }, { relativePath: 'folder/4' }]);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('enumerates a small Aliyun selection eagerly before resolving the first three of five', async () => {
    const { send, page, listing, fetcher } = await worker();
    page.url = page.tab.url = 'https://alipan.com/drive';
    listing.storage.token = JSON.stringify({ access_token: 'private', default_drive_id: 'drive' });
    listing.files = ['one', 'two', 'three', 'root'].map(id => ({ id, name: id, folder: id === 'root' }));
    fetcher.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init.body));
      if (!url.endsWith('/list')) return Response.json({ url: 'https://cdn.alipan.com/' + body.file_id });
      if (body.marker) return Response.json({ items: [{ file_id: 'nested', name: 'more', type: 'folder' }] });
      if (body.parent_file_id === 'nested') return Response.json({ items: [{ file_id: 'five', name: 'five' }] });
      return Response.json({ next_marker: 'next', items: [{ file_id: 'four', name: 'four' }] });
    });
    expect(await send({ type: 'resolve', files: [] }, page)).toMatchObject({
      progress: { offset: 3, total: 5 }, rows: [{ name: 'one' }, { name: 'two' }, { name: 'three' }],
    });
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('keeps the reserved row through a long mid-listing Retry-After and a worker restart', async () => {
    const { send, page, listing, restart, fetcher } = await worker();
    page.url = page.tab.url = 'https://alipan.com/drive';
    listing.files = [{ id: 'root', name: 'folder', folder: true, size: null }];
    listing.storage.token = JSON.stringify({ access_token: 'token', default_drive_id: 'disk' });
    const markers: string[] = [];
    fetcher.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init.body));
      if (!url.endsWith('/list')) return Response.json({ url: 'https://cdn.alipan.com/' + body.file_id });
      markers.push(body.marker ?? '');
      if (markers.length === 5) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      const n = Number(body.marker ?? 0) + 1;
      return Response.json({ items: [{ file_id: String(n), name: 'file' + n }], next_marker: n < 5 ? String(n) : '' });
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = await send({ type: 'resolve', files: [] }, page);
    if (!first.ok || !first.progress) throw new Error('Missing progress');
    const next = { type: 'resolve.next', id: first.progress.id, offset: 3 };
    vi.setSystemTime(Date.now() + 1000);
    expect(await send(next, page)).toMatchObject({ rows: [], progress: { offset: 3, delay: 60_000 } });
    await restart();
    vi.setSystemTime(Date.now() + 5000);
    expect(await send(next, page)).toMatchObject({ rows: [], progress: { offset: 3, delay: 55_000 } });
    expect(markers).toEqual(['', '1', '2', '3', '4']);
    vi.setSystemTime(Date.now() + 55_000);
    const last = await send(next, page);
    expect(last).toMatchObject({ rows: [{ name: 'file4' }, { name: 'file5' }] });
    expect(await send(next, page)).toEqual(last);
    expect(markers).toEqual(['', '1', '2', '3', '4', '4']);
  });

  it('restarts Aliyun enumeration with fresh credentials and replays commits without repeating listing calls', async () => {
    const { send, page, listing, restart, fetcher, session, requests } = await worker();
    page.url = page.tab.url = 'https://alipan.com/drive';
    listing.files = [{ id: 'root', name: 'folder', folder: true, size: null }];
    const token = (value: string) => JSON.stringify({ user_id: 'account', access_token: value, default_drive_id: 'drive' });
    listing.storage.token = token('private-old');
    const markers: string[] = [];
    const credentials: string[] = [];
    fetcher.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init.body));
      if (!url.endsWith('/list')) return Response.json({ url: 'https://cdn.alipan.com/' + body.file_id });
      markers.push(body.marker ?? '');
      credentials.push(new Headers(init.headers).get('authorization')!);
      const n = Number(body.marker ?? 0) + 1;
      return Response.json({ items: [{ file_id: 'f' + n, name: 'file' + n, size: '1',
        content_hash_name: 'SHA1', content_hash: 'F'.repeat(40) }], next_marker: n < 6 ? String(n) : '' });
    });
    const first = await send({ type: 'resolve', files: [] }, page);
    if (!first.ok || !first.progress) throw new Error('Missing progress');
    expect(first.progress.offset).toBe(3);
    expect(first.progress).toMatchObject({ listingDone: false, totalKnown: false });
    expect(first.rows?.[0]).toMatchObject({ size: '1', expectedHash: { algorithm: 'sha1', value: 'f'.repeat(40) } });
    expect(markers).toEqual(['', '1', '2', '3']);
    expect(JSON.stringify(session.data)).not.toContain('private-old');
    await restart();
    listing.storage.token = token('private-new');
    const next = { type: 'resolve.next', id: first.progress.id, offset: first.progress.offset };
    expect(await send(next, { ...page, documentId: 'foreign' })).toMatchObject({ ok: false });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 2000);
    const last = await send(next, page);
    if (!last.ok || !last.rows) throw new Error('Missing rows');
    expect(last.rows.map(row => row.name)).toEqual(['file4', 'file5', 'file6']);
    expect(last.progress).toBeUndefined();
    expect(await send(next, page)).toEqual(last);
    expect(markers).toEqual(['', '1', '2', '3', '4', '5']);
    expect(credentials.slice(4)).toEqual(['Bearer private-new', 'Bearer private-new']);
    expect(JSON.stringify(session.data)).not.toContain('private-new');
    await send({ type: 'download', rowIds: [last.rows[1].id] }, page);
    expect(requests.find(request => request.op === 'submit')?.spec).toMatchObject({
      expectedHash: { algorithm: 'sha1', value: 'f'.repeat(40) }, relativePath: 'folder',
    });
    expect(await send({ type: 'queue.pauseAll' })).toEqual({ ok: true, affected: 1 });
    expect(await send({ type: 'queue.resumeAll' })).toEqual({ ok: true, affected: 1 });
    expect(requests.find(request => request.op === 'resume')).toMatchObject({ source: { url: 'https://cdn.alipan.com/f5' } });
    await send({ type: 'resolve.stop', id: first.progress.id }, page);
    expect(Object.keys(session.data).some(key => key.includes('.batch.'))).toBe(false);
  });
});
