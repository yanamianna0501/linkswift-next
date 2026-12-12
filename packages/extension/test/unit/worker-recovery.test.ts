import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Resolution, Selection } from '../../src/adapters';
import type { PageMessage, ReplyData, UIMessage } from '../../src/shared/messages';
import { loadProjection, resolveProvider } from '../../src/worker/provider';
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
  const area = {
    get: async (key: string | string[] | null) => structuredClone(key === null ? data :
      Object.fromEntries((Array.isArray(key) ? key : [key]).map((name) => [name, data[name]]))),
    set: async (updates: Record<string, unknown>) => Object.assign(data, structuredClone(updates)),
    remove: async (keys: string[]) => { for (const key of keys) delete data[key]; },
  };
  const page = { id, frameId: 0, tab: { id: 1 }, documentId: 'doc', url: origin + path } as chrome.runtime.MessageSender;
  const popup = { id, url: 'chrome-extension://' + id + '/popup.html' };
  let listener!: (message: unknown, sender: chrome.runtime.MessageSender, respond: (reply: ReplyData) => void) => void;
  vi.stubGlobal('chrome', {
    runtime: { id, onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
    storage: { local: area, session: area }, tabs: { onRemoved: { addListener: vi.fn() } },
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
    secrets: [{ key: 'aria2', value: 'token' }] }, popup);
  async function resolve(...items: Resolution[]) {
    vi.mocked(resolveProvider).mockResolvedValueOnce(items);
    const reply = await send({ type: 'resolve', files: [] });
    if (!reply.ok || !reply.rows || !reply.downloadPlan?.version) throw new Error('Missing rows or plan');
    return { rowIds: reply.rows.map(({ id }) => id), planVersion: reply.downloadPlan.version };
  }
  return { page, popup, data, send, resolve, restart };
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('worker row recovery', () => {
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
      secrets: [{ key: 'aria2', value: 'changed' }] }, popup);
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
    const { resolve, restart, send } = await worker('/ui/' + provider + '/share');
    const original = { ...file('one'), meta: { stoken: 'old', share_fid_token: 'old-ticket', pwd_id: 'share' } };
    const { rowIds } = await resolve(result(original), result(file('two')));
    await restart();
    vi.mocked(loadProjection).mockResolvedValueOnce({
      files: [{ ...file('one'), meta: { shareFidToken: 'fresh-ticket' } }], share: { stoken: 'fresh' }, storage: {},
    });
    vi.mocked(resolveProvider).mockResolvedValueOnce([result(file('one')), result(file('two'))]);
    expect(await send({ type: 'copy_direct', rowIds })).toMatchObject({ ok: true });
    expect(vi.mocked(loadProjection).mock.lastCall![4]).toEqual(['one', 'two']);
    const args = vi.mocked(resolveProvider).mock.lastCall!;
    expect(args[2].share.pwd_id).toBe('share');
    expect(args[3][0].meta).toMatchObject({ stoken: 'fresh', share_fid_token: 'fresh-ticket' });
  });

  it('reports overflow instead of falling back to a partial DOM selection', async () => {
    const { send } = await worker();
    vi.mocked(loadProjection).mockResolvedValueOnce({ files: [], storage: {}, share: {}, selectionOverflow: true });
    expect(await send({ type: 'resolve', files: [file('partial')] })).toMatchObject({ ok: false, error: expect.stringContaining('256') });
    expect(resolveProvider).not.toHaveBeenCalled();
  });
});
