import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider, Request } from '@linkswift/protocol';
import type { Resolution } from '../../src/adapters';
import type { PageMessage, ReplyData, UIMessage } from '../../src/shared/messages';
import { resolveProvider } from '../../src/worker/provider';

vi.mock(import('../../src/worker/provider'), async (original) => ({
  ...await original(),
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
        queueMicrotask(() => {
          if (!installed) disconnect();
          else if (request.op === 'submit') {
            receive({
              v: 1, id: request.id, ok: true,
              snapshot: {
                jobId: request.spec.jobId, seq: '1', phase: 'queued', mode: 'range',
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
  vi.stubGlobal('chrome', {
    downloads: { download },
    runtime: {
      id: extensionId, connectNative, lastError: { message: 'Native host not found at /private/host' },
      onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
    },
    storage: { local: storage, session: storage },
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
  return { page, popup, send, resolve, download, connectNative, requests, install: () => { installed = true; } };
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
    { name: '../outside.txt' }, { name: 'CON.txt' }, { name: 'pipe|name' }, { relativePath: '../outside' },
    { relativePath: 'C:\\absolute' }, { relativePath: '/absolute' }, { relativePath: 'nested//empty' },
  ])('rejects unsafe file paths in a batch even with force enabled (%j)', async (edit) => {
    const { resolve, send, download } = await worker();
    const item = fixture();
    Object.assign(item.file, edit);
    const rowIds = await resolve(fixture('valid.txt'), item);
    expect(await send({ type: 'download', rowIds, forceBrowserDownload: true })).toMatchObject({
      ok: false, error: expect.stringContaining('相对目录无效'),
    });
    expect(download).not.toHaveBeenCalled();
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
