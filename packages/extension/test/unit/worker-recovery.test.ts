import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Reply, Request, Snapshot } from '@linkswift/protocol';
import type { Resolution, Selection } from '../../src/adapters';
import type { ProjectionOptions, projectPage } from '../../src/bridge/project';
import type { PageMessage, ReplyData, UIMessage } from '../../src/shared/messages';
import { loadProjection, resolveProvider } from '../../src/worker/provider';
import { refreshFiles } from '../../src/worker/refresh';
import { detectRoute } from '../../src/shared/routes';
import { sendAria2 } from '../../src/exports';

vi.mock(import('../../src/worker/provider'), async (original) => ({
  ...await original(), loadProjection: vi.fn(), resolveProvider: vi.fn(),
}));
vi.mock(import('../../src/exports'), async (original) => ({
  ...await original(), sendAria2: vi.fn(),
}));

const origin = 'http://127.0.0.1:1234';
const id = 'abcdefghijklmnopabcdefghijklmnop';
const file = (id: string): Selection => ({ id, name: id + '.txt', size: '1' });
const result = (file: Selection, ticket = 'fresh'): Resolution => ({
  file, source: { url: origin + '/files/' + file.id + '?ticket=' + ticket, headers: [], cookies: [] },
});

async function worker(path = '/ui/mockdrive/home') {
  const data: Record<string, unknown> = {};
  const disk: Record<string, unknown> = {};
  const area = (data: Record<string, unknown>) => ({
    get: async (key: string | string[] | null) => structuredClone(key === null ? data :
      Object.fromEntries((Array.isArray(key) ? key : [key]).map((name) => [name, data[name]]))),
    set: async (updates: Record<string, unknown>) => Object.assign(data, structuredClone(updates)),
    remove: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
  });
  const page = { id, frameId: 0, tab: { id: 1 }, documentId: 'doc', url: origin + path } as chrome.runtime.MessageSender;
  const popup = { id, url: 'chrome-extension://' + id + '/popup.html' };
  let listener!: (message: unknown, sender: chrome.runtime.MessageSender, respond: (reply: ReplyData) => void) => void;
  vi.stubGlobal('chrome', {
    runtime: { id, onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
    storage: { local: area(disk), session: area(data) }, tabs: { onRemoved: { addListener: vi.fn() } },
  });
  vi.mocked(loadProjection).mockResolvedValue({ files: [file('one')], share: {}, storage: {} });
  const restart = async () => {
    vi.resetModules();
    await import('../../src/worker/index');
  };
  await restart();
  const send = (message: PageMessage | UIMessage, sender: chrome.runtime.MessageSender = page) =>
    new Promise<ReplyData>((respond) => listener(message, sender, respond));
  await send({ type: 'settings.update', patch: { externalDownloader: 'aria2' },
    secrets: [{ key: 'aria2', value: 'token', origin: 'http://127.0.0.1:16800' }] }, popup);
  async function resolve(...items: Resolution[]) {
    vi.mocked(resolveProvider).mockResolvedValueOnce(items);
    const reply = await send({ type: 'resolve', files: [] });
    if (!reply.ok || !reply.rows || !reply.downloadPlan?.version) throw new Error('Missing rows or plan');
    return { rowIds: reply.rows.map(({ id }) => id), planVersion: reply.downloadPlan.version };
  }
  return { page, popup, data, disk, send, resolve, restart };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('worker row recovery', () => {
  it('resumes a paused job after browser restart when the reopened listing mounts without a selection', async () => {
    const { page, popup, data, disk, send, restart } = await worker('/ui/mockdrive/home?case=slow');
    await send({ type: 'settings.update', patch: { downloadMode: 'engine' } }, popup);
    const large = { ...file('large'), size: '25165824', meta: { driveId: 'classroom' } };
    const listing = { files: [large], selection: [large], share: {} };
    vi.stubGlobal('location', new URL(page.url!));
    vi.stubGlobal('localStorage', { getItem: () => null });
    const querySelector = vi.fn<() => { __vue__: typeof listing } | null>(() => ({ __vue__: listing }));
    vi.stubGlobal('document', { querySelector });
    const query = vi.fn().mockResolvedValue([]);
    Object.assign(chrome.tabs, { query });
    Object.assign(chrome, { scripting: {
      executeScript: async ({ func, args }: { func: typeof projectPage; args: [ProjectionOptions] }) =>
        [{ result: func(...args) }],
    } });
    const actual = await vi.importActual<typeof import('../../src/worker/provider')>('../../src/worker/provider');
    vi.mocked(loadProjection).mockImplementation(actual.loadProjection);
    vi.mocked(resolveProvider).mockImplementation(async (_route, tab, _projection, files) =>
      files.map(item => result(item, 'tab-' + tab)));
    const parsed = await send({ type: 'resolve', files: [] });
    if (!parsed.ok || !parsed.rows?.length) throw new Error('Missing selection');
    const jobId = parsed.rows[0].id;
    let phase: Snapshot['phase'] = 'downloading';
    let seq = 0;
    const engine = vi.fn(async (request: Request): Promise<Reply> => {
      if (request.op === 'pause') phase = 'paused';
      if (request.op === 'resume') phase = 'completed';
      return { v: 1, id: request.id, ok: true, snapshot: {
        jobId, seq: String(++seq), phase, mode: 'range', totalBytes: large.size,
        committedBytes: phase === 'completed' ? large.size : '12582912', bytesPerSecond: 0, etaSeconds: null,
        chunkCounts: phase === 'completed' ? { inFlight: 0, pending: 0, committed: 7 } :
          { inFlight: 0, pending: 4, committed: 3 }, sha256: null, error: null,
      } };
    });
    const connect = async () => vi.spyOn((await import('../../src/worker/transport')).NativeTransport.prototype, 'send')
      .mockImplementation(engine);
    await connect();
    expect(await send({ type: 'download', rowIds: [jobId] })).toMatchObject({ download: { failed: [] } });
    expect(await send({ type: 'control', jobId, action: 'pause' }, popup)).toEqual({ ok: true });
    expect(disk['linkswift.resume.' + jobId]).toMatchObject({ snapshot: null, fileMeta: { driveId: 'classroom' } });

    for (const key of Object.keys(data)) delete data[key];
    await restart();
    await connect();
    await send({ type: 'queue' }, popup);
    await vi.waitFor(() => expect(data['linkswift.job.' + jobId]).toMatchObject({
      providerTab: -1, snapshot: { phase: 'paused', committedBytes: '12582912' },
    }));
    const resume = { type: 'control', jobId, action: 'resume' } as const;
    expect(await send(resume, popup)).toMatchObject({ ok: false, error: expect.stringContaining('请打开原网盘') });
    query.mockResolvedValue([{ id: 9, url: page.url, active: false }]);
    listing.selection = [];
    querySelector.mockReturnValueOnce(null);
    vi.mocked(loadProjection).mockClear();
    expect(await send(resume, popup)).toEqual({ ok: true });
    expect(loadProjection).toHaveBeenCalledExactlyOnceWith(expect.anything(), 9, undefined, true, ['large']);
    expect(vi.mocked(resolveProvider).mock.lastCall![2]).toBe(await vi.mocked(loadProjection).mock.results[0].value);
    expect(engine.mock.calls.filter(([request]) => request.op === 'submit')).toHaveLength(1);
    expect(engine).toHaveBeenCalledWith(expect.objectContaining({
      op: 'resume', jobId, source: result(large, 'tab-9').source,
    }));
    expect(data['linkswift.job.' + jobId]).toMatchObject({ providerTab: 9, snapshot: { phase: 'completed' } });
    expect(disk['linkswift.resume.' + jobId]).toBeUndefined();
  });

  it('rechecks account identity and only reuses a projection for the verified route, tab and file', async () => {
    const route = detectRoute(origin + '/ui/mockdrive/home')!;
    const selected = { ...file('one'), meta: { accountId: 'owner', driveId: 'disk' } };
    const other = { ...selected, meta: { ...selected.meta, accountId: 'other' } };
    const projection = { files: [selected], storage: {}, share: {} };
    const verified = { route, tab: 9, fileId: selected.id, projection };
    vi.mocked(loadProjection).mockResolvedValue({ files: [other], storage: {}, share: {} });
    const refresh = (tab: number, document?: string, page = route, item = selected) =>
      refreshFiles(page, tab, document, [item], fetch, true, verified);
    for (const operation of [
      () => refresh(10), () => refresh(9, 'new-document'), () => refresh(9, undefined, { ...route }),
      () => refresh(9, undefined, route, { ...selected, id: 'two' }),
    ]) {
      expect(await operation()).toMatchObject([{ source: null, error: 'INVALID_SELECTION' }]);
    }
    expect(loadProjection).toHaveBeenCalledTimes(4);
    expect(await refresh(9, undefined, route, other)).toMatchObject([{ source: null, error: 'INVALID_SELECTION' }]);
    expect(loadProjection).toHaveBeenCalledTimes(4);
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it('recreates bound rows from file metadata without storing signed URLs or download headers', async () => {
    const { resolve, data, send, page, restart } = await worker();
    const input = { ...file('one'), relativePath: 'folder', meta: { downloadUrl: 'private', driveId: 'drive' } };
    const item = result(input, 'private');
    item.source!.headers = [['authorization', 'private']];
    const { rowIds } = await resolve(item);
    expect(JSON.stringify(data)).not.toContain('private');
    await restart();
    const message = { type: 'copy_cli', rowId: rowIds[0] } as const;
    expect(await send(message, { ...page, documentId: 'other' })).toMatchObject({ ok: false });
    vi.mocked(loadProjection).mockResolvedValueOnce({ files: [input], share: {}, storage: {} });
    vi.mocked(resolveProvider).mockResolvedValueOnce([result(input)]);
    expect(await send(message)).toMatchObject({ ok: true, copy: expect.stringContaining('ticket=fresh') });
    expect(vi.mocked(resolveProvider).mock.lastCall![3]).toMatchObject([
      { id: 'one', relativePath: 'folder', meta: { driveId: 'drive' } },
    ]);
  });

  it('refreshes before the provider expiration while keeping unexpired links cached', async () => {
    const { resolve, send } = await worker();
    const now = Date.now();
    const { rowIds } = await resolve({ ...result(file('one'), 'old'), expiresAt: now + 60_000 });
    expect(await send({ type: 'copy_direct', rowIds })).toMatchObject({ links: { copy: expect.stringContaining('old') } });
    vi.spyOn(Date, 'now').mockReturnValue(now + 55_000);
    vi.mocked(resolveProvider).mockResolvedValueOnce([result(file('one'))]);
    expect(await send({ type: 'copy_direct', rowIds })).toMatchObject({ links: { copy: expect.stringContaining('fresh') } });
    expect(vi.mocked(resolveProvider).mock.lastCall![5]).toMatchObject({ refresh: true });
  });

  it('rejects an endpoint change for the same target and isolates thrown RPC errors by row', async () => {
    const { send, popup, resolve } = await worker();
    const request = await resolve(...['one', 'two', 'three'].map((id) => result(file(id))));
    const endpoint = 'http://127.0.0.1:9999/jsonrpc';
    await send({ type: 'settings.update', patch: { rpc: { aria2: { endpoint } } },
      secrets: [{ key: 'aria2', value: 'changed', origin: new URL(endpoint).origin, previousOrigin: 'http://127.0.0.1:16800' }] }, popup);
    const stale = await send({ type: 'download', ...request });
    expect(stale).toMatchObject({ ok: false, downloadPlan: { target: 'aria2' } });
    expect(sendAria2).not.toHaveBeenCalled();
    const success = { ok: true, value: '0123456789abcdef' } as const;
    vi.mocked(sendAria2).mockResolvedValueOnce(success).mockRejectedValueOnce(new Error('unexpected')).mockResolvedValueOnce(success);
    const outcome = await send({ type: 'download', ...request, planVersion: stale.downloadPlan?.version });
    expect(outcome).toMatchObject({ ok: true, download: { failed: [{ id: request.rowIds[1] }] } });
    expect(sendAria2).toHaveBeenCalledTimes(3);
    expect(vi.mocked(sendAria2).mock.lastCall![0]).toEqual({ endpoint, token: 'changed' });
  });

  it.each(['uc', 'quark'])('uses fresh %s tokens by ID after the original selection disappears', async (provider) => {
    const { resolve, restart, send, data } = await worker('/ui/' + provider + '/share');
    const original = { ...file('one'), meta: { stoken: 'old', share_fid_token: 'old-ticket', pwd_id: 'private-share' } };
    const second = { ...file('two'), meta: { pwd_id: 'private-share' } };
    const { rowIds } = await resolve(result(original), result(second));
    expect(JSON.stringify(data)).not.toContain('private-share');
    await restart();
    vi.mocked(loadProjection).mockResolvedValueOnce({
      files: [{ ...file('one'), meta: { shareFidToken: 'fresh-ticket' } }], share: { pwd_id: 'private-share', stoken: 'fresh' }, storage: {},
    });
    vi.mocked(resolveProvider).mockResolvedValueOnce([result(original), result(second)]);
    expect(await send({ type: 'copy_direct', rowIds })).toMatchObject({ ok: true });
    expect(vi.mocked(loadProjection).mock.lastCall![4]).toEqual(['one', 'two']);
    const args = vi.mocked(resolveProvider).mock.lastCall!;
    expect(args[2].share.pwd_id).toBe('private-share');
    expect(args[3][0].meta).toMatchObject({ stoken: 'fresh', share_fid_token: 'fresh-ticket' });
  });

  it('withholds credentials from page replies until an explicit copy confirmation', async () => {
    const { resolve, send, popup, page } = await worker();
    const plain = result(file('plain'));
    const restricted = result(file('protected'));
    restricted.source!.url += '&Access_Token=private';
    const { rowIds } = await resolve(plain, restricted);
    const copy = { type: 'copy_direct', rowIds } as const;
    expect(await send(copy)).toEqual({ ok: true, links: { sensitive: true, requiresHeaders: false } });
    expect(await send({ ...copy, confirmed: true }, { ...page, documentId: 'moved' })).toMatchObject({ ok: false });
    expect(await send({ ...copy, confirmed: true })).toMatchObject({
      links: { copy: plain.source!.url + '\n' + restricted.source!.url },
    });
    expect(await send({ type: 'copy_cli', rowId: rowIds[1] })).toEqual({ ok: true, sensitive: true });

    const cookie = result(file('cookie'));
    cookie.requiredHeaders = ['cookie'];
    cookie.source!.cookies = [{ name: 'session', value: 'private' }];
    const { rowIds: [rowId] } = await resolve(cookie);
    expect(await send({ type: 'copy_cli', rowId })).toEqual({ ok: true, sensitive: true });
    expect(await send({ type: 'copy_cli', rowId, confirmed: true })).toMatchObject({ copy: expect.stringContaining('session=private') });
    await send({ type: 'settings.update', patch: { forwardCredentials: 'never' } }, popup);
    expect(await send({ type: 'copy_cli', rowId })).toMatchObject({ copy: expect.not.stringContaining('private') });
  });

  it('resumes page-bound batches after worker restart and discards only unresolved pages on stop', async () => {
    const { restart, data, send, page } = await worker();
    const files = Array.from({ length: 205 }, (_, index) => ({ ...file(String(index)), meta: { downloadUrl: 'private' } }));
    vi.mocked(loadProjection).mockResolvedValueOnce({ files, storage: {}, share: {} });
    vi.mocked(resolveProvider).mockImplementation(async (_route, _tab, _projection, group) => group.map((item) => result(item)));
    const first = await send({ type: 'resolve', files: [] });
    if (!first.ok || !first.progress || !first.rows) throw new Error('Missing progress');
    expect(first.rows).toHaveLength(100);
    expect(first.progress).toMatchObject({ offset: 100, total: 205 });
    expect(JSON.stringify(data)).not.toContain('private');
    const next = { type: 'resolve.next', id: first.progress.id, offset: 100 } as const;
    await restart();
    expect(await send(next, { ...page, documentId: 'another' })).toMatchObject({ ok: false });
    const second = await send(next);
    expect(second).toMatchObject({ ok: true, progress: { offset: 200, total: 205 } });
    await restart();
    expect(await send(next)).toEqual(second);
    await send({ type: 'resolve.stop', id: next.id });
    expect(await send({ ...next, offset: 200 })).toMatchObject({ ok: false });
    expect(Object.keys(data).some((key) => key.includes('.batch'))).toBe(false);
    expect(await send({ type: 'copy_direct', rowIds: [first.rows[0].id] })).toMatchObject({ ok: true });
  });

  it('rehydrates per-file Tianyi share IDs on later pages without storing them in replay', async () => {
    const { restart, data, send } = await worker('/ui/tcloud/share');
    const files = Array.from({ length: 14 }, (_, i) => ({
      ...file(String(i)), meta: { shareId: 'private-share-' + i, stoken: 'private-token' },
    }));
    const projection = { files, share: {}, storage: { accessToken: 'private-access' } };
    vi.mocked(loadProjection).mockResolvedValueOnce(projection);
    const actual = await vi.importActual<typeof import('../../src/worker/provider')>('../../src/worker/provider');
    const requests = new Map<string, string | null>();
    vi.mocked(resolveProvider).mockImplementation((route, tab, listing, group, _fetch, options) =>
      actual.resolveProvider(route, tab, listing, group, async (input) => {
        const params = new URL(String(input)).searchParams;
        const id = params.get('fileId')!;
        requests.set(id, params.get('shareId'));
        return Response.json({ res_code: 0, fileDownloadUrl: origin + '/files/' + id });
      }, options));
    const first = await send({ type: 'resolve', files: [] });
    if (!first.ok || !first.progress) throw new Error('Missing Tianyi batch');
    expect(first.progress.offset).toBe(12);
    expect(requests.size).toBe(12);
    expect(JSON.stringify(data)).not.toContain('private');
    await restart();
    vi.mocked(loadProjection).mockResolvedValueOnce({ ...projection, files: files.slice(12).reverse() });
    const next = { type: 'resolve.next', id: first.progress.id, offset: 12 } as const;
    const second = await send(next);
    expect(second).toMatchObject({ ok: true, rows: [{ name: '12.txt' }, { name: '13.txt' }] });
    expect(vi.mocked(loadProjection).mock.lastCall?.slice(3)).toEqual([true, ['12', '13']]);
    expect(requests.get('12')).toBe('private-share-12');
    expect(requests.get('13')).toBe('private-share-13');
    expect(JSON.stringify(data)).not.toContain('private');
    expect(await send(next)).toEqual(second);
    expect(resolveProvider).toHaveBeenCalledTimes(2);
  });

  it('reports overflow instead of falling back to a partial DOM selection', async () => {
    const { send } = await worker();
    vi.mocked(loadProjection).mockResolvedValueOnce({ files: [], storage: {}, share: {}, selectionOverflow: true });
    expect(await send({ type: 'resolve', files: [file('partial')] })).toMatchObject({ ok: false, error: expect.stringContaining('256') });
    expect(resolveProvider).not.toHaveBeenCalled();
  });
});

describe('continuation acknowledgement', () => {
  async function start() {
    const context = await worker('/ui/mockdrive/home?token=private');
    const files = Array.from({ length: 205 }, (_, index) => ({
      ...file(String(index)), meta: { downloadUrl: 'private' },
    }));
    vi.mocked(loadProjection).mockResolvedValueOnce({ files, storage: {}, share: {} });
    vi.mocked(resolveProvider).mockImplementation(async (_route, _tab, _projection, group) =>
      group.map((item) => ({
        ...result(item), source: { url: origin + '/files/' + item.id + '?token=private',
          cookies: [{ name: 'mock_session', value: 'private' }], headers: [['authorization', 'private']] },
      })));
    const first = await context.send({ type: 'resolve', files: [] });
    if (!first.ok || !first.progress) throw new Error('missing cursor');
    const next = { type: 'resolve.next', id: first.progress.id, offset: 100 } as const;
    return { ...context, next };
  }

  it('replays lost intermediate and final responses with stable IDs after restart, then expires', async () => {
    const { send, next, data, restart } = await start();
    const [a, b] = await Promise.all([send(next), send(next)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ progress: { offset: 200 } });
    await restart();
    expect(await send(next)).toEqual(a);
    const last = { ...next, offset: 200 };
    const final = await send(last);
    if (!final.ok || !final.rows) throw new Error('missing last page');
    expect(final.rows).toHaveLength(5);
    expect(final.progress).toBeUndefined();
    await restart();
    expect(await send(next)).toMatchObject({ ok: false });
    expect(await send(last)).toEqual(final);
    expect(resolveProvider).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(data)).not.toContain('private');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    expect(await send(last)).toMatchObject({ ok: false });
    expect(Object.keys(data).some((key) => key.includes('.batch.'))).toBe(false);
  });

  it('serializes stop behind an advancing page without erasing delivered rows or leaving a cursor', async () => {
    const { send, next, data } = await start();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(resolveProvider).mockImplementationOnce(async (_route, _tab, _projection, group) => {
      entered.resolve();
      await release.promise;
      return group.map((item) => result(item));
    });
    const advancing = send(next);
    await entered.promise;
    const stop = send({ type: 'resolve.stop', id: next.id });
    release.resolve();
    const page = await advancing;
    expect(await stop).toEqual({ ok: true });
    if (!page.ok || !page.rows) throw new Error('missing delivered rows');
    expect(await send(next)).toMatchObject({ ok: false });
    expect(await send({ type: 'copy_direct', rowIds: [page.rows[0].id] })).toMatchObject({ ok: true });
    expect(Object.keys(data).some((key) => key.includes('.batch.'))).toBe(false);
  });
});

describe('parse and dispatch boundaries', () => {
  it('leaves newer document rows intact when an older parse finishes last', async () => {
    const { page, send } = await worker();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Resolution[]>();
    vi.mocked(resolveProvider).mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    }).mockResolvedValueOnce([result(file('new'))]);
    const old = send({ type: 'resolve', files: [] });
    await entered.promise;
    const current = { ...page, documentId: 'new' };
    const newer = await send({ type: 'resolve', files: [] }, current);
    if (!newer.ok || !newer.rows) throw new Error('New parse failed');
    release.resolve([result(file('old'))]);
    expect(await old).toMatchObject({ ok: false });
    expect(await send({ type: 'copy_direct', rowIds: [newer.rows[0].id] }, current))
      .toMatchObject({ links: { copy: expect.stringContaining('/new?') } });
  });

  it('retains a failed item alongside the valid row to prevent automatic dispatch', async () => {
    const { send } = await worker();
    vi.mocked(loadProjection).mockResolvedValueOnce({ files: [file('one'), file('')], share: {}, storage: {} });
    vi.mocked(resolveProvider).mockResolvedValueOnce([result(file('one'))]);
    expect(await send({ type: 'resolve', files: [] })).toMatchObject({
      selectionCount: 2, selectionErrors: [{ index: 1, field: 'id' }],
      rows: [{ name: 'one.txt' }, { error: 'INVALID_SELECTION' }],
    });
  });

  it('loses session bindings across browser restart, while retaining local preferences', async () => {
    const { data, disk, resolve, restart, send } = await worker();
    const { rowIds } = await resolve(result(file('one')));
    for (const key of Object.keys(data)) delete data[key];
    await restart();
    expect(await send({ type: 'copy_direct', rowIds })).toMatchObject({ ok: false });
    expect(disk['linkswift.settings']).toMatchObject({ externalDownloader: 'aria2' });
  });

  it('preserves a retryable cursor through session quota failure and expires unfinished pages', async () => {
    const { send, data, restart } = await worker();
    const files = Array.from({ length: 201 }, (_, index) => file(String(index)));
    vi.mocked(loadProjection).mockResolvedValueOnce({ files, share: {}, storage: {} });
    vi.mocked(resolveProvider).mockImplementation(async (_route, _tab, _projection, group) => group.map(item => result(item)));
    const first = await send({ type: 'resolve', files: [] });
    if (!first.ok || !first.progress) throw new Error('Missing cursor');
    const next = { type: 'resolve.next', id: first.progress.id, offset: 100 } as const;
    const error = new Error('session quota exceeded');
    vi.spyOn(chrome.storage.session, 'set').mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    expect(await send(next)).toMatchObject({ ok: false, retryable: true });
    await restart();
    expect(await send(next)).toMatchObject({ ok: true, progress: { offset: 200 } });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_001);
    expect(await send({ ...next, offset: 200 })).toMatchObject({ ok: false });
    expect(Object.keys(data).filter(key => key.includes('.batch.'))).toEqual([]);
  });

  it.each(['accountId', 'driveId', 'shareId'])('rejects same-file refresh with a different %s', async field => {
    const { send, resolve, restart } = await worker();
    const original = { ...file('one'), meta: { [field]: 'original' } };
    const other = { ...original, meta: { [field]: 'other' } };
    const { rowIds } = await resolve(result(original));
    await restart();
    vi.mocked(loadProjection).mockResolvedValueOnce({ files: [other], storage: {}, share: {} });
    expect(await send({ type: 'copy_direct', rowIds })).toMatchObject({ ok: false });
    expect(resolveProvider).toHaveBeenCalledOnce();
    vi.mocked(loadProjection).mockResolvedValueOnce({ files: [original], storage: {}, share: {} });
    vi.mocked(resolveProvider).mockResolvedValueOnce([result(other)]);
    expect(await send({ type: 'copy_direct', rowIds })).toMatchObject({ ok: false });
  });

  it.each(['aliyun', 'quark', 'uc'] as const)('paces stale %s downloads across groups and concurrent clicks', async provider => {
    const { resolve, send } = await worker('/ui/' + provider + '/home');
    const size = provider === 'aliyun' ? 3 : 15;
    const meta = provider === 'aliyun' ? { driveId: 'disk' } : {};
    vi.mocked(loadProjection).mockResolvedValue({ files: [{ ...file('one'), meta }], share: {},
      storage: { token: '{"access_token":"test","default_drive_id":"disk"}' } });
    const stale = Array.from({ length: size + 2 }, (_, i) =>
      ({ ...result({ ...file(String(i)), meta }), expiresAt: Date.now() - 1 }));
    const { rowIds } = await resolve(...stale);
    vi.useFakeTimers();
    const started: number[] = [];
    vi.mocked(resolveProvider).mockImplementation(async (_route, _tab, _projection, files) => {
      started.push(Date.now());
      return files.map(item => result(item));
    });
    vi.mocked(sendAria2).mockResolvedValue({ ok: true, value: '0123456789abcdef' });
    const first = send({ type: 'download', rowIds: rowIds.slice(0, -1) });
    const second = send({ type: 'copy_direct', rowIds: rowIds.slice(-1) });
    await vi.waitFor(() => expect(started).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({ download: { failed: [] } });
    expect(await second).toMatchObject({ ok: true });
    expect(started).toHaveLength(3);
    expect(started[1] - started[0]).toBeGreaterThanOrEqual(1000);
    expect(started[2] - started[1]).toBeGreaterThanOrEqual(1000);
  });

  it.each([429, 503, 401])('does not bisect a whole group after HTTP %i', async status => {
    const { send, resolve } = await worker();
    const { readJsonResponse } = await import('../../src/adapters/common');
    const { rowIds } = await resolve(...Array.from({ length: 12 }, (_, i) =>
      ({ ...result(file(String(i))), expiresAt: Date.now() - 1 })));
    vi.mocked(resolveProvider).mockClear().mockImplementation(async () => {
      await readJsonResponse(new Response(null, { status }));
      return [];
    });
    const reply = await send({ type: 'download', rowIds });
    expect(reply).toMatchObject({ download: { failed: rowIds.map(id => ({ id })) } });
    expect(resolveProvider).toHaveBeenCalledOnce();
    expect(sendAria2).not.toHaveBeenCalled();
  });

  it('retains provider cooldown when a rate limit is returned as failed rows', async () => {
    const { paceRefresh } = await import('../../src/worker/batches');
    const { failure, readJsonResponse } = await import('../../src/adapters/common');
    const route = detectRoute(origin + '/ui/uc/home')!;
    vi.useFakeTimers();
    const error = await readJsonResponse(new Response(null, { status: 429, headers: { 'Retry-After': '5' } })).catch(e => e);
    await paceRefresh(route, async () => [failure(file('a'), error)]);
    const run = vi.fn(async () => []);
    const next = paceRefresh(route, run);
    await paceRefresh({ ...route, provider: 'quark' }, async () => []);
    await vi.advanceTimersByTimeAsync(4999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(run).toHaveBeenCalledOnce();
  });

  it('reconstructs script path reservations from prior row IDs across a worker restart', async () => {
    const { send, resolve, restart, popup } = await worker();
    await send({ type: 'settings.update', patch: { subdirTemplate: 'provider' } }, popup);
    const inputs = Array.from({ length: 1001 }, (_, i) => result({ ...file(String(i)), name: 'same.bin' }));
    const { rowIds } = await resolve(...inputs);
    const batch = { type: 'cli.batchExport', format: 'bash' } as const;
    const previousRowIds = rowIds.slice(0, 1000);
    expect(await send({ ...batch, rowIds: previousRowIds })).toMatchObject({ copy: expect.stringContaining(" -o 'same (1000).bin'") });
    await restart();
    vi.mocked(resolveProvider).mockImplementation(async (_route, _tab, _projection, files) => files.map(item => result(item)));
    const last = { ...batch, rowIds: rowIds.slice(-1) };
    expect(await send({ ...last, previousRowIds })).toMatchObject({ copy: expect.stringContaining(" -o 'same (1001).bin'") });
    expect(vi.mocked(resolveProvider).mock.lastCall![3]).toHaveLength(1);
    expect(await send(last)).toMatchObject({ copy: expect.stringContaining(' -o same.bin') });
    expect(await send({ ...last, previousRowIds: [crypto.randomUUID()] })).toMatchObject({ ok: false });
  });

  it('isolates a thrown refresh and rechecks a previously valid link before its turn', async () => {
    const { send, resolve } = await worker();
    const now = Date.now();
    const { AdapterError } = await import('../../src/adapters/common');
    const request = await resolve(...['bad', 'good', 'later'].map((name, i) =>
      ({ ...result(file(name), 'old'), expiresAt: now + (i === 2 ? 60_000 : -1) })));
    vi.mocked(resolveProvider).mockImplementation(async (_route, _tab, _projection, group) => {
      if (group.some(item => item.id === 'bad')) throw new AdapterError('INVALID_SELECTION');
      return group.map(item => result(item));
    });
    vi.mocked(sendAria2).mockImplementation(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(now + 70_000);
      return { ok: true, value: '0123456789abcdef' };
    });
    expect(await send({ type: 'download', ...request })).toMatchObject({
      download: { failed: [{ id: request.rowIds[0] }] },
    });
    expect(vi.mocked(sendAria2).mock.calls.map(([, item]) => item.url)).toEqual([
      origin + '/files/good?ticket=fresh', origin + '/files/later?ticket=fresh',
    ]);
  });
});
