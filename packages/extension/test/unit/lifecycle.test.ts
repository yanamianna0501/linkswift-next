// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectPage } from '../../src/bridge/project';
import { observeRoutes } from '../../src/content/lifecycle';
import { watchOnce, watchPersistent } from '../../src/content/observer';
import { domSelection, mountToolbar } from '../../src/content/toolbar';
import type { PageMessage, ReplyData } from '../../src/shared/messages';
import { detectRoute, safeUrl } from '../../src/shared/routes';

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
afterEach(() => { vi.restoreAllMocks(); });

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

  it('renders names and errors literally with an opaque row ID and a dark theme', async () => {
    fixture('/ui/mockdrive/home');
    const readShadow = inspectShadow();
    const mount = document.createElement('div');
    const item = document.createElement('div');
    item.dataset.fileId = 'selected';
    item.dataset.fileName = malicious;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    item.append(input);
    document.body.append(mount, item);
    expect(domSelection(document)).toMatchObject([{ id: 'selected', name: malicious }]);
    const send = vi.fn().mockResolvedValueOnce({
      ok: true, rows: [{ id: 'opaque-row', name: malicious }],
    }).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: malicious });
    const cleanup = mountToolbar(mount, detectRoute(location.href)!, send);
    const shadow = readShadow();
    const dialog = shadow.querySelector('dialog')!;
    expect(dialog.querySelector('h2')?.textContent).toBe('下载选中文件');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    shadow.querySelector<HTMLButtonElement>('button')!.click();
    await flush();
    const row = shadow.querySelector('[data-row="opaque-row"]');
    expect(row?.textContent).toContain(malicious);
    expect(shadow.querySelector<HTMLElement>('.batch-bar')?.hidden).toBe(false);
    const add = row?.querySelector<HTMLButtonElement>('[data-action="download"]');
    expect(add?.textContent).toBe('下载');
    add?.click();
    await flush();
    expect(shadow.querySelector('.status')?.textContent).toBe(malicious);
    expect(shadow.querySelector('img')).toBeNull();
    expect(row?.querySelector('a')).toBeNull();
    expect(shadow.querySelector('style')!.textContent).toContain('prefers-color-scheme: dark');
    expect(mount.querySelector('linkswift-toolbar')?.shadowRoot).toBeNull();
    cleanup();
    expect(mount.children).toHaveLength(0);
  });

  it('queues only resolvable rows in a batch and retries failures without requeuing successes', async () => {
    fixture('/ui/mockdrive/home');
    const readShadow = inspectShadow();
    const mount = document.body.appendChild(document.createElement('div'));
    const first = Promise.withResolvers<ReplyData>();
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, needsOAuth: true, rows: [
        { id: 'one', name: 'one.txt' },
        { id: 'locked', name: 'locked.txt', error: 'AUTH_REQUIRED' },
        { id: 'two', name: 'two.txt' },
      ] })
      .mockResolvedValueOnce({ ok: true })
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ok: false, error: '引擎暂不可用。' })
      .mockResolvedValueOnce({ ok: true });
    const cleanup = mountToolbar(mount, detectRoute(location.href)!, send);
    const shadow = readShadow();
    const dialog = shadow.querySelector('dialog')!;
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    shadow.querySelector<HTMLButtonElement>('button.primary')!.click();
    expect(shadow.querySelector('.status')?.hasAttribute('data-loading')).toBe(true);
    await flush();

    const bar = shadow.querySelector<HTMLElement>('.batch-bar')!;
    const batch = bar.querySelector<HTMLButtonElement>('[data-action="download-all"]')!;
    const rowButtons = [...shadow.querySelectorAll<HTMLButtonElement>('li .actions [data-action="download"]')];
    expect(bar.hidden).toBe(false);
    expect(batch.textContent).toBe('批量下载');
    expect([...shadow.querySelectorAll('dialog > button')].map((button) => button.textContent)).toEqual(['前往授权']);

    batch.click();
    expect(batch.disabled).toBe(true);
    expect(rowButtons.every((button) => button.disabled)).toBe(true);
    expect(send.mock.calls.slice(2)).toEqual([[{ type: 'submit', rowId: 'one' }]]);
    first.resolve({ ok: true });
    await flush();
    expect(send.mock.calls.slice(2)).toEqual([[{ type: 'submit', rowId: 'one' }], [{ type: 'submit', rowId: 'two' }]]);
    expect(shadow.querySelector('.status')?.textContent).toBe('已加入队列 1 个文件，1 个失败。引擎暂不可用。');
    expect(rowButtons[0].disabled).toBe(true);
    expect(rowButtons[1].disabled).toBe(false);

    batch.click();
    await flush();
    expect(send).toHaveBeenCalledTimes(5);
    expect(send).toHaveBeenLastCalledWith({ type: 'submit', rowId: 'two' });
    expect(shadow.querySelector('.status')?.textContent).toBe('已加入 LinkSwift 下载队列。');
    expect(batch.disabled).toBe(true);
    cleanup();
  });

  it('asks the user to refresh the drive page if resolve throws an invalidated-context error', async () => {
    fixture('/ui/quark/home');
    const readShadow = inspectShadow();
    const mount = document.body.appendChild(document.createElement('div'));
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockRejectedValue(new Error('Extension context invalidated.'));
    const unmount = mountToolbar(mount, detectRoute(location.href)!, send);
    const shadow = readShadow();
    const dialog = shadow.querySelector('dialog')!;
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    shadow.querySelector<HTMLButtonElement>('.primary')!.click();
    await flush();

    expect(send).toHaveBeenCalledWith({ type: 'resolve', files: [] });
    expect(shadow.querySelector('.status')?.textContent).toBe('扩展已更新或重新加载，请刷新当前网盘页面后再试。');
    expect(shadow.querySelector('.engine-status')?.textContent).toBe('扩展已更新或重载，请刷新当前页面后再试。');
    unmount();
  });

  it('offers inline browser confirmation, installation, partial batch retry and single-file download', async () => {
    fixture('/ui/quark/home');
    const readShadow = inspectShadow();
    const mount = document.body.appendChild(document.createElement('div'));
    let connected = false;
    const send = vi.fn(async (message: PageMessage): Promise<ReplyData> => {
      switch (message.type) {
        case 'resolve': return { ok: true, rows: [
          { id: 'one', name: 'a.txt' }, { id: 'two', name: 'b.txt', requiredHeaders: ['cookie'] },
          { id: 'locked', name: 'c.txt', error: 'AUTH_REQUIRED' },
        ] };
        case 'engine.probe': return { ok: true, engine: { connected, hostName: 'org.linkswift.engine', extensionId: '' } };
        case 'browser.download':
          if (message.forceBrowserDownload) return { ok: true, browserDownloads: { failedRowIds: ['two'] } };
          return message.rowIds.length === 2 ? { ok: false, needsConfirmation: true, error: '需要隔离的 Cookie' } :
            { ok: true, browserDownloads: { failedRowIds: [] } };
        case 'submit': return { ok: false, engineOffline: true, error: '无法连接本地下载引擎' };
        default: throw new Error('Unexpected request');
      }
    });
    const unmount = mountToolbar(mount, detectRoute(location.href)!, send);
    const shadow = readShadow();
    const dialog = shadow.querySelector('dialog')!;
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    const byAction = (action: string, scope: ParentNode = shadow) =>
      scope.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!;
    const button = (label: string) => [...shadow.querySelectorAll('button')].find((item) => item.textContent === label)!;
    const guide = shadow.querySelector<HTMLDetailsElement>('.engine-guide')!;
    const warning = shadow.querySelector<HTMLElement>('.browser-warning')!;
    shadow.querySelector<HTMLButtonElement>('.primary')!.click();
    await flush();
    expect(shadow.querySelector('.engine-status')?.textContent).toBe('下载引擎未连接');
    expect(shadow.querySelector('.browser-note')?.textContent).toContain('SHA-256');
    expect(byAction('browser-download').textContent).toBe('用浏览器下载');
    expect(shadow.querySelector('[data-row="locked"] button')).toBeNull();

    byAction('browser-download-all').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'browser.download', rowIds: ['one', 'two'] });
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain('需要隔离的 Cookie');
    button('安装下载引擎').click();
    expect(guide.open).toBe(true);
    expect(guide.querySelectorAll('.engine-commands code')).toHaveLength(3);
    connected = true;
    button('重新检测连接').click();
    await flush();
    expect(shadow.querySelector('.engine-status')?.textContent).toBe('下载引擎已连接');

    button('仍尝试浏览器下载').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'browser.download', rowIds: ['one', 'two'], forceBrowserDownload: true });
    expect(warning.hidden).toBe(true);
    expect(byAction('browser-download').disabled).toBe(true);
    const second = shadow.querySelector('[data-row="two"]')!;
    expect(second.querySelector('.row-result')?.textContent).toBe('浏览器未能启动下载。');
    byAction('browser-download', second).click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'browser.download', rowIds: ['two'] });
    expect(byAction('browser-download-all').disabled).toBe(true);

    guide.open = false;
    byAction('download', second).click();
    await flush();
    expect(guide.open).toBe(true);
    expect(shadow.querySelector('.engine-status')?.textContent).toBe('下载引擎未连接 · 无法连接本地下载引擎');
    unmount();
  });

  it('offers one-click transfer and cleanup actions for an Aliyun share row', async () => {
    fixture('/s/fixtureShare?case=share-blocked');
    const readShadow = inspectShadow();
    const mount = document.body.appendChild(document.createElement('div'));
    const item = { id: 'row', name: 'file.txt', relativePath: 'Folder/Subdir' };
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, rows: [{ ...item, error: 'SHARE_SAVE_REQUIRED' }] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, rows: [{ ...item, tempSaved: {
        driveId: 'drive', fileId: 'copy', name: 'file.txt', folderName: 'LinkSwift转存',
      } }] })
      .mockResolvedValueOnce({ ok: true });
    const unmount = mountToolbar(mount, detectRoute(location.href)!, send);
    const shadow = readShadow();
    shadow.querySelector('dialog')!.showModal = () => { shadow.querySelector('dialog')!.open = true; };
    shadow.querySelector('dialog')!.close = () => { shadow.querySelector('dialog')!.open = false; };
    const findButton = (label: string) => Array.from(shadow.querySelectorAll('button'))
      .find((control) => control.textContent === label)!;

    shadow.querySelector<HTMLButtonElement>('button.primary')!.click();
    await flush();
    expect(shadow.querySelector('li[data-row]')?.textContent).toContain('Folder/Subdir');
    expect(shadow.querySelector('li[data-row]')?.textContent).toContain('file.txt');
    findButton('转存至 /LinkSwift转存 并取链').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'saveShareToDrive', rowId: 'row' });
    findButton('清理临时转存').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith({ type: 'cleanup_temp_save', rowId: 'row' });
    expect(shadow.querySelector('li[data-row]')).toBeNull();
    unmount();
  });

  it('supports checkboxes, directory picking, downloader switching, and batch push/cleanup in the modal', async () => {
    fixture('/s/fixtureShare?case=share-blocked');
    const readShadow = inspectShadow();
    const mount = document.body.appendChild(document.createElement('div'));
    const savedRow = {
      id: 'one', name: 'a.bin', relativePath: 'DirA', requiredHeaders: ['referer' as const],
      tempSaved: { driveId: 'd', fileId: 'f1', name: 'a.bin', folderName: 'LinkSwift转存' as const },
    };
    const send = vi.fn<(message: PageMessage) => Promise<ReplyData>>()
      .mockResolvedValueOnce({
        ok: true,
        modalSettings: {
          engineDir: '/tmp/go', rpcTarget: 'aria2',
          rpcDirs: { aria2: '/tmp/aria2', motrix: '/tmp/motrix', abdm: '/tmp/abdm', bitcomet: '', idm: '' },
          recentDirs: ['/tmp/recent'], forwardCredentials: 'minimum',
        },
        rows: [savedRow, { id: 'two', name: 'b.bin', error: 'SHARE_SAVE_REQUIRED' }],
      })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, directory: { path: '/tmp/override', cancelled: false } })
      .mockResolvedValueOnce({ ok: true, connection: 'Aria2 1.37.0' })
      .mockResolvedValueOnce({ ok: true, rows: [{ ...savedRow, id: 'two', name: 'b.bin' }] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true });

    const unmount = mountToolbar(mount, detectRoute(location.href)!, send);
    const shadow = readShadow();
    shadow.querySelector('dialog')!.showModal = () => { shadow.querySelector('dialog')!.open = true; };
    shadow.querySelector('dialog')!.close = () => { shadow.querySelector('dialog')!.open = false; };
    shadow.querySelector<HTMLButtonElement>('button.primary')!.click();
    await flush();

    const select = shadow.querySelector<HTMLSelectElement>('.modal-controls > label select')!;
    expect(select.querySelector('option[value="motrix"]')?.textContent).toBe('Motrix');
    select.value = 'motrix';
    select.dispatchEvent(new Event('change'));
    expect(shadow.querySelector('.directory-summary')?.textContent).toContain('Motrix · /tmp/motrix');

    shadow.querySelector<HTMLButtonElement>('.directory-control button')!.click();
    await flush();
    expect(send).toHaveBeenCalledWith({ type: 'pick_directory', initialDir: '' });
    expect(shadow.querySelector<HTMLInputElement>('.directory-control input')!.value).toBe('/tmp/override');

    select.value = 'idm';
    select.dispatchEvent(new Event('change'));
    expect(shadow.querySelector<HTMLElement>('.idm-notice')!.hidden).toBe(false);
    select.value = 'aria2';
    select.dispatchEvent(new Event('change'));
    expect(shadow.querySelector<HTMLElement>('.idm-notice')!.hidden).toBe(true);

    Array.from(shadow.querySelectorAll('button')).find((b) => b.textContent === '测试')!.click();
    await flush();
    expect(shadow.querySelector('.modal-controls .connection-status')?.textContent).toBe('已连接 · Aria2 1.37.0');

    shadow.querySelector<HTMLButtonElement>('[data-action="save-all"]')!.click();
    await flush();
    expect(send).toHaveBeenCalledWith({ type: 'saveShareToDrive', rowId: 'two' });

    const checks = [...shadow.querySelectorAll<HTMLInputElement>('li input[type="checkbox"]')];
    expect(checks).toHaveLength(2);
    checks[0]!.click();
    shadow.querySelector<HTMLButtonElement>('[data-action="push-all"]')!.click();
    await flush();
    expect(send).toHaveBeenCalledWith({ type: 'push', rowId: 'two', target: 'aria2', batchSaveDir: '/tmp/override' });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'push', rowId: 'one' }));

    shadow.querySelector<HTMLButtonElement>('[data-action="clean-all"]')!.click();
    await flush();
    expect(send).toHaveBeenCalledWith({ type: 'cleanup_temp_save', rowId: 'one' });
    expect(send).toHaveBeenCalledWith({ type: 'cleanup_temp_save', rowId: 'two' });
    unmount();
  });

  it('validates schemes and rejects URL credentials', () => {
    for (const value of ['javascript:alert(1)', 'data:image/svg+xml,test', 'file:///tmp/x', 'https://user:secret@site.test/', 'https://site.test/\r\n']) {
      expect(safeUrl(value)).toBeNull();
    }
    expect(safeUrl('https://site.test/stream')?.hostname).toBe('site.test');
  });
});
