import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider, Request } from '@linkswift/protocol';
import type { Resolution } from '../../src/adapters';
import type { PageMessage, ReplyData, UIMessage } from '../../src/shared/messages';
import { resolveProvider } from '../../src/worker/provider';

vi.mock(import('../../src/worker/provider'), async (original) => ({
  ...await original(),
  expandSelection: async (_route, _tab, _projection, files) => files,
  loadProjection: vi.fn(async () => ({ files: [{ id: 'file', name: 'file.txt' }], storage: {}, share: {} })),
  resolveProvider: vi.fn(),
}));

const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
const origin = 'http://127.0.0.1:1234';
const fixture = (name = '示例.txt'): Resolution => ({
  file: { id: name, name, size: '12' },
  source: { url: origin + '/file', headers: [], cookies: [] },
});

async function worker(provider: Provider = '123pan', mode: 'auto' | 'engine' | 'browser' = 'browser') {
  let listener!: (message: unknown, sender: chrome.runtime.MessageSender, respond: (reply: ReplyData) => void) => void;
  let installed = false;
  let active = 0;
  let peak = 0;
  let invalidate!: (changes: Record<string, unknown>) => void;
  const download = vi.fn<(options: chrome.downloads.DownloadOptions) => Promise<number>>().mockResolvedValue(42);
  const requests = vi.fn();
  const connectNative = vi.fn(() => {
    const receive = vi.fn();
    const disconnect = vi.fn();
    return {
      onMessage: { addListener: (fn: () => void) => receive.mockImplementation(fn) },
      onDisconnect: { addListener: (fn: () => void) => disconnect.mockImplementation(fn) },
      postMessage: (request: Request) => {
        requests(request);
        if (request.op === 'submit') peak = Math.max(peak, ++active);
        queueMicrotask(() => {
          if (!installed) disconnect();
          else if (request.op === 'submit' || request.op === 'subscribe') {
            if (request.op === 'submit') active--;
            receive({
              v: 1, id: request.id, ok: true,
              snapshot: {
                jobId: request.op === 'submit' ? request.spec.jobId : request.jobId, seq: '1', phase: 'queued', mode: 'range',
                committedBytes: '0', totalBytes: '12', bytesPerSecond: 0, etaSeconds: null,
                chunkCounts: { pending: 1, inFlight: 0, committed: 0 }, sha256: null, error: null,
              },
            });
          } else receive({ v: 1, id: request.id, ok: false, error: 'NOT_FOUND' });
        });
      },
    };
  });
  const storage = {
    get: vi.fn(async (key: string) => key === 'linkswift.settings' ? { [key]: { downloadMode: mode } } : {}),
    set: vi.fn(async () => undefined),
  };
  const session = { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) };
  vi.stubGlobal('chrome', {
    downloads: { download },
    runtime: {
      id: extensionId, connectNative, lastError: { message: 'Native host not found at /private/host' },
      onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
    },
    storage: { local: storage, session, onChanged: { addListener: (fn: typeof invalidate) => { invalidate = fn; } } },
    tabs: { onRemoved: { addListener: vi.fn() } },
  });
  const page = {
    id: extensionId, frameId: 0, tab: { id: 1 }, documentId: 'doc', url: origin + '/ui/' + provider + '/home',
  } as chrome.runtime.MessageSender;
  const popup = { id: extensionId, url: `chrome-extension://${extensionId}/popup.html` };
  const send = (message: PageMessage | UIMessage, sender: chrome.runtime.MessageSender = page) =>
    new Promise<ReplyData>((respond) => listener(message, sender, respond));
  await import('../../src/worker/index');
  async function resolve(...rows: Resolution[]) {
    vi.mocked(resolveProvider).mockResolvedValueOnce(rows);
    const reply = await send({ type: 'resolve', files: [] });
    if (!reply.ok || !reply.rows) throw new Error('Missing resolved rows');
    return reply.rows.map(({ id }) => id);
  }
  return { page, popup, send, resolve, download, connectNative, requests, storage, session, invalidate, peak: () => peak, install: () => { installed = true; } };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe('browser downloads via the worker', () => {
  it('starts a direct single-file download under the normalized relative path without a host', async () => {
    const { resolve, send, download, connectNative } = await worker();
    const item = fixture();
    item.file.relativePath = '课程\\第一周/资料';
    const rowIds = await resolve(item);
    expect(await send({ type: 'download', rowIds })).toEqual({ ok: true, download: { plan: { version: expect.any(String), mode: 'browser', target: 'browser' }, failed: [] } });
    expect(download).toHaveBeenCalledExactlyOnceWith({
      url: origin + '/file', filename: '课程/第一周/资料/示例.txt', conflictAction: 'uniquify',
    });
    expect(connectNative).not.toHaveBeenCalled();
  });

  it.each([
    ['baidu', { headers: [['user-agent', 'fixture UA']] }],
    ['aliyun', { headers: [['referer', 'https://www.alipan.com/']] }],
    ['quark', { cookies: [{ name: 'session', value: 'private' }] }],
    ['uc', { headers: [['sec-ch-ua', '"fixture"']] }],
    ['123pan', { headers: [['authorization', 'Bearer private']] }],
  ] as const)('requires confirmation for %s credentials before starting any downloads in a batch', async (provider, credentials) => {
    const { resolve, send, download } = await worker(provider);
    const restricted = fixture('private.txt');
    Object.assign(restricted.source!, credentials);
    const rowIds = await resolve(fixture('public.txt'), restricted);
    expect(await send({ type: 'download', rowIds })).toMatchObject({
      ok: false, needsConfirmation: true, reason: 'custom_credentials', affectedProviders: [provider],
      error: expect.stringContaining('自定义请求头'),
    });
    expect(download).not.toHaveBeenCalled();
    expect(await send({ type: 'download', rowIds, forceBrowserDownload: true })).toMatchObject({ ok: true });
    expect(download.mock.calls).toEqual(['public.txt', 'private.txt'].map((filename) => [{
      url: origin + '/file', filename, conflictAction: 'uniquify',
    }]));
  });

  it.each([
    { name: '../outside.txt' }, { name: '/outside' }, { name: '..' }, { relativePath: '../outside' },
    { relativePath: 'C:\\absolute' }, { relativePath: '/absolute' }, { relativePath: 'nested//empty' },
  ])('rejects unsafe file paths in a batch even with force enabled (%j)', async (edit) => {
    const { resolve, send, download } = await worker();
    const item = fixture();
    Object.assign(item.file, edit);
    const rowIds = await resolve(fixture('valid.txt'), item);
    expect(await send({ type: 'download', rowIds, forceBrowserDownload: true })).toMatchObject({
      ok: true, download: { failed: [{ id: rowIds[1], error: expect.stringContaining('相对目录无效') }] },
    });
    expect(download).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filename: 'valid.txt' }));
  });

  it.each([
    'javascript:alert(1)', 'file:///tmp/file', 'http://user:secret@127.0.0.1:1234/file', 'https://example.com/offsite',
  ])('rejects invalid or out-of-route URLs (%s)', async (url) => {
    const { resolve, send, download } = await worker();
    const item = fixture();
    item.source!.url = url;
    const rowIds = await resolve(item);
    expect(await send({ type: 'download', rowIds, forceBrowserDownload: true })).toEqual({
      ok: false, error: '下载地址无效，请重新解析文件。',
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('binds every row to the requesting document and deduplicates rows while reporting API failures', async () => {
    const { resolve, send, download, page, popup } = await worker();
    const [first, second] = await resolve(fixture('first.txt'), fixture('second.txt'));
    const message: PageMessage = { type: 'download', rowIds: [first, first, second] };
    expect(await send(message, { ...page, documentId: 'other' })).toMatchObject({ ok: false });
    expect(await send(message, popup)).toMatchObject({ ok: false });
    expect(await send({ ...message, rowIds: [first, crypto.randomUUID()] })).toMatchObject({ ok: false });
    expect(download).not.toHaveBeenCalled();
    download.mockRejectedValueOnce(new Error('private URL from Chrome'));
    expect(await send(message)).toEqual({ ok: true, download: {
      plan: { version: expect.any(String), mode: 'browser', target: 'browser' },
      failed: [{ id: first, error: '浏览器未能启动下载。' }],
      links: { copy: origin + '/file', requiresHeaders: false },
    } });
    expect(download).toHaveBeenCalledTimes(2);
  });
});

describe('native host connectivity via the worker', () => {
  it('recovers after registration and restricts probes to extension views', async () => {
    const { send, install, requests, popup, connectNative } = await worker();
    const check = { type: 'engine.probe' } as const;
    expect(await send(check, { ...popup, id: 'foreign' })).toMatchObject({ ok: false });
    expect(connectNative).not.toHaveBeenCalled();
    expect(await send(check, popup)).toEqual({
      ok: true, engine: {
        connected: false, hostName: 'org.linkswift.engine', extensionId, reason: 'not_found',
        error: '尚未注册本地下载引擎（请运行注册脚本写入当前扩展 ID）。',
      },
    });
    expect(await send(check)).toMatchObject({ ok: false });
    install();
    expect(await send(check, popup)).toEqual({ ok: true, engine: { connected: true, hostName: 'org.linkswift.engine', extensionId } });
    expect(connectNative).toHaveBeenCalledTimes(2);
    expect(connectNative).toHaveBeenLastCalledWith('org.linkswift.engine');
    expect(requests.mock.calls.map(([request]) => request.op)).toEqual(['get', 'get']);
  });

  it('returns a copy fallback for an explicit offline engine without starting browser downloads', async () => {
    const { resolve, send, download } = await worker('123pan', 'engine');
    const rowIds = await resolve(fixture());
    expect(await send({ type: 'download', rowIds })).toEqual({
      ok: true, download: {
        plan: { version: expect.any(String), mode: 'engine', target: 'engine' },
        failed: [{ id: rowIds[0], error: '无法连接下载引擎，请检查扩展设置。' }],
        links: { copy: origin + '/file', requiresHeaders: false },
      },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('automatically returns the resolved URLs in selection order when auto mode has no downloader or host', async () => {
    const { resolve, send, download, requests } = await worker('123pan', 'auto');
    const second = fixture('second.txt');
    second.source!.url += '?id=2';
    second.requiredHeaders = ['referer'];
    const rowIds = await resolve(fixture('first.txt'), second);
    expect(await send({ type: 'download', rowIds: rowIds.toReversed() })).toEqual({
      ok: true, download: {
        plan: { version: expect.any(String), mode: 'auto', target: 'copy' }, failed: [],
        links: { copy: origin + '/file?id=2\n' + origin + '/file', requiresHeaders: true },
      },
    });
    expect(requests.mock.calls.map(([request]) => request.op)).toEqual(['get', 'get']);
    expect(download).not.toHaveBeenCalled();
  });

  it('probes and submits directly to a connected Go engine in auto mode', async () => {
    const { resolve, send, install, requests, download } = await worker('123pan', 'auto');
    install();
    const rowIds = await resolve(fixture());
    expect(await send({ type: 'download', rowIds })).toEqual({
      ok: true, download: { plan: { version: expect.any(String), mode: 'auto', target: 'engine' }, failed: [] },
    });
    expect(requests.mock.calls.slice(0, 3).map(([request]) => request.op)).toEqual(['get', 'get', 'submit']);
    expect(requests.mock.calls[2][0].spec).toMatchObject({ jobId: rowIds[0], fileName: '示例.txt' });
    expect(download).not.toHaveBeenCalled();
  });
});

describe('portable batch destinations and API budgets', () => {
  it.each(['engine', 'browser'] as const)('isolates invalid paths and a missing refresh in 100 %s rows', async (mode) => {
    const { install, send, resolve, download, requests } = await worker('mockdrive', mode);
    install();
    const files = Array.from({ length: 100 }, (_, i) => fixture(i + '.txt'));
    files[1].file.relativePath = '../escape';
    files[2].expiresAt = Date.now() - 1;
    files[3].file.name = 'CON.txt';
    const rowIds = await resolve(...files);
    vi.mocked(resolveProvider).mockResolvedValueOnce([]);
    const result = await send({ type: 'download', rowIds });
    if (!result.ok || !result.download) throw new Error('expected a partial result');
    expect(result.download.failed.map(({ id }) => id).sort()).toEqual([rowIds[1], rowIds[2]].sort());
    const names = mode === 'browser' ? download.mock.calls.map(([options]) => options.filename) :
      requests.mock.calls.filter(([request]) => request.op === 'submit').map(([request]) => request.spec.fileName);
    expect(names).toHaveLength(98);
    expect(names).toContain('_CON.txt');
    if (mode === 'engine') {
      const jobs = await send({ type: 'queue' }, { id: extensionId, url: 'chrome-extension://' + extensionId + '/popup.html' });
      expect(jobs).toMatchObject({ jobs: expect.arrayContaining([expect.objectContaining({ name: 'CON.txt', allocatedName: '_CON.txt' })]) });
    }
  });

  it('keeps batch confirmation atomic even with traversal and custom headers in late rows', async () => {
    const { resolve, send, download } = await worker();
    const files = Array.from({ length: 100 }, (_, i) => fixture(i + '.txt'));
    files[0].file.name = '../escape';
    files.at(-1)!.source!.cookies = [{ name: 'k', value: 'private' }];
    const rowIds = await resolve(...files);
    expect(await send({ type: 'download', rowIds })).toMatchObject({ needsConfirmation: true });
    expect(download).not.toHaveBeenCalled();
    await send({ type: 'download', rowIds, forceBrowserDownload: true });
    expect(download).toHaveBeenCalledTimes(99);
    expect(JSON.stringify(download.mock.calls)).not.toContain('private');
  });

  it('normalizes devices, UTF-8 byte limits, extensions and case-insensitive collisions per subfolder', async () => {
    const { resolve, send, download } = await worker();
    const long = '图'.repeat(84) + 'ab.txt';
    expect(new TextEncoder().encode(long)).toHaveLength(258);
    const files = ['CON.txt', 'prn', 'AUX', 'nul.zip', 'COM9', 'lpt1.png', 'pipe|name', 'pipe?name',
      'PIPE_name', long, long, 'pipe?name'].map((name, index) => {
      const item = fixture(name);
      item.file.relativePath = index === 11 ? 'dir/other' : 'dir\\nested';
      return item;
    });
    const rowIds = await resolve(...files);
    expect(await send({ type: 'download', rowIds })).toMatchObject({ download: { failed: [] } });
    expect(download.mock.calls.map(([value]) => value.filename)).toEqual([
      ...['_CON.txt', '_prn', '_AUX', '_nul.zip', '_COM9', '_lpt1.png', 'pipe_name', 'pipe_name (2)',
        'PIPE_name (3)', '图'.repeat(83) + '.txt', '图'.repeat(82) + ' (2).txt'].map((name) => 'dir/nested/' + name),
      'dir/other/pipe_name',
    ]);
  });

  it('groups persistence, limits concurrent submits, and invalidates cached settings without re-reading on every RPC', async () => {
    const { install, send, resolve, requests, storage, session, peak, invalidate } = await worker('mockdrive', 'engine');
    install();
    const rowIds = await resolve(...Array.from({ length: 100 }, (_, i) => fixture(i + '.txt')));
    storage.get.mockClear();
    storage.set.mockClear();
    session.set.mockClear();
    expect(await send({ type: 'download', rowIds })).toMatchObject({ download: { failed: [] } });
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(200));
    expect(peak()).toBeGreaterThan(1);
    expect(peak()).toBeLessThanOrEqual(8);
    expect(storage.get).not.toHaveBeenCalled();
    expect(storage.set).toHaveBeenCalledOnce();
    expect(session.set).toHaveBeenCalledTimes(2);
    invalidate({ 'linkswift.settings': {} });
    storage.get.mockResolvedValueOnce({ 'linkswift.settings': { downloadMode: 'browser' } });
    expect(await send({ type: 'download', rowIds })).toMatchObject({ ok: false, downloadPlan: { target: 'browser' } });
    expect(storage.get).toHaveBeenCalledOnce();
    expect(requests).toHaveBeenCalledTimes(200);
  });
});

it('reports repeated clicks without automatic clipboard fallback and accepts a deliberate duplicate', async () => {
  const { install, send, resolve, requests } = await worker('mockdrive', 'auto');
  install();
  const rowIds = await resolve(fixture());
  const message = { type: 'download', rowIds } as const;
  expect(await send(message)).toMatchObject({ download: { failed: [] } });
  const repeated = await send(message);
  expect(repeated).toMatchObject({ download: { duplicateRowIds: rowIds, failed: [{ id: rowIds[0], error: expect.stringContaining('队列') }] } });
  expect(repeated.ok && repeated.download?.links).toBeUndefined();
  expect(await send({ ...message, allowDuplicate: true })).toMatchObject({ download: { failed: [] } });
  const submitted = requests.mock.calls.filter(([request]) => request.op === 'submit');
  expect(submitted).toHaveLength(2);
  expect(submitted[0][0].spec.jobId).not.toBe(submitted[1][0].spec.jobId);
});

it('checks browser confirmation across the 1000-row message boundary', async () => {
  const { resolve, send, download } = await worker();
  const files = Array.from({ length: 1001 }, (_, i) => fixture(i + '.txt'));
  files.at(-1)!.source!.headers = [['referer', origin]];
  const rowIds = await resolve(...files);
  expect(await send({ type: 'download', rowIds })).toMatchObject({ needsConfirmation: true });
  expect(download).not.toHaveBeenCalled();
});

it('returns the actual copyable row IDs and all failures at the browser confirmation boundary', async () => {
  const { resolve, send, download } = await worker();
  const restricted = fixture('ok');
  restricted.requiredHeaders = ['referer'];
  const rowIds = await resolve({ ...fixture('expired'), expiresAt: 1 }, restricted, fixture('../bad'));
  vi.mocked(resolveProvider).mockResolvedValueOnce([]);
  expect(await send({ type: 'download', rowIds })).toMatchObject({
    needsConfirmation: true, failed: [{ id: rowIds[0] }, { id: rowIds[2] }],
    linkRowIds: [rowIds[1]], links: { copy: origin + '/file' },
  });
  expect(download).not.toHaveBeenCalled();
});

it('rechecks browser expiry between sequential Chrome dispatches', async () => {
  const { resolve, send, download } = await worker();
  const now = Date.now();
  const late = { ...fixture('late'), expiresAt: now + 60_000 };
  const rowIds = await resolve(fixture('first'), late);
  download.mockImplementationOnce(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now + 65_000);
    return 1;
  });
  const refreshed = fixture('late');
  refreshed.source!.url += '?fresh';
  vi.mocked(resolveProvider).mockResolvedValueOnce([refreshed]);
  expect(await send({ type: 'download', rowIds })).toMatchObject({ download: { failed: [] } });
  expect(download.mock.lastCall![0].url).toBe(refreshed.source!.url);
});

it('reports new engine plan before enforcing the engine row cap', async () => {
  const { resolve, send, invalidate, storage } = await worker();
  const rowIds = await resolve(...Array.from({ length: 1001 }, (_, i) => fixture(String(i))));
  invalidate({ 'linkswift.settings': {} });
  storage.get.mockResolvedValueOnce({ 'linkswift.settings': { downloadMode: 'engine' } });
  expect(await send({ type: 'download', rowIds })).toMatchObject({ ok: false, downloadPlan: { target: 'engine' } });
});

it('shares the file and directory namespace across submission groups and protects engine staging', async () => {
  const { resolve, send, requests, install } = await worker('mockdrive', 'engine');
  install();
  const nested = fixture('inner');
  nested.file.relativePath = 'a?b/c';
  const reserved = fixture('reserved');
  reserved.file.relativePath = '.LinkSwift-Parts... /sub';
  const rowIds = await resolve(fixture('a|b'), nested, reserved, fixture('.linkswift-parts'));
  const selectionId = crypto.randomUUID();
  for (const ids of [rowIds.slice(0, 1), rowIds.slice(1)]) {
    expect(await send({ type: 'download', selectionId, rowIds: ids })).toMatchObject({ download: { failed: [] } });
  }
  expect(requests.mock.calls.filter(([req]) => req.op === 'submit').map(([req]) => req.spec)).toMatchObject([
    { fileName: 'a_b' }, { relativePath: 'a_b (2)/c' }, { relativePath: '_.LinkSwift-Parts/sub' },
    { fileName: '_ (2).linkswift-parts' },
  ]);
});
