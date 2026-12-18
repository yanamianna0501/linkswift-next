// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectPage } from '../../src/bridge/project';
import { observeRoutes } from '../../src/content/lifecycle';
import { watchOnce } from '../../src/content/observer';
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
  dialog.close = () => {
    if (!dialog.open) return;
    dialog.open = false;
    setTimeout(() => dialog.dispatchEvent(new Event('close')), 0);
  };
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
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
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

  it('coalesces pre-mount changes and finds a :has() ancestor without rescanning the document', async () => {
    const route = detectRoute('https://pan.baidu.com/disk/home', 'live')!;
    document.body.innerHTML = '<div class="frame-main"><div><div><div><div id="anchor"><i></i></div></div></div></div></div>';
    const anchor = document.getElementById('anchor')!;
    const child = anchor.firstElementChild!;
    const scan = vi.spyOn(document, 'querySelector');
    const scanAll = vi.spyOn(document, 'querySelectorAll');
    const matches = vi.spyOn(child, 'matches');
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
    const mount = vi.fn(() => true);
    const stop = watchOnce(document, route.mount, mount, { attributeFilter: ['class'] });
    try {
      for (let i = 0; i < 100; i++) {
        child.setAttribute('aria-label', String(i));
        await Promise.resolve();
      }
      expect(frames).toHaveLength(0);
      for (let i = 0; i < 100; i++) {
        child.className = 'unrelated-' + i;
        await Promise.resolve();
      }
      expect(frames).toHaveLength(1);
      frames.shift()!(0);
      expect(matches).toHaveBeenCalledOnce();
      expect(mount).not.toHaveBeenCalled();
      child.className = 'g-dropdown-button g-new-create';
      await Promise.resolve();
      frames.shift()!(16);
      await flush();
      expect(mount).toHaveBeenCalledWith(anchor, expect.any(AbortSignal));
      expect(scan).toHaveBeenCalledOnce();
      expect(scanAll).not.toHaveBeenCalled();
    } finally { stop(); }
  });

  it('observes only classroom mount attributes and finds a late mount marker', async () => {
    fixture('/ui/mockdrive/home');
    const anchor = document.body.appendChild(document.createElement('div'));
    const mount = vi.fn(() => vi.fn());
    const scans = vi.spyOn(document, 'querySelector');
    const matches = vi.spyOn(anchor, 'matches');
    const stop = observeRoutes(window, mount);
    try {
      for (let i = 0; i < 120; i++) {
        anchor.className = 'progress-' + i;
        anchor.id = String(i);
        anchor.dataset.status = String(i);
        await Promise.resolve();
      }
      await new Promise(requestAnimationFrame);
      expect(matches).not.toHaveBeenCalled();
      anchor.dataset.linkswiftMount = '';
      await vi.waitFor(() => expect(mount).toHaveBeenCalledOnce());
      expect(scans).toHaveBeenCalledOnce();
    } finally { stop(); }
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
      await vi.waitFor(() => expect(mount).toHaveBeenCalledWith(anchor, expect.objectContaining({ mode: 'home' })));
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
      selectionCount: 1, selectionErrors: [],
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
    expect(send).toHaveBeenCalledWith({ type: 'download', selectionId: expect.any(String), rowIds: ['a'] });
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
    expect(send).toHaveBeenLastCalledWith({ type: 'download', selectionId: expect.any(String), rowIds: ['one'] });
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
    expect(send).toHaveBeenLastCalledWith({ type: 'download', selectionId: expect.any(String), rowIds: ['one'], forceBrowserDownload: true });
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
    expect(send).toHaveBeenLastCalledWith({ type: 'download', selectionId: expect.any(String), rowIds: ['one', 'two'] });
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
    expect(send).toHaveBeenLastCalledWith({ type: 'download', selectionId: expect.any(String), rowIds: ['two'] });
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
    expect(send).toHaveBeenLastCalledWith({ type: 'download', selectionId: expect.any(String), rowIds: ['one', 'three'] });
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
      expect(send).toHaveBeenLastCalledWith({ type: 'download', selectionId: expect.any(String), rowIds: ['row'] });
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

describe('toolbar submission and recovery', () => {
  const engine = { mode: 'engine', target: 'engine' } as const;
  const rows = (length: number) => Array.from({ length }, (_, i) => ({ id: 'row' + i, name: i + '.txt' }));

  it('keeps the new loading status when Chromium delivers the old authorization dialog close', async () => {
    const pending = Promise.withResolvers<ReplyData>();
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [...rows(1), { id: 'locked', name: 'locked', error: 'AUTH_REQUIRED' }] })
      .mockResolvedValueOnce({ ok: true })
      .mockReturnValueOnce(pending.promise);
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.button('前往授权').click();
    await flush();
    const closed = vi.fn();
    view.dialog.addEventListener('close', closed);
    view.button('重新解析').click();
    expect(view.dialog.open).toBe(false);
    expect(closed).not.toHaveBeenCalled();
    await flush();
    expect(closed).toHaveBeenCalledOnce();
    expect(view.shadow.querySelector('.feedback:not([hidden]) [role=status][data-loading]')?.textContent)
      .toBe('正在解析选中文件…');
    pending.resolve({ ok: true, rows: rows(2) });
    await flush();
    expect(view.dialog.open).toBe(true);
    expect(view.dialog.querySelectorAll('li')).toHaveLength(2);
    view.unmount();
  });

  it('reports invalid selections without starting the surviving file automatically', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>().mockResolvedValue({
      ok: true, rows: rows(1), selectionCount: 2, selectionErrors: [{ index: 1, field: 'name' }],
    });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(view.status()).toContain('所选 2 项中，1 项解析失败。第 2 项文件名无效');
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 1 / 1');
    view.unmount();
  });

  it('preserves row controls and focus through select-all, failures and retries', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: rows(125), downloadPlan: engine })
      .mockResolvedValueOnce({ ok: true, download: { plan: engine, failed: [{ id: 'row3', error: '暂不可用' }] } })
      .mockResolvedValueOnce({ ok: true, download: { plan: engine, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    const buttons = () => [...view.dialog.querySelectorAll<HTMLButtonElement>('[data-action=copy-cli]')];
    const original = buttons();
    expect(original).toHaveLength(125);
    original[3].focus();
    view.click('.batch-bar input');
    expect(view.shadow.activeElement).toBe(original[3]);
    expect(view.dialog.querySelectorAll('li input:checked')).toHaveLength(0);
    view.click('.batch-bar input');
    expect(buttons().every((btn, i) => btn === original[i])).toBe(true);
    view.click('[data-action=download-all]');
    await flush();
    expect(buttons().every((btn, i) => btn === original[i])).toBe(true);
    expect(view.dialog.querySelectorAll('[data-row=row3] button')).toHaveLength(2);
    view.click('[data-action=download-all]');
    await flush();
    expect(view.dialog.querySelectorAll('[data-row=row3] button')).toHaveLength(1);
    expect(buttons().every((btn, i) => btn === original[i])).toBe(true);
    expect(original[3].disabled).toBe(false);
    view.unmount();
  });

  it('requires confirmation before resubmitting an ambiguous external download', async () => {
    const plan = { mode: 'auto', target: 'aria2' } as const;
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: rows(2), downloadPlan: plan })
      .mockResolvedValueOnce({ ok: true, download: { plan, failed: [
        { id: 'row1', error: '请检查下载器队列', ambiguous: true },
      ] } })
      .mockResolvedValueOnce({ ok: true, download: { plan, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('[data-action=download-all]');
    await flush();
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 0 / 1');
    view.click('[data-row=row1] input');
    view.click('[data-action=download-all]');
    await flush();
    expect(view.status()).toContain('避免重复下载');
    expect(send).toHaveBeenCalledTimes(2);
    view.button('已确认任务不存在，重试').click();
    await flush();
    expect(send.mock.lastCall![0]).toMatchObject({ type: 'download', rowIds: ['row1'] });
    view.unmount();
  });

  it('carries the entire earlier selection into the next 1,000-item script chunk', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const selected = rows(1001);
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: selected })
      .mockResolvedValueOnce({ ok: true, copy: 'first' })
      .mockResolvedValueOnce({ ok: true, copy: 'last' });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('.scripts summary');
    view.click('[data-format=bash]');
    await flush();
    expect(send.mock.lastCall![0]).toEqual({ type: 'cli.batchExport', format: 'bash', rowIds: ['row1000'],
      previousRowIds: selected.slice(0, 1000).map(row => row.id) });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('firstlast');
    view.unmount();
  });

  it('continues after row errors across 1,000-row groups and confirms only structured duplicates', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: rows(1002), downloadPlan: engine })
      .mockResolvedValueOnce({ ok: true, download: { plan: engine, duplicateRowIds: ['row4'],
        failed: [{ id: 'row4', error: 'duplicate' }, { id: 'row5', error: 'offline' }] } })
      .mockResolvedValueOnce({ ok: true, download: { plan: engine, duplicateRowIds: ['row1001'],
        failed: [{ id: 'row1001', error: 'duplicate' }] } })
      .mockResolvedValueOnce({ ok: true, download: { plan: engine, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('[data-action=download-all]');
    await flush();
    const first = send.mock.calls[1][0];
    if (first.type !== 'download') throw new Error('Expected first download group');
    expect(first.rowIds).toHaveLength(1000);
    expect(first.selectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(send).toHaveBeenLastCalledWith({
      type: 'download', rowIds: ['row1000', 'row1001'], selectionId: first.selectionId,
    });
    expect(view.status()).toContain('999 个文件');
    expect(view.status()).toContain('2 个重复任务');
    expect(view.status()).toContain('1 个失败。 offline');
    expect(view.dialog.querySelector('[data-row=row4] .row-result')?.textContent).toContain('重复');
    view.button('确认重复下载').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({
      type: 'download', rowIds: ['row4', 'row1001'], selectionId: first.selectionId, allowDuplicate: true,
    });
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 1 / 1');
    expect(view.dialog.querySelector('[data-row=row5] .row-result')?.textContent).toBe('offline');
    view.unmount();
  });

  it('stops at a global error without losing earlier results or confirming new rows', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: rows(2001), downloadPlan: engine })
      .mockResolvedValueOnce({ ok: true, download: { plan: engine, duplicateRowIds: ['row0'],
        failed: [{ id: 'row0', error: 'duplicate' }] } })
      .mockResolvedValueOnce({ ok: false, error: '全局错误' })
      .mockResolvedValueOnce({ ok: true, download: { plan: engine, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('[data-action=download-all]');
    await flush();
    expect(send).toHaveBeenCalledTimes(3);
    expect(view.status()).toContain('999 个文件');
    expect(view.status()).toContain('全局错误');
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 1002 / 1002');
    view.button('确认重复下载').click();
    await flush();
    expect(send.mock.lastCall![0]).toMatchObject({ type: 'download', rowIds: ['row0'], allowDuplicate: true });
    view.unmount();
  });

  it.each(['copy', 'confirm'])('counts only available browser links after partial failure (%s)', async (choice) => {
    const plan = { mode: 'browser', target: 'browser' } as const;
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: rows(2), downloadPlan: plan })
      .mockResolvedValueOnce({
        ok: false, needsConfirmation: true, error: '需要请求头。', failed: [{ id: 'row0', error: '链接已失效' }],
        linkRowIds: ['row1'], links: { sensitive: true, requiresHeaders: true },
      })
      .mockResolvedValueOnce(choice === 'copy' ? { ok: true, links: { copy: 'https://example.test/1', requiresHeaders: true } }
        : { ok: true, download: { plan, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('[data-action=download-all]');
    await flush();
    expect(view.status()).toContain('可复制 1 个文件，1 个失败');
    expect(view.dialog.querySelector('[data-row=row0][data-failed=true] .row-result')?.textContent).toBe('链接已失效');
    if (choice === 'copy') {
      view.button('复制所选直链').click();
      await flush();
      view.button('确认复制直链').click();
      await flush();
      expect(send).toHaveBeenLastCalledWith({ type: 'copy_direct', rowIds: ['row1'], confirmed: true });
      expect(writeText).toHaveBeenCalledExactlyOnceWith('https://example.test/1');
      expect(view.status()).toContain('已复制下载链接：1 个文件');
    } else {
      view.button('仍尝试浏览器下载').click();
      await flush();
      expect(send.mock.lastCall![0]).toMatchObject({ type: 'download', rowIds: ['row1'], forceBrowserDownload: true });
      expect(view.status()).toContain('已交给浏览器下载：1 个文件');
    }
    expect(view.status()).toContain('1 个失败。 链接已失效');
    view.unmount();
  });

  it('keeps a retryable continuation cursor until the same offset succeeds', async () => {
    const progress = { id: 'retry', offset: 1, total: 2, delay: 0 };
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: rows(1), progress })
      .mockResolvedValueOnce({ ok: false, error: '暂时失败。', retryable: true })
      .mockResolvedValueOnce({ ok: true, rows: rows(2).slice(1) })
      .mockResolvedValue({ ok: true });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await vi.waitFor(() => expect(view.status()).toContain('暂时失败'));
    expect(send).toHaveBeenCalledTimes(2);
    expect(view.dialog.querySelector('.resolution [role=status]')?.textContent).toBe('已暂停 1 / 2');
    view.button('继续解析').click();
    await vi.waitFor(() => expect(view.dialog.querySelectorAll('li')).toHaveLength(2));
    expect(view.shadow.querySelector<HTMLElement>('.feedback')?.hidden).toBe(true);
    expect(send.mock.calls.slice(1)).toEqual([
      [{ type: 'resolve.next', id: 'retry', offset: 1 }],
      [{ type: 'resolve.next', id: 'retry', offset: 1 }],
      [{ type: 'resolve.stop', id: 'retry' }],
    ]);
    view.unmount();
  });
});

describe('mounted DOM budgets', () => {
  it('suspends selector discovery across 100 unrelated attribute changes, then remounts', async () => {
    fixture('/ui/mockdrive/home');
    const anchor = document.body.appendChild(document.createElement('div'));
    anchor.dataset.linkswiftMount = '';
    const unrelated = document.body.appendChild(document.createElement('span'));
    const scans = vi.spyOn(document, 'querySelectorAll');
    const mount = vi.fn((node: Element) => {
      const host = node.appendChild(document.createElement('linkswift-toolbar'));
      return () => host.remove();
    });
    const stop = observeRoutes(window, mount);
    try {
      await flush();
      expect(mount).toHaveBeenCalledOnce();
      scans.mockClear();
      for (let i = 0; i < 100; i++) {
        unrelated.dataset.status = String(i);
        await Promise.resolve();
      }
      expect(scans).not.toHaveBeenCalled();
      anchor.firstElementChild!.remove();
      await flush();
      expect(mount).toHaveBeenCalledTimes(2);
    } finally { stop(); }
  });

  it('appends 1000 rows in 50-row pages without scanning previous controls and frees the dialog on close', async () => {
    const send = vi.fn(async (message: PageMessage): Promise<ReplyData> => {
      if (message.type === 'resolve.stop') return { ok: true };
      const start = message.type === 'resolve.next' ? message.offset : 0;
      const rows = Array.from({ length: 50 }, (_, i) => ({ id: String(start + i), name: String(start + i) }));
      const offset = start + rows.length;
      return { ok: true, rows, progress: offset < 1000 ? { offset, total: 1000, delay: 0, id: 'test' } : undefined };
    });
    const view = mountTestToolbar(send);
    const list = view.dialog.querySelector('ul')!;
    const scan = vi.spyOn(list, 'querySelectorAll');
    const visits = () => scan.mock.results.reduce((sum, call) => sum + (call.value as NodeList).length, 0);
    const trigger = view.click('button.primary');
    await vi.waitFor(() => expect(list.childElementCount).toBe(1000), { timeout: 4000 });
    expect(visits()).toBe(0);
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 1000 / 1000');
    scan.mockClear();
    const check = list.firstElementChild!.querySelector('input')!;
    check.focus();
    check.click();
    expect(view.shadow.activeElement).toBe(check);
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 999 / 1000');
    expect(visits()).toBe(0);
    view.dialog.close();
    await flush();
    expect(list.childElementCount).toBe(0);
    expect(view.shadow.activeElement).toBe(trigger);
    view.unmount();
  });

  it('retries the same offset after response loss and applies Select All to incoming pages', async () => {
    const progress = { offset: 1, total: 2, delay: 0, id: 'batch' };
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'one', name: 'one' }], progress })
      .mockRejectedValueOnce(new Error('lost reply'))
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 'two', name: 'two' }] })
      .mockResolvedValue({ ok: true });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await vi.waitFor(() => expect(view.button('继续解析')).toBeTruthy());
    view.click('.batch-bar input');
    view.button('继续解析').click();
    await vi.waitFor(() => expect(view.dialog.querySelectorAll('li')).toHaveLength(2));
    expect(send.mock.calls[1]).toEqual(send.mock.calls[2]);
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 0 / 2');
    expect(send).toHaveBeenLastCalledWith({ type: 'resolve.stop', id: 'batch' });
    view.unmount();
  });
});

describe('localized batch tools', () => {
  const files = [
    { id: 'one', name: 'Alpha.MP4', size: '1536', sha256: 'a'.repeat(64), relativePath: 'Series' },
    { id: 'two', name: 'second.mp4', size: '0', expectedHash: { algorithm: 'sha1', value: 'b'.repeat(40) } },
    { id: 'three', name: 'third.zip', size: null },
    { id: 'bad', name: 'missing.zip', error: 'NOT_FOUND' },
  ] as const;

  it('scopes selection, inversion and download to visible eligible rows and preserves hidden checks', async () => {
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [...files] })
      .mockResolvedValueOnce({ ok: true, download: { plan: { mode: 'engine', target: 'engine' }, failed: [] } });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    expect([...view.dialog.querySelectorAll('.extensions button')].map(n => n.textContent)).toEqual(['全部', '.mp4', '.zip']);
    expect(view.dialog.querySelector('[data-row=one]')?.textContent).toContain('1.5 KiB');
    expect(view.dialog.querySelector('[data-row=one] .hash')?.getAttribute('title')).toBe(files[0].sha256);
    expect(view.dialog.querySelector('[data-row=two]')?.textContent).toContain('0 B');
    expect(view.dialog.querySelector('[data-row=two] .hash')?.textContent).toContain('SHA-1');
    const count = () => view.dialog.querySelector('.batch-count')?.textContent;
    view.button('.mp4').click();
    expect(count()).toBe('已选 2 / 2');
    view.click('[data-row=one] input');
    view.button('反选').click();
    expect(count()).toBe('已选 1 / 2');
    const search = view.dialog.querySelector<HTMLTextAreaElement>('[role=searchbox]')!;
    function find(value: string) {
      search.value = value;
      search.dispatchEvent(new Event('input'));
    }
    find('seRIES');
    expect(count()).toBe('已选 1 / 1');
    view.click('[data-action=download-all]');
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'download', rowIds: ['one'], selectionId: expect.any(String) });
    find('not found');
    expect(view.button('反选').disabled).toBe(true);
    expect(view.dialog.querySelector<HTMLElement>('.no-matches')?.hidden).toBe(false);
    find('');
    view.button('全部').click();
    expect(count()).toBe('已选 1 / 2');
    view.button('.zip').click();
    view.click('.batch-bar input');
    view.button('全部').click();
    expect(count()).toBe('已选 0 / 2');
    expect(view.dialog.querySelector('[data-row=bad] input')).toBeNull();
    view.unmount();
  });

  it.each(['aria2c', 'bash', 'powershell'])('gates %s output on confirmation and preserves filtered IDs', async format => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const send = vi.fn(async (message: PageMessage): Promise<ReplyData> => {
      if (message.type === 'resolve') return { ok: true, rows: [...files] };
      if (message.type !== 'cli.batchExport') throw new Error('Unexpected request');
      return message.confirmed ? { ok: true, copy: 'private script' } : { ok: true, sensitive: true };
    });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.button('.zip').click();
    view.click('.scripts summary');
    const selector = '[data-format=' + format + ']';
    view.click(selector);
    await flush();
    const request = { type: 'cli.batchExport', rowIds: ['three'], format };
    expect(send).toHaveBeenLastCalledWith(request);
    expect(view.status()).toContain('访问令牌');
    view.button('取消').click();
    expect(view.dialog.querySelector<HTMLTextAreaElement>('.feedback textarea')?.value).toBe('');
    view.click(selector);
    await flush();
    expect(writeText).not.toHaveBeenCalled();
    view.button('确认复制脚本').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ ...request, confirmed: true });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('private script');
    expect(view.status()).toBe('已复制批量脚本。');
    view.unmount();
  });

  it('creates the script file only after explicit confirmation and releases the object URL', async () => {
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const createObjectURL = vi.fn(() => 'blob:script');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    });
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [...files] })
      .mockResolvedValueOnce({ ok: true, sensitive: true })
      .mockResolvedValueOnce({ ok: true, copy: 'private script' });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.click('.scripts input');
    view.button('PowerShell').click();
    await flush();
    expect(view.status()).toContain('明文保存');
    expect(createObjectURL).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      view.button('确认下载脚本').click();
      await vi.advanceTimersByTimeAsync(1100);
      expect(downloads).toEqual(['linkswift.ps1']);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:script');
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      view.unmount();
    }
  });

  it('uses a manual fallback for scripts and discards stale replies after close', async () => {
    const late = Promise.withResolvers<ReplyData>();
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [...files] })
      .mockResolvedValueOnce({ ok: true, copy: 'safe command' })
      .mockReturnValueOnce(late.promise);
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await flush();
    view.button('Bash').click();
    await flush();
    const manual = view.dialog.querySelector<HTMLTextAreaElement>('.feedback textarea')!;
    expect(manual.value).toBe('safe command');
    expect(manual.hidden).toBe(false);
    view.button('PowerShell').click();
    view.dialog.close();
    late.resolve({ ok: true, copy: 'stale command' });
    await flush();
    expect(manual.value).toBe('');
    view.unmount();
  });

  it.each([{ listingDone: false }, { totalKnown: false }])('handles indeterminate listing %j then switches to exact totals', async flags => {
    const progress = { id: 'cursor', delay: 0, offset: 0, total: 1 };
    const page = Promise.withResolvers<ReplyData>();
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [], progress: { ...progress, ...flags } })
      .mockReturnValueOnce(page.promise)
      .mockResolvedValue({ ok: true });
    const view = mountTestToolbar(send);
    view.click('button.primary');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'resolve.next', id: 'cursor', offset: 0 }));
    const bar = view.dialog.querySelector('progress')!;
    expect(bar.hasAttribute('value')).toBe(false);
    const label = () => view.dialog.querySelector('.resolution span')?.textContent;
    expect(label()).toBe('已解析 0 · 正在列出文件夹…');
    page.resolve({ ok: true, rows: [files[0]], progress: { ...progress, total: 5, offset: 1, delay: 60000 } });
    await flush();
    expect(label()).toBe('已解析 1 / 5');
    expect(bar.value).toBe(1);
    expect(bar.max).toBe(5);
    view.button('暂停解析').click();
    expect(label()).toBe('已暂停 1 / 5');
    view.unmount();
  });

  it('switches an open dialog between languages without losing selection or translating names', async () => {
    const onChanged = { addListener: vi.fn(), removeListener: vi.fn() };
    const get = vi.fn(async () => ({ 'linkswift.settings': { locale: 'en' } }));
    vi.stubGlobal('chrome', { storage: { local: { get }, onChanged } });
    const view = mountTestToolbar(async () => ({ ok: true, rows: [{ id: 'a', name: '下载队列' }, files[1], files[3]] }));
    view.click('button.primary');
    await flush();
    expect(view.dialog.querySelector('h2')?.textContent).toBe('Batch download (3 files)');
    expect(view.dialog.querySelector('.file-label')?.textContent).toBe('下载队列');
    expect(view.dialog.querySelector('.scripts summary')?.textContent).toBe('Export batch script');
    expect(view.dialog.querySelector('[data-row=bad] .row-result')?.textContent).toContain('File missing');
    view.click('[data-row=a] input');
    const update = onChanged.addListener.mock.lastCall![0];
    update({ 'linkswift.settings': { newValue: { locale: 'zh-CN' } } }, 'local');
    expect(view.dialog.querySelector('.batch-count')?.textContent).toBe('已选 1 / 2');
    expect(view.dialog.querySelector('.scripts summary')?.textContent).toBe('导出批量脚本');
    expect(view.dialog.querySelector('[data-row=bad] .row-result')?.textContent).toContain('未找到文件');
    view.unmount();
    expect(onChanged.removeListener).toHaveBeenCalledWith(update);
  });
});
