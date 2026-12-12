// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectPage } from '../../src/bridge/project';
import { observeRoutes } from '../../src/content/lifecycle';
import { watchOnce, watchPersistent } from '../../src/content/observer';
import { domSelection, mountToolbar } from '../../src/content/toolbar';
import type { PageMessage, ReplyData } from '../../src/shared/messages';
import { detectRoute, safeUrl } from '../../src/shared/routes';
import { contentSender } from '../../src/worker/sender';
import { resolveProvider, selections } from '../../src/worker/provider';

const fixture = (path: string) => history.replaceState({}, '', path);
const flush = () => new Promise<void>((done) => setTimeout(done, 0));
function inspectShadow() {
  const original = HTMLElement.prototype.attachShadow;
  let shadow!: ShadowRoot;
  vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement, init) {
    shadow = original.call(this, init);
    return shadow;
  });
  return () => shadow;
}
beforeEach(() => { document.body.replaceChildren(); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'execCommand');
});

function mountTestToolbar(send: (message: PageMessage) => Promise<ReplyData>, path = '/ui/mockdrive/home') {
  fixture(path);
  const readShadow = inspectShadow();
  const mount = document.body.appendChild(document.createElement('div'));
  const unmount = mountToolbar(mount, detectRoute(location.href)!, send);
  const shadow = readShadow();
  const dialog = shadow.querySelector('dialog')!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  return {
    mount, unmount, dialog, shadow,
    status: () => shadow.querySelector('.status')?.textContent,
    click<T extends HTMLInputElement | HTMLButtonElement = HTMLButtonElement>(selector: string) {
      const control = shadow.querySelector<T>(selector)!;
      control.click();
      return control;
    },
    button(label: string, scope?: string) {
      const parent = scope ? shadow.querySelector(scope)! : shadow;
      const button = [...parent.querySelectorAll('button')].find((item) => item.textContent === label);
      if (!button) throw new Error('Missing button ' + label);
      return button;
    },
  };
}

describe('drive route and scoped observers', () => {
  it('allows only exact classroom and live provider origins and explicit routes', () => {
    expect(detectRoute('http://127.0.0.1:123/ui/uc/share')).toMatchObject({ provider: 'uc', mode: 'share' });
    expect(detectRoute('http://localhost:123/ui/uc/share')).toBeNull();
    expect(detectRoute('http://127.0.0.1:123/ui/other/share')).toBeNull();
    expect(detectRoute('https://www.alipan.com/drive/folder/id', 'live')).toMatchObject({ provider: 'aliyun', mode: 'home' });
    expect(detectRoute('https://pan.quark.cn.evil.example/list', 'live')).toBeNull();
    expect(detectRoute('https://pan.quark.cn:9999/list', 'live')).toBeNull();
    expect(detectRoute('https://pan.quark.cn/listing', 'live')).toBeNull();
  });

  it('waits for the settled boolean result and disconnects after the first success', async () => {
    const parent = document.createElement('main');
    document.body.append(parent, document.createElement('span'));
    let finish!: (result: boolean) => void;
    const wait = new Promise<boolean>((resolve) => { finish = resolve; });
    const callback = vi.fn().mockReturnValueOnce(wait).mockResolvedValueOnce(true);
    const stop = watchOnce(parent, 'span', callback);
    parent.append(document.createElement('span'));
    await flush();
    expect(callback).toHaveBeenCalledTimes(1);
    parent.append(document.createElement('span'));
    await flush();
    expect(callback).toHaveBeenCalledTimes(1);
    finish(false);
    await flush();
    expect(callback).toHaveBeenCalledTimes(2);
    parent.append(document.createElement('span'));
    await flush();
    expect(callback).toHaveBeenCalledTimes(2);
    stop();
  });

  it('deduplicates persistent elements, respects scope and aborts on disposal', async () => {
    const area = document.createElement('main');
    const first = area.appendChild(document.createElement('button'));
    document.body.append(area, document.createElement('button'));
    const visit = vi.fn();
    const stop = watchPersistent(area, 'button', visit, { attributes: true });
    await flush();
    first.setAttribute('aria-pressed', 'true');
    area.append(document.createElement('button'));
    await flush();
    expect(visit).toHaveBeenCalledTimes(2);
    const signal: AbortSignal = visit.mock.calls[0][1];
    stop();
    expect(signal.aborted).toBe(true);
    area.append(document.createElement('button'));
    await flush();
    expect(visit).toHaveBeenCalledTimes(2);
  });

  it('mounts after a delay, disposes on SPA navigation, and remounts on replacement', async () => {
    fixture('/ui/mockdrive/home');
    const disposals = vi.fn();
    const mount = vi.fn(() => disposals);
    const stop = observeRoutes(window, mount);
    try {
      expect(mount).not.toHaveBeenCalled();
      const anchor = document.createElement('div');
      anchor.dataset.linkswiftMount = '';
      document.body.append(anchor);
      await flush();
      expect(mount).toHaveBeenCalledWith(anchor, expect.objectContaining({ mode: 'home' }));
      fixture('/ui/mockdrive/share');
      window.dispatchEvent(new PopStateEvent('popstate'));
      const next = anchor.cloneNode() as HTMLElement;
      anchor.replaceWith(next);
      await flush();
      expect(disposals).toHaveBeenCalledTimes(1);
      expect(mount).toHaveBeenLastCalledWith(next, expect.objectContaining({ mode: 'share' }));
      const replacement = next.cloneNode() as HTMLElement;
      next.replaceWith(replacement);
      await flush();
      expect(mount).toHaveBeenLastCalledWith(replacement, expect.objectContaining({ mode: 'share' }));
    } finally {
      stop();
    }
    expect(disposals).toHaveBeenCalledTimes(3);
  });
});

describe('read-only projection and Shadow DOM safety', () => {
  const malicious = '<img src=x onerror=window.__xss=1>';
  it('resolves mcloud with its HttpOnly cookie when the sender retains the pre-pushState URL', async () => {
    fixture('/ui/aliyun/home');
    const url = location.href;
    history.pushState(null, '', '/ui/mcloud/home');
    const sender = {
      id: 'extension', frameId: 0, origin: location.origin, url, tab: { id: 1, url: location.href },
    } as chrome.runtime.MessageSender;
    const list = document.body.appendChild(document.createElement('section'));
    list.dataset.fixtureSelection = '';
    const file = { id: 'one', name: '一字节.bin', meta: { contentID: 'one' } };
    Object.assign(list, { __vue__: { selection: [file] } });
    const route = contentSender(sender, 'extension')!;
    const options = { href: route.page.href, provider: route.provider, classroom: true, selection: true };
    expect(projectPage({ ...options, href: url })).toBeNull();
    const projection = projectPage(options)!;
    expect(projection.files).toEqual([file]);
    expect(route.provider).toBe('mcloud');
    vi.stubGlobal('chrome', {
      storage: { session: { get: async () => ({}) } },
      cookies: {
        getAllCookieStores: async () => [{ id: '0', tabIds: [1] }],
        getAll: async () => [{
          name: 'authorization', value: 'fixture-mcloud', httpOnly: true,
          domain: location.hostname, hostOnly: true, path: '/', secure: false,
        }],
      },
    });
    const download = location.origin + '/files/one';
    const replay = vi.fn<typeof fetch>(async () => Response.json({ success: true, data: { url: download } }));
    const [result] = await resolveProvider(route, 1, projection, selections(projection.files), replay);
    expect(result.source?.url).toBe(download);
    const [target, request] = replay.mock.calls[0];
    expect(String(target)).toBe(location.origin + '/replay/mcloud/hcy/file/getDownloadUrl');
    expect(new Headers(request?.headers).get('Authorization')).toBe('fixture-mcloud');
    expect(request?.body).toBe(JSON.stringify({ fileId: 'one' }));

    history.pushState(null, '', '/ui/quark/home');
    expect(projectPage(options)).toBeNull();
  });

  it('accepts a sender URL without the hash and rejects pathname or query changes', () => {
    fixture('/list#/list/all');
    const params = { href: location.origin + '/list', provider: 'quark', classroom: false, selection: true } as const;
    expect(projectPage(params)).not.toBeNull();

    fixture('/list/other#/list/all');
    expect(projectPage(params)).toBeNull();
    fixture('/list?view=other#/list/all');
    expect(projectPage(params)).toBeNull();
  });

  it('projects only allowlisted fields from React and factStat and ignores navigation races', () => {
    fixture('/s/example');
    const list = document.createElement('div');
    list.className = 'file-list';
    Object.assign(list, {
      __reactProps$fixture: {
        list: [{ fid: 'file', file_name: malicious, extra: 'secret', share_fid_token: 'ticket', file: true },
          { fid: 'unselected', file_name: 'unused' }],
        selectedRowKeys: ['file'],
        stoken: 'shareToken',
      },
    });
    document.body.append(list);
    Object.assign(window, { factStat: { ut: { baseParams: { pwd_id: 'projected', secret: 'never' } } } });
    const params = { href: location.href, provider: 'uc', classroom: false, selection: true } as const;
    const projection = projectPage(params);
    expect(projection).toEqual({
      files: [{ id: 'file', name: malicious, size: undefined, folder: false, meta: { stoken: 'shareToken', share_fid_token: 'ticket' } }],
      storage: {},
      share: { stoken: 'shareToken', pwd_id: 'projected' },
    });
    expect(projectPage({ ...params, href: location.origin + '/different' })).toBeNull();
    expect(window).not.toHaveProperty('SL');
    Reflect.deleteProperty(window, 'factStat');
  });

  it('renders names and errors literally in a minimal closed batch dialog', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [
        { id: 'opaque-row', name: malicious, relativePath: 'Folder/Subdir' },
        { id: 'other', name: 'second.txt', error: 'NOT_FOUND' },
      ] })
      .mockResolvedValueOnce({ ok: false, error: malicious });
    const view = mountTestToolbar(send);
    const item = document.createElement('div');
    item.dataset.fileId = 'selected';
    item.dataset.fileName = malicious;
    item.setAttribute('aria-selected', 'true');
    document.body.append(item);
    expect(domSelection(document)).toMatchObject([{ id: 'selected', name: malicious }]);

    view.click('button.primary');
    expect(view.status()).toBe('正在解析选中文件…');
    expect(view.dialog.open).toBe(false);
    await flush();
    expect(view.dialog.open).toBe(true);
    expect(view.dialog.querySelector('h2')?.textContent).toBe('批量下载（2 个文件）');
    expect(view.dialog.querySelectorAll('.batch-bar button')).toHaveLength(1);
    expect(view.dialog.querySelector('select, input:not([type=checkbox]), .engine-guide, .directory-control')).toBeNull();
    expect(view.dialog.textContent).not.toMatch(/CLI|测试连接|导出凭据|复制备用地址/);
    const row = view.dialog.querySelector('[data-row="opaque-row"]');
    expect(row?.querySelector('.file-label')?.textContent).toBe(malicious + 'Folder/Subdir');
    expect(view.dialog.querySelectorAll('li input[type=checkbox]')).toHaveLength(1);
    view.click('[data-action="download-all"]');
    await flush();
    expect(view.status()).toBe(malicious);
    expect(view.shadow.querySelector('img')).toBeNull();
    expect(row?.querySelector('a')).toBeNull();
    expect(view.shadow.querySelector('style')!.textContent).toContain('prefers-color-scheme: dark');
    expect(view.mount.querySelector('linkswift-toolbar')?.shadowRoot).toBeNull();
    view.unmount();
    expect(view.mount.children).toHaveLength(0);
  });

  it.each([true, false])('copies a row command or selects the manual fallback (clipboard %s)', async (allowed) => {
    const command = 'curl --output file https://example.org/file';
    const writeText = vi.fn(async () => { if (!allowed) throw new Error('denied'); });
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'row', name: 'file' }, { id: 'bad', name: 'bad', error: 'FOLDER' }] })
      .mockResolvedValueOnce({ ok: true, copy: command });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.dialog.querySelectorAll('[data-action="copy-cli"]')).toHaveLength(1);
    view.button('复制命令').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'copy_cli', rowId: 'row' });
    expect(writeText).toHaveBeenCalledWith(command);
    if (allowed) expect(view.status()).toContain('已复制下载命令');
    else {
      const manual = view.dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="下载命令"]')!;
      expect(manual.value).toBe(command);
      expect(manual.selectionEnd).toBe(command.length);
      expect(manual.hidden).toBe(false);
    }
    view.unmount();
  });

  it('ignores a late resolution after stop and keeps the first batch usable', async () => {
    const later = Promise.withResolvers<ReplyData>();
    const plan = { mode: 'engine', target: 'engine' } as const;
    const send = vi.fn(async (message: PageMessage): Promise<ReplyData> => {
      if (message.type === 'resolve') return { ok: true, rows: [{ id: 'a', name: 'a' }],
        progress: { id: 'pending', offset: 1, total: 2, delay: 0 }, downloadPlan: plan };
      if (message.type === 'resolve.next') return later.promise;
      if (message.type === 'resolve.stop') return { ok: true };
      return { ok: true, download: { plan, failed: [] } };
    });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'resolve.next', id: 'pending', offset: 1 }));
    view.button('停止解析').click();
    expect(send).toHaveBeenCalledWith({ type: 'resolve.stop', id: 'pending' });
    later.resolve({ ok: true, rows: [{ id: 'b', name: 'b' }] });
    await flush();
    expect(view.dialog.querySelectorAll('li')).toHaveLength(1);
    view.click('[data-action=download-all]');
    await flush();
    expect(send).toHaveBeenCalledWith({ type: 'download', rowIds: ['a'] });
    view.unmount();
  });

  it('cancels a sensitive mixed batch before writing or showing a manual fallback', async () => {
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const plan = { mode: 'auto', target: 'copy' } as const;
    const send = vi.fn(async (message: PageMessage): Promise<ReplyData> => message.type === 'resolve'
      ? { ok: true, rows: [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }], downloadPlan: plan }
      : { ok: true, download: { plan, failed: [], links: { sensitive: true, requiresHeaders: false } } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('[data-action=download-all]');
    await flush();
    expect(view.status()).toContain('访问令牌');
    view.button('取消').click();
    expect(view.dialog.querySelector('textarea')?.value).toBe('');
    expect(writeText).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('combines all expanded folder batches before copying the links', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const plan = { mode: 'auto', target: 'copy', version: 'copy' } as const;
    const rows = Array.from({ length: 1001 }, (_, i) => ({ id: String(i), name: String(i) }));
    const send = vi.fn(async (message: PageMessage): Promise<ReplyData> => {
      if (message.type === 'resolve') return { ok: true, downloadPlan: plan, rows };
      if (message.type !== 'download') throw new Error('Unexpected action');
      const links = { copy: message.rowIds.join('\n'), requiresHeaders: false };
      return { ok: true, download: { plan, failed: [], links } };
    });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('[data-action=download-all]');
    await flush();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.lastCall![0]).toMatchObject({ rowIds: ['1000'], planVersion: 'copy' });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(rows.map((row) => row.id).join('\n'));
    view.unmount();
  });

  it('lists recovered Aliyun copies with cleanup controls only', async () => {
    const tempSaved = { driveId: 'drive', fileId: 'saved', name: 'copy.txt', folderName: 'LinkSwift转存' } as const;
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'one', name: 'copy.txt', cleanupOnly: true, tempSaved }] })
      .mockResolvedValueOnce({ ok: true });
    const view = mountTestToolbar(send, '/s/fixtureShare');
    view.button('待清理副本').click();
    await flush();
    expect(send).toHaveBeenCalledWith({ type: 'pending_cleanup' });
    expect(view.dialog.querySelector('li input, [data-action=copy-cli]')).toBeNull();
    view.button('清理临时转存').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'cleanup_temp_save', rowId: 'one' });
    expect(view.dialog.querySelector('li')).toBeNull();
    view.unmount();
  });

  it('updates a stale plan and waits for a new click before sending to the new target', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, downloadPlan: { version: 'old', mode: 'browser', target: 'browser' },
        rows: [{ id: 'one', name: 'one' }, { id: 'two', name: 'two' }] })
      .mockResolvedValueOnce({ ok: false, error: '目标变更', downloadPlan: { version: 'new', mode: 'auto', target: 'motrix' } })
      .mockResolvedValueOnce({ ok: true, download: { plan: { version: 'new', mode: 'auto', target: 'motrix' }, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('[data-action=download-all]');
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.lastCall![0]).toMatchObject({ type: 'download', planVersion: 'old' });
    view.button('全部推送至 Motrix').click();
    expect(send.mock.lastCall![0]).toMatchObject({ type: 'download', planVersion: 'new' });
    await flush();
    view.unmount();
  });

  it('starts a single download directly after resolution and shows only queue feedback', async () => {
    const resolution = Promise.withResolvers<ReplyData>();
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockReturnValueOnce(resolution.promise)
      .mockResolvedValueOnce({ ok: true, download: { plan: { mode: 'auto', target: 'engine' }, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    expect(view.status()).toBe('正在解析选中文件…');
    expect(view.dialog.open).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'resolve', files: [] });
    resolution.resolve({ ok: true, rows: [{ id: 'one', name: 'one.txt' }] });
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'download', rowIds: ['one'] });
    expect(view.status()).toBe('已加入下载队列：one.txt');
    expect(view.dialog.open).toBe(false);
    view.unmount();
  });

  it.each([
    [{ ok: false, error: '请至少选择一个文件。' }, '请至少选择一个文件。'],
    [{ ok: true, rows: [{ id: 'one', name: 'one.txt', error: 'QUOTA' }] }, 'one.txt：已达网盘配额或频率限制'],
  ] as const)('uses a compact error toast when resolution cannot proceed (%j)', async (reply, status) => {
    const send = vi.fn().mockResolvedValue(reply);
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.status()).toBe(status);
    expect(view.dialog.open).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('offers OAuth for a single locked file without showing a batch dialog', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'one', name: 'one.txt', error: 'AUTH_REQUIRED' }] })
      .mockResolvedValueOnce({ ok: true });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.dialog.open).toBe(false);
    expect(view.status()).toContain('需要登录或重新授权');
    view.button('前往授权').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'oauth.begin' });
    expect(view.button('重新解析')).toBeTruthy();
    view.unmount();
  });

  it.each(['clipboard', 'execCommand', 'retry'] as const)('auto-copies direct links via %s', async (method) => {
    const url = 'https://example.test/file?sig=one';
    const writeText = vi.fn().mockResolvedValue(undefined);
    if (method !== 'clipboard') writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    document.execCommand = vi.fn(() => method === 'execCommand');
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'one', name: 'one.txt' }] })
      .mockResolvedValueOnce({ ok: true, download: {
        plan: { mode: 'auto', target: 'copy' }, failed: [], links: { copy: url, requiresHeaders: true },
      } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.dialog.open).toBe(false);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
    if (method === 'clipboard') expect(document.execCommand).not.toHaveBeenCalled();
    else expect(document.execCommand).toHaveBeenCalledExactlyOnceWith('copy');
    if (method === 'retry') {
      expect(view.status()).toContain('无法写入剪贴板');
      view.button('复制直链').click();
      await flush();
      expect(writeText).toHaveBeenCalledTimes(2);
    }
    const prefix = method === 'retry' ? '已复制' : '已自动复制';
    expect(view.status()).toBe(prefix + '下载链接：one.txt（下载需要额外请求头或 Cookie）');
    expect(send).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('offers cached copy, retry and Settings after a direct push fails', async () => {
    const url = 'https://example.test/file';
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const plan = { mode: 'auto', target: 'motrix' } as const;
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'one', name: 'one.txt' }] })
      .mockResolvedValueOnce({ ok: true, download: {
        plan, failed: [{ id: 'one', error: '连接超时。' }], links: { copy: url, requiresHeaders: false },
      } })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, download: { plan, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.dialog.open).toBe(false);
    expect(view.status()).toBe('连接超时。');
    expect([...view.shadow.querySelectorAll('.feedback .actions button')].map((button) => button.textContent))
      .toEqual(['复制直链', '重试', '打开设置', '复制命令']);
    expect(writeText).not.toHaveBeenCalled();
    view.button('打开设置', '.feedback').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'open_settings' });
    view.button('重试').click();
    await flush();
    expect(view.status()).toBe('已推送至 Motrix：one.txt');

    // A later failure can be copied directly from the toast with no further IPC.
    send.mockResolvedValueOnce({ ok: true, rows: [{ id: 'two', name: 'two.txt' }] })
      .mockResolvedValueOnce({ ok: true, download: {
        plan, failed: [{ id: 'two', error: '请求被拒绝。' }], links: { copy: url, requiresHeaders: false },
      } });
    view.click('button.primary');
    await flush();
    view.button('复制直链').click();
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
    expect(send).toHaveBeenCalledTimes(6);
    view.unmount();
  });

  it('shows compact browser confirmation and starts the single file only after confirmation', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'one', name: 'one.txt', requiredHeaders: ['cookie'] }] })
      .mockResolvedValueOnce({ ok: false, needsConfirmation: true, error: '需要隔离的 Cookie' })
      .mockResolvedValueOnce({ ok: true, download: { plan: { mode: 'browser', target: 'browser' }, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.dialog.open).toBe(false);
    expect(view.status()).toBe('需要隔离的 Cookie');
    expect(view.button('复制直链')).toBeTruthy();
    expect(view.button('打开设置', '.feedback')).toBeTruthy();
    view.button('仍尝试浏览器下载').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'download', rowIds: ['one'], forceBrowserDownload: true });
    expect(view.status()).toBe('已交给浏览器下载：one.txt');
    view.unmount();
  });

  it('uses Select All, reports partial batch failures and retries only eligible checked files', async () => {
    const pending = Promise.withResolvers<ReplyData>();
    const plan = { mode: 'engine', target: 'engine' } as const;
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, downloadPlan: plan, rows: [
        { id: 'one', name: 'one.txt' },
        { id: 'locked', name: 'locked.txt', error: 'AUTH_REQUIRED' },
        { id: 'two', name: 'two.txt' },
      ] })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, download: { plan, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.button('前往授权')).toBeTruthy();
    view.click('[data-row=one] input');
    expect(view.shadow.querySelector<HTMLInputElement>('.batch-bar input')?.indeterminate).toBe(true);
    view.click('.batch-bar input');
    const primary = view.click('[data-action=download-all]');
    expect(primary.disabled).toBe(true);
    expect(send).toHaveBeenLastCalledWith({ type: 'download', rowIds: ['one', 'two'] });
    pending.resolve({ ok: true, download: {
      plan, failed: [{ id: 'two', error: '引擎暂不可用。' }], links: { copy: 'https://example.test/two', requiresHeaders: false },
    } });
    await flush();
    expect(view.status()).toContain('1 个失败。 引擎暂不可用。');
    expect(view.dialog.querySelector<HTMLInputElement>('[data-row=one] input')?.disabled).toBe(true);
    view.button('复制所选直链').click();
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('https://example.test/two');
    primary.click();
    await flush();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith({ type: 'download', rowIds: ['two'] });
    expect(primary.disabled).toBe(true);
    view.unmount();
  });

  it.each(['clipboard', 'execCommand'])('copies the selected batch links together via %s', async (method) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    if (method === 'execCommand') writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const plan = { mode: 'auto', target: 'copy' } as const;
    const links = { copy: 'https://example.test/one\nhttps://example.test/three', requiresHeaders: false };
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, downloadPlan: plan,
        rows: ['one', 'two', 'three'].map((id) => ({ id, name: id + '.txt' })) })
      .mockResolvedValueOnce({ ok: true, download: { plan, failed: [], links } });
    const view = mountTestToolbar(send);
    document.execCommand = vi.fn(() => {
      const input = view.dialog.querySelector('textarea[style]');
      expect(input).toBeInstanceOf(HTMLTextAreaElement);
      expect(input).toHaveProperty('value', links.copy);
      return true;
    });
    view.click('button.primary');
    await flush();
    view.click('[data-row=two] input');
    view.button('批量复制直链').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'download', rowIds: ['one', 'three'] });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(links.copy);
    expect(document.execCommand).toHaveBeenCalledTimes(method === 'execCommand' ? 1 : 0);
    expect(view.dialog.querySelector('textarea[style]')).toBeNull();
    expect(view.status()).toBe('已自动复制下载链接：2 个文件');
    view.unmount();
  });

  it('asks the user to refresh if the download context has been invalidated', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Extension context invalidated.'));
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(view.status()).toBe('扩展已更新或重新加载，请刷新当前网盘页面后再试。');
    expect(view.dialog.open).toBe(false);
    view.unmount();
  });

  it.each([false, true])('transfers the selected Aliyun share and handles folder expansion %s', async (expands) => {
    const item = { id: 'row', name: 'file.txt', relativePath: 'Folder/Subdir' };
    const saved = { ...item, tempSaved: {
      driveId: 'drive', fileId: 'copy', name: 'file.txt', folderName: 'LinkSwift转存' as const,
    } };
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ ...item, error: 'SHARE_SAVE_REQUIRED' }] })
      .mockResolvedValueOnce({ ok: true, rows: expands ? [saved, { ...saved, id: 'two' }] : [saved] })
      .mockResolvedValueOnce({ ok: true, download: { plan: { mode: 'auto', target: 'engine' }, failed: [] } })
      .mockResolvedValueOnce({ ok: true });
    const view = mountTestToolbar(send, '/s/fixtureShare?case=share-blocked');
    view.click('button.primary');
    await flush();
    expect(view.dialog.open).toBe(false);
    view.button('转存并下载').click();
    await flush();
    expect(send.mock.calls[1]).toEqual([{ type: 'saveShareToDrive', rowId: 'row' }]);
    expect(view.dialog.open).toBe(expands);
    if (expands) {
      expect(view.dialog.querySelector('h2')?.textContent).toBe('批量下载（2 个文件）');
      expect(view.dialog.querySelector('li[data-row]')?.textContent).toContain('Folder/Subdir');
      expect(view.button('清理全部临时转存')).toBeTruthy();
      expect(send).toHaveBeenCalledTimes(2);
    } else {
      expect(send).toHaveBeenLastCalledWith({ type: 'download', rowIds: ['row'] });
      view.button('清理临时转存').click();
      await flush();
      expect(send).toHaveBeenLastCalledWith({ type: 'cleanup_temp_save', rowId: 'row' });
      expect(view.status()).toBe('转存副本已移至回收站。');
    }
    view.unmount();
  });

  it('validates schemes and rejects URL credentials', () => {
    for (const value of ['javascript:alert(1)', 'data:image/svg+xml,test', 'file:///tmp/x', 'https://user:secret@site.test/', 'https://site.test/\r\n']) {
      expect(safeUrl(value)).toBeNull();
    }
    expect(safeUrl('https://site.test/stream')?.hostname).toBe('site.test');
  });
});

describe('OAuth callback feedback', () => {
  it.each([true, false])('shows validation and messaging errors (rejected %s)', async (rejected) => {
    fixture('/oauth/callback#access_token=private');
    vi.resetModules();
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'classroom');
    const sendMessage = rejected ? vi.fn().mockRejectedValue(new Error('private')) :
      vi.fn().mockResolvedValue({ ok: false, error: '授权校验失败' });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    await import('../../src/content/index');
    await flush();
    const notice = document.querySelector('[role=alert]')?.textContent;
    expect(notice).toContain(rejected ? '无法联系扩展' : '授权校验失败');
    expect(notice).not.toContain('private');
  });
});
