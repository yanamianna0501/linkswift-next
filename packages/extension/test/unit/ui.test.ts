// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { idmDirectoryNotice } from '../../src/shared/download-controls';
import { engineInstallGuide, installCommands } from '../../src/shared/engine-install';
import type { PublicJob, QueueUpdate, ReplyData, UIMessage } from '../../src/shared/messages';
import { migrateSettings } from '../../src/worker/settings';

const initial = migrateSettings(undefined);
const jobId = '11111111-1111-4111-8111-111111111111';
const filename = '课堂资料-示例.bin';
const job: PublicJob = {
  id: jobId,
  name: filename,
  provider: 'mockdrive',
  snapshot: {
    jobId, seq: '1', phase: 'downloading', mode: 'range',
    committedBytes: '24', totalBytes: '100', bytesPerSecond: 1024, etaSeconds: 2,
    chunkCounts: { pending: 2, inFlight: 1, committed: 1 }, sha256: null, error: null,
  },
};
const send = vi.fn<(message: UIMessage) => Promise<ReplyData>>();

function get<T extends Element>(selector: string) {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error('Missing ' + selector);
  return node;
}
function button(label: string, scope: ParentNode = document) {
  const node = Array.from(scope.querySelectorAll('button')).find((element) => element.textContent === label);
  if (!node) throw new Error('Missing button ' + label);
  return node;
}
function input(label: string) {
  const visible = Array.from(document.querySelectorAll('label')).find((element) =>
    element.textContent === label && !element.closest('[hidden]'));
  const node = visible?.querySelector('input');
  if (!node) throw new Error('Missing input ' + label);
  return node;
}
function selectByLabel(text: string) {
  const label = [...document.querySelectorAll('label')].find((node) => node.firstElementChild?.textContent === text);
  const select = label?.querySelector('select');
  if (!select) throw new Error('Missing select ' + text);
  return select;
}
function change(select: HTMLSelectElement | HTMLInputElement, value: string) {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}
function submit() {
  get<HTMLFormElement>('form').dispatchEvent(new Event('submit', { cancelable: true }));
}
async function openSettings() {
  get<HTMLButtonElement>('#settings-tab').click();
  await vi.waitFor(() => expect(document.querySelector('form')).not.toBeNull());
}
async function mount(handler: (message: UIMessage) => ReplyData | Promise<ReplyData> = () => ({ ok: true })) {
  send.mockImplementation(async (message) => {
    if (message.type === 'settings') return { ok: true, settings: initial };
    return handler(message);
  });
  await import('../../src/ui/index');
}

async function mountQueue() {
  const addListener = vi.fn<(listener: (update: QueueUpdate) => void) => void>();
  const port = { disconnect: vi.fn(), onMessage: { addListener }, onDisconnect: { addListener: vi.fn() } };
  vi.stubGlobal('chrome', { runtime: { sendMessage: send, connect: () => port } });
  await mount();
  return addListener.mock.lastCall![0];
}

beforeEach(() => {
  vi.resetModules();
  send.mockReset();
  history.replaceState({}, '', '/sidepanel.html');
  document.body.className = 'sidepanel';
  document.body.innerHTML = '<main id="app"></main>';
  vi.stubGlobal('chrome', { runtime: { sendMessage: send } });
});
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.unstubAllGlobals();
});

describe('extension tabs and downloads', () => {
  it.each([
    ['popup', 'mac'],
    ['sidepanel', 'windows'],
  ] as const)('shows the engine guide and rechecks registration in the %s on %s', async (view, platform) => {
    const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
    document.body.className = view;
    vi.stubGlobal('chrome', {
      runtime: { id: extensionId, sendMessage: send },
      tabs: { query: async () => [] },
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', {
      clipboard: { writeText }, platform: platform === 'windows' ? 'Win32' : 'MacIntel',
    });
    let connected = false;
    await mount((message) => message.type === 'engine.probe' ?
      { ok: true, engine: { connected, hostName: 'org.linkswift.engine', extensionId } } : { ok: true });
    expect(send).not.toHaveBeenCalledWith({ type: 'engine.probe' });
    await openSettings();
    await vi.waitFor(() => expect(get('#settings-panel .engine-status').textContent).toBe('下载引擎未连接'));
    const guide = get<HTMLDetailsElement>('#settings-panel .engine-guide');
    guide.querySelector('summary')!.click();
    expect(guide.open).toBe(true);
    expect(get('#settings-tab').getAttribute('aria-selected')).toBe('true');
    const instructions = guide.querySelector('ol')?.textContent;
    const windows = [
      'install-host.bat ' + extensionId,
      'powershell -NoProfile -ExecutionPolicy Bypass -File .\\engine\\scripts\\install-host.ps1 -ExtensionId ' + extensionId,
    ];
    const shell = './engine/scripts/install-host.sh ' + extensionId;
    const expected = platform === 'windows' ? [...windows, shell] : [shell, ...windows];
    if (platform === 'windows') {
      expect(instructions).toContain('dist-windows-bundle.zip');
    } else {
      expect(instructions).toContain('install-host.sh');
      expect(instructions).not.toContain('dist-windows-bundle.zip');
    }
    expect([...guide.querySelectorAll('code')].map((node) => node.textContent)).toEqual(expected);
    const copy = [...guide.querySelectorAll('button')].filter((node) => node.textContent === '复制');
    for (let i = 0; i < copy.length; i++) {
      copy[i].click();
      expect(writeText).toHaveBeenLastCalledWith(expected[i]);
    }
    connected = true;
    button('重新检测连接', guide).click();
    await vi.waitFor(() => expect(get('.engine-status').textContent).toBe('下载引擎已连接'));
  });

  it.each([
    [{ userAgentData: { platform: 'Windows' }, platform: 'MacIntel' }, 'Windows 命令提示符'],
    [{ userAgentData: { platform: 'macOS' }, platform: 'Win32' }, 'macOS / Linux'],
    [{ platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, 'Windows 命令提示符'],
    [{ platform: 'Linux x86_64' }, 'macOS / Linux'],
  ])('orders guide commands for navigator %j', (navigator, firstCommand) => {
    vi.stubGlobal('navigator', navigator);
    const guide = engineInstallGuide(document, async () => ({ ok: true }));
    expect(guide.panel.querySelector('.engine-commands strong')?.textContent).toBe(firstCommand);
  });

  it('shows returned engine details and replaces a thrown invalidation error with refresh instructions', async () => {
    const detail = '尚未注册本地下载引擎（请运行注册脚本写入当前扩展 ID）。';
    const probe = vi.fn<() => Promise<ReplyData>>()
      .mockResolvedValueOnce({ ok: true, engine: {
        connected: false, hostName: 'org.linkswift.engine', extensionId: '', reason: 'not_found', error: detail,
      } })
      .mockResolvedValueOnce({ ok: false, error: '下载引擎检测暂不可用。' })
      .mockRejectedValueOnce(new Error('Extension context invalidated.'));
    const guide = engineInstallGuide(document, probe);

    await guide.check();
    expect(guide.status.textContent).toBe('下载引擎未连接 · ' + detail);
    await guide.check();
    expect(guide.status.textContent).toBe('下载引擎未连接 · 下载引擎检测暂不可用。');
    await guide.check();
    expect(guide.status.textContent).toBe('扩展已更新或重载，请刷新当前页面后再试。');
    expect(guide.status.dataset.tone).toBe('error');
  });

  it('formats safe placeholders if the runtime has no valid extension ID', async () => {
    await mount();
    await openSettings();
    expect(get('.engine-guide').textContent).toContain('替换命令里的 <扩展ID>');
    expect(installCommands(undefined).map(([, command]) => command)).toEqual(
      installCommands('malformed-extension-id').map(([, command]) => command),
    );
    expect(installCommands(undefined).every(([, command]) => command.endsWith('<扩展ID>'))).toBe(true);
  });

  it('opens on the queue, shows an active count, and switches tabs by keyboard and click', async () => {
    await mount((message) => message.type === 'queue' ? { ok: true, jobs: [job] } : { ok: true });
    const queue = get<HTMLButtonElement>('#queue-tab');
    const settings = get<HTMLButtonElement>('#settings-tab');
    expect(queue.getAttribute('aria-selected')).toBe('true');
    expect(get<HTMLElement>('#queue-panel').hidden).toBe(false);
    expect(get<HTMLElement>('#settings-panel').hidden).toBe(true);
    await vi.waitFor(() => expect(queue.querySelector('.count')?.textContent).toBe('1'));
    expect(get('article h3').textContent).toBe(filename);
    expect(get('article p').textContent).toMatch(/^下载中 ·/);
    expect(get('progress').getAttribute('value')).toBe('0.24');

    queue.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement).toBe(settings);
    expect(settings.getAttribute('aria-selected')).toBe('true');
    expect(get<HTMLElement>('#queue-panel').hidden).toBe(true);
    queue.click();
    expect(settings.tabIndex).toBe(-1);
    expect(get<HTMLElement>('#queue-panel').hidden).toBe(false);
  });

  it('updates the connected queue incrementally and pages only completed or canceled rows', async () => {
    const onMessage = { addListener: vi.fn() };
    const port = { disconnect: vi.fn(), onMessage, onDisconnect: { addListener: vi.fn() } };
    vi.stubGlobal('chrome', { runtime: { sendMessage: send, connect: vi.fn(() => port) } });
    await mount();
    const push = onMessage.addListener.mock.lastCall![0];
    const past = Array.from({ length: 55 }, (_, id) => ({
      ...job, id: String(id), name: String(id), snapshot: { ...job.snapshot, phase: 'completed' },
    }));
    push({ reset: true, jobs: [job, ...past], removed: [] });
    expect(document.querySelectorAll('article')).toHaveLength(51);
    const active = get<HTMLProgressElement>('article[data-phase=downloading] progress');
    const untouched = get('article[data-phase=completed] h3');
    push({ jobs: [{ ...job, snapshot: { ...job.snapshot, seq: '2', committedBytes: '60' } }], removed: [] });
    expect(active.value).toBe(0.6);
    expect(untouched.isConnected).toBe(true);
    button('显示更多历史任务（剩余 5 个）').click();
    expect(document.querySelectorAll('article')).toHaveLength(56);
    push({ jobs: [], removed: [jobId] });
    expect(active.isConnected).toBe(false);
    expect(send).not.toHaveBeenCalledWith({ type: 'queue' });
    window.dispatchEvent(new Event('pagehide'));
    expect(port.disconnect).toHaveBeenCalledOnce();
  });

  it('opens the latest chunk summary, keeps it live and reuses the formatted metric nodes', async () => {
    const push = await mountQueue();
    const progress = (committed: number, speed: number) => ({
      ...job,
      snapshot: { ...job.snapshot!, bytesPerSecond: speed, etaSeconds: 10 - committed,
        chunkCounts: { committed, pending: 9 - committed, inFlight: 1 } },
    });
    push({ reset: true, jobs: [job], removed: [] });
    const details = button('分片详情');
    const metrics = get('.metrics');
    const spans = [...metrics.querySelectorAll('span')];
    const phase = get('.metric-phase').firstChild;
    const pill = get('article .pill').firstChild;
    const percent = get('.metric-percent').firstChild;
    const speed = spans.find((span) => span.textContent === '1 KiB/s')!;
    const dialog = get<HTMLDialogElement>('dialog');
    dialog.showModal = () => { dialog.open = true; };
    push({ jobs: [progress(5, 2048)], removed: [] });
    expect(button('分片详情')).toBe(details);
    details.click();
    expect(get('.chunk-subtitle').textContent).toBe(filename + ' · 5 已完成 / 1 传输中 / 4 等待');
    expect(speed.textContent).toBe('2 KiB/s');
    const speedText = speed.firstChild;
    push({ jobs: [progress(6, 2049)], removed: [] });
    expect(get('.chunk-subtitle').textContent).toBe(filename + ' · 6 已完成 / 1 传输中 / 3 等待');
    expect(metrics.textContent).toContain('剩余 4 秒');
    expect(speed.firstChild).toBe(speedText);
    expect(get('.metric-phase').firstChild).toBe(phase);
    expect(get('article .pill').firstChild).toBe(pill);
    expect(get('.metric-percent').firstChild).toBe(percent);
    expect([...metrics.querySelectorAll('span')].every((span, i) => span === spans[i])).toBe(true);
    expect(send.mock.calls.filter(([message]) => message.type === 'chunks')).toHaveLength(1);
  });

  it('surfaces port restoration failures, allocated names, missing actions and cancellation transitions', async () => {
    const push = await mountQueue();
    const missing = { ...job, allocatedName: '课堂资料-示例 (2).bin', snapshot: null, missing: true, problem: 'engine' } as const;
    push({ jobs: [], removed: [], restoreError: '任务队列恢复失败。' });
    expect(get('.banner').textContent).toBe('任务队列恢复失败。');
    push({ reset: true, jobs: [missing], removed: [] });
    expect(get('.banner').textContent).toBe('');
    expect(get('article h3').textContent).toBe(filename);
    expect(get('.job-directory').textContent).toContain('保存为 ' + missing.allocatedName);
    expect(get('.metrics').textContent).toBe('任务缺失');
    expect(get<HTMLElement>('.count').hidden).toBe(true);
    expect(document.querySelector('[data-control=resume], [data-control=cancel]')).toBeNull();
    button('重新提交').click();
    await vi.waitFor(() => expect(button('移除').disabled).toBe(false));
    button('移除').click();
    for (const action of ['resubmit', 'remove']) expect(send).toHaveBeenCalledWith({ type: 'control', jobId, action });
    await vi.waitFor(() => expect(button('移除').disabled).toBe(false));
    push({ jobs: [{ ...job, allocatedName: filename }], removed: [] });
    expect(get<HTMLElement>('.job-directory').hidden).toBe(true);
    expect(button('暂停').disabled).toBe(false);
    push({ jobs: [{ ...job, cancelRequested: true }], removed: [] });
    expect(get('.metric-phase').textContent).toBe('正在取消');
    expect(button('正在取消…').disabled).toBe(true);
    expect(document.querySelector('[data-control=pause]')).toBeNull();
    push({ jobs: [], removed: [jobId] });
    expect(document.querySelector('article')).toBeNull();
  });

  it('prefers the queue restore error returned by the polling fallback', async () => {
    await mount(() => ({ ok: false, error: '读取失败', restoreError: '任务队列恢复失败。', retryable: true }));
    await vi.waitFor(() => expect(get('.banner').textContent).toBe('任务队列恢复失败。'));
  });

  it('keeps the popup side panel button disabled until its window is resolved', async () => {
    history.replaceState({}, '', '/popup.html');
    document.body.className = 'popup';
    const window = Promise.withResolvers<{ windowId: number }[]>();
    const open = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: send },
      tabs: { query: () => window.promise },
      sidePanel: { open },
    });
    await mount();
    const trigger = button('打开侧边栏');
    expect(trigger.disabled).toBe(true);
    trigger.click();
    expect(open).not.toHaveBeenCalled();
    window.resolve([{ windowId: 25 }]);
    await vi.waitFor(() => expect(trigger.disabled).toBe(false));
    trigger.click();
    expect(open).toHaveBeenCalledWith({ windowId: 25 });
  });

  it('disables conflicting queue controls during IPC and restores them after an error', async () => {
    const paused = Promise.withResolvers<ReplyData>();
    await mount((message) => {
      if (message.type === 'queue') return { ok: true, jobs: [job] };
      return paused.promise;
    });
    await vi.waitFor(() => expect(get('article h3').textContent).toBe(filename));
    button('暂停').click();
    expect(button('正在暂停…').disabled).toBe(true);
    button('取消').click();
    expect(send).not.toHaveBeenCalledWith({ type: 'control', jobId, action: 'cancel' });
    paused.resolve({ ok: false, error: '引擎无法更新该任务状态。' });
    await vi.waitFor(() => expect(button('暂停').disabled).toBe(false));
    expect(get('.banner').textContent).toBe('引擎无法更新该任务状态。');
  });

  it('offers resume and cancel after a failure', async () => {
    const failed: PublicJob = { ...job, snapshot: { ...job.snapshot!, phase: 'failed' } };
    await mount((message) => message.type === 'queue' ? { ok: true, jobs: [failed] } : { ok: true });
    await vi.waitFor(() => expect(button('继续').disabled).toBe(false));
    button('继续').click();
    await vi.waitFor(() => expect(button('取消').disabled).toBe(false));
    button('取消').click();
    for (const action of ['resume', 'cancel']) expect(send).toHaveBeenCalledWith({ type: 'control', jobId, action });
  });

  it('restarts polling and storage sync on pageshow without overwriting local drafts', async () => {
    const runtime = { addListener: vi.fn(), removeListener: vi.fn() };
    const storage = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', { runtime: { sendMessage: send, onMessage: runtime }, storage: { onChanged: storage } });
    await mount();
    await openSettings();
    change(selectByLabel('生成命令'), 'aria2c');
    window.dispatchEvent(new Event('pagehide'));
    expect(storage.removeListener).toHaveBeenCalledOnce();
    expect(runtime.removeListener).toHaveBeenCalledOnce();
    send.mockClear();
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('pageshow'));
    expect(storage.addListener).toHaveBeenCalledTimes(2);
    expect(runtime.addListener).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith({ type: 'queue' });
    await Promise.resolve();
    const next = migrateSettings({ downloadMode: 'browser', cli: { shell: 'powershell' } });
    storage.addListener.mock.lastCall![0]({ 'linkswift.settings': { newValue: next } }, 'local');
    expect(selectByLabel('下载模式').value).toBe('browser');
    expect(selectByLabel('终端类型').value).toBe('powershell');
    expect(selectByLabel('生成命令').value).toBe('aria2c');
    submit();
    expect(send).toHaveBeenCalledWith({ type: 'settings.update', patch: { cli: { tool: 'aria2c' } } });
  });

  it('labels the chunk dialog and follows returned cursors forward, back and to the first page', async () => {
    const start = Promise.withResolvers<ReplyData>();
    const cursors: number[] = [];
    await mount((message) => {
      if (message.type === 'queue') return { ok: true, jobs: [job] };
      if (message.type !== 'chunks') return { ok: true };
      cursors.push(message.from);
      if (cursors.length === 1) return start.promise;
      if (message.from === 0) return { ok: true, next: 12, chunks: [] };
      return { ok: true, next: message.from === 12 ? 31 : null, chunks: [{
        index: message.from, start: '100', end: '199', state: 'in_flight', attempts: 2,
      }] };
    });
    await vi.waitFor(() => expect(get('article h3').textContent).toBe(filename));
    const dialog = get<HTMLDialogElement>('dialog');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    button('分片详情').click();
    expect(dialog.open).toBe(true);
    expect(get('#' + dialog.getAttribute('aria-labelledby')).textContent).toBe('分片详情');
    expect(get('dialog p').textContent).toBe('正在加载分片…');
    expect(button('下一页', dialog).disabled).toBe(true);
    start.resolve({ ok: true, next: 12, chunks: [] });
    await vi.waitFor(() => expect(get('dialog p').textContent).toBe('暂无分片信息'));

    button('下一页', dialog).click();
    await vi.waitFor(() => expect(get('dialog li').textContent).toBe('#12 · 100–199 · 下载中 · 已重试 1 次'));
    button('下一页', dialog).click();
    await vi.waitFor(() => expect(get('dialog li').textContent).toMatch(/^#31 ·/));
    expect(button('下一页', dialog).disabled).toBe(true);
    button('上一页', dialog).click();
    await vi.waitFor(() => expect(get('dialog li').textContent).toMatch(/^#12 ·/));
    button('返回首页', dialog).click();
    await vi.waitFor(() => expect(get('dialog p').textContent).toBe('暂无分片信息'));
    expect(cursors).toEqual([0, 12, 31, 12, 0]);
    expect(button('上一页', dialog).disabled).toBe(true);
    button('关闭', dialog).click();
    expect(dialog.open).toBe(false);
  });

  it('shows a loading skeleton before the first queue poll and recovers from poll failures', async () => {
    const firstPoll = Promise.withResolvers<ReplyData>();
    let polls = 0;
    await mount((message) => {
      if (message.type !== 'queue') return { ok: true };
      polls++;
      if (polls === 1) return firstPoll.promise;
      return { ok: true, jobs: [] };
    });
    expect(get<HTMLElement>('.queue-skeleton').hidden).toBe(false);
    expect(get<HTMLElement>('.empty').hidden).toBe(true);

    firstPoll.resolve({ ok: false, error: '队列读取超时。' });
    await vi.waitFor(() => expect(get('.banner').textContent).toBe('队列读取超时。'));
    expect(get<HTMLElement>('.queue-skeleton').hidden).toBe(true);
    expect(get<HTMLElement>('.empty').hidden).toBe(false);
  });

  it('offers direct retry inside the chunk dialog after a fetch error', async () => {
    let attempts = 0;
    await mount((message) => {
      if (message.type === 'queue') return { ok: true, jobs: [job] };
      if (message.type === 'chunks') {
        attempts++;
        return attempts === 1
          ? { ok: false, error: '读取分片失败。' }
          : { ok: true, next: null, chunks: [{ index: 0, start: '0', end: '99', state: 'committed', attempts: 0 }] };
      }
      return { ok: true };
    });
    await vi.waitFor(() => expect(get('article h3').textContent).toBe(filename));
    const dialog = get<HTMLDialogElement>('dialog');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    button('分片详情').click();
    await vi.waitFor(() => expect(get('dialog p').textContent).toBe('读取分片失败。'));
    const retry = button('重试', dialog);
    expect(retry.hidden).toBe(false);
    retry.click();
    await vi.waitFor(() => expect(get('dialog li').textContent).toBe('#0 · 0–99 · 已完成 · 已重试 0 次'));
    expect(retry.hidden).toBe(true);
  });
});

describe('settings', () => {
  it.each([
    { value: '', saved: '' },
    { value: '   ', saved: '' },
    { value: ' custom-client ', saved: 'custom-client' },
  ])('saves optional live Baidu client ID "$value" as "$saved"', async ({ value, saved }) => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    await mount();
    await openSettings();

    const clientId = input('自定义百度网盘 Client ID（可选）');
    expect(clientId.placeholder).toBe('留空使用内置默认值');
    expect(clientId.required).toBe(false);
    clientId.value = value;

    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('设置已保存。'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'settings.update', patch: saved ? { baiduClientId: saved } : {},
    }));
  });

  it.each(['?tab=settings', '#settings'])('opens Settings directly from %s', async (suffix) => {
    history.replaceState({}, '', '/sidepanel.html' + suffix);
    await mount();
    expect(get('#settings-tab').getAttribute('aria-selected')).toBe('true');
    expect(get<HTMLElement>('#queue-panel').hidden).toBe(true);
    await vi.waitFor(() => expect(selectByLabel('下载模式').value).toBe('auto'));
    expect(selectByLabel('自动模式的外部下载器').value).toBe('none');
  });

  it('saves mode and configured IDM together and surfaces a missing or invalid client ID', async () => {
    await mount((message) => message.type === 'settings.update' && !message.secrets?.length
      ? { ok: false, error: '请输入有效的 IDM Client ID。' } : { ok: true });
    await openSettings();
    change(selectByLabel('下载模式'), 'browser');
    change(selectByLabel('自动模式的外部下载器'), 'idm');
    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('请输入有效的 IDM Client ID。'));
    input('IDM Client ID').value = 'invalid/id';
    submit();
    expect(get('.save-feedback').textContent).toContain('仅限字母');
    expect(send.mock.calls.filter(([message]) => message.type === 'settings.update')).toHaveLength(1);

    input('IDM Client ID').value = 'fixture-id_1';
    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('设置已保存。'));
    expect(send).toHaveBeenLastCalledWith({
      type: 'settings.update', patch: expect.objectContaining({ downloadMode: 'browser', externalDownloader: 'idm' }),
      secrets: [{ key: 'idm', value: 'fixture-id_1' }],
    });
    expect(input('IDM Client ID').value).toBe('');
  });

  it('keeps endpoint, directory, username and secret drafts across RPC targets and saves them', async () => {
    await mount();
    await openSettings();
    const rpc = selectByLabel('RPC 下载器');
    change(rpc, 'bitcomet');
    input('本地 RPC 接口地址').value = 'http://127.0.0.1:9001/api';
    input('下载保存目录').value = '/tmp/draft-directory';
    input('比特彗星用户名').value = 'draft-user';
    input('导出器密钥').value = 'bitcomet-secret';

    change(rpc, 'idm');
    expect(document.body.textContent).toContain(idmDirectoryNotice);
    expect(() => input('下载保存目录')).toThrow();
    expect(input('IDM Client ID').value).toBe('');
    input('IDM Client ID').value = 'idm-secret';
    change(rpc, 'bitcomet');

    expect(input('本地 RPC 接口地址').value).toBe('http://127.0.0.1:9001/api');
    expect(input('下载保存目录').value).toBe('/tmp/draft-directory');
    expect(input('比特彗星用户名').value).toBe('draft-user');
    expect(input('导出器密钥').value).toBe('bitcomet-secret');

    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('设置已保存。'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ patch: expect.objectContaining({
      rpc: { bitcomet: { endpoint: 'http://127.0.0.1:9001/api', directory: '/tmp/draft-directory', username: 'draft-user' } },
    }) }));
    expect(send.mock.calls.filter(([message]) => message.type === 'settings.update')).toHaveLength(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ secrets: [
      { key: 'idm', value: 'idm-secret' }, { key: 'bitcomet', value: 'bitcomet-secret' },
    ] }));
  });

  it('rejects the same invalid endpoint on test and save', async () => {
    await mount();
    await openSettings();
    const endpoint = input('本地 RPC 接口地址');
    endpoint.value = 'https://example.org/jsonrpc';
    button('测试连接').click();
    expect(endpoint.getAttribute('aria-invalid')).toBe('true');
    submit();
    expect(get('.save-feedback').textContent).toContain('本地 RPC');
    expect(send.mock.calls.some(([msg]) => msg.type === 'settings.update' || msg.type === 'rpc.test')).toBe(false);
  });

  it('shows Motrix as an export and RPC option with its own fields and helper note', async () => {
    await mount((message) => message.type === 'rpc.test'
      ? { ok: true, connection: 'Motrix · Aria2 1.37.0' }
      : { ok: true });
    await openSettings();

    const exporter = selectByLabel('自动模式的外部下载器');
    const rpc = selectByLabel('RPC 下载器');
    expect(exporter.querySelector('option[value="motrix"]')?.textContent).toBe('Motrix');
    expect(rpc.querySelector('option[value="motrix"]')?.textContent).toBe('Motrix');
    const note = 'Motrix 默认监听 16800 端口，RPC 密钥可在 Motrix 设置中查看；测试连接或推送前请先启动 Motrix。';
    expect(get('section.settings-group .settings-fields:not([hidden])').textContent).not.toContain(note);

    change(exporter, 'motrix');
    expect(rpc.value).toBe('motrix');
    const region = get('section.settings-group .settings-fields:not([hidden])');
    expect(region.textContent).toContain(note);
    expect(input('本地 RPC 接口地址').value).toBe('http://127.0.0.1:16800/jsonrpc');
    expect(input('下载保存目录').value).toBe('');
    expect(region.textContent).not.toContain('比特彗星用户名');
    input('导出器密钥').value = 'motrix-draft';
    button('测试连接', region).click();
    await vi.waitFor(() => expect(region.textContent).toContain('已连接 · Motrix · Aria2 1.37.0'));
    expect(send).toHaveBeenCalledWith({
      type: 'rpc.test', target: 'motrix',
      draft: { endpoint: 'http://127.0.0.1:16800/jsonrpc', username: '', secret: 'motrix-draft' },
    });
  });

  it('collapses debug fields and shows a debug key save failure beside Save', async () => {
    const key = Promise.withResolvers<ReplyData>();
    await mount((message) => {
      if (message.type === 'settings.update' && message.secrets?.[0]?.key === 'debug') return key.promise;
      return { ok: true, settings: initial };
    });
    await openSettings();
    const toggle = input('启用本地回环调试通道');
    const origin = get<HTMLInputElement>('input[type="url"]');
    expect(origin.closest('[hidden]')).not.toBeNull();
    expect(origin.disabled).toBe(true);
    toggle.click();
    const debugKey = input('调试会话密钥');
    expect(origin.disabled).toBe(false);
    debugKey.value = 'draft-debug-key';
    toggle.click();
    expect(debugKey.closest('[hidden]')).not.toBeNull();
    toggle.click();
    expect(debugKey.value).toBe('draft-debug-key');

    submit();
    expect(get('form fieldset').hasAttribute('disabled')).toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({
      type: 'settings.update', patch: { debug: { enabled: true } }, secrets: [{ key: 'debug', value: 'draft-debug-key' }],
    }));
    key.resolve({ ok: false, error: '连接密钥无效。' });
    await vi.waitFor(() => expect(get('.settings-footer [role="status"]').textContent).toBe('连接密钥无效。'));
    expect(get('form fieldset').hasAttribute('disabled')).toBe(false);
    expect(debugKey.value).toBe('draft-debug-key');
  });

  it('reports settings load errors and retries with an accessible loading state', async () => {
    const initialRead = Promise.withResolvers<ReplyData>();
    send.mockImplementation(async () => ({ ok: true, settings: initial }));
    send.mockReturnValueOnce(initialRead.promise);
    await import('../../src/ui/index');
    get<HTMLButtonElement>('#settings-tab').click();
    expect(get('#settings-panel .panel-state[role="status"]').textContent).toBe('正在加载设置…');
    initialRead.resolve({ ok: false, error: '读取失败。' });
    await vi.waitFor(() => expect(get('#settings-panel .panel-state[role="status"]').textContent).toBe('无法加载设置。读取失败。'));
    button('重试').click();
    await vi.waitFor(() => expect(document.querySelector('form')).not.toBeNull());
  });

  it('reports the settings write error without attempting a debug key write', async () => {
    await mount((message) => message.type === 'settings.update'
      ? { ok: false, error: '写入设置失败。' }
      : { ok: true });
    await openSettings();
    input('启用本地回环调试通道').click();
    input('调试会话密钥').value = 'draft-debug-key';
    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('写入设置失败。'));
    expect(send.mock.calls.filter(([message]) => message.type === 'settings.update')).toHaveLength(1);
  });

  it('picks directories, syncs runtime updates, tests RPC connections, and toggles secret persistence', async () => {
    let runtimeListener: ((msg: unknown, sender: chrome.runtime.MessageSender) => void) | undefined;
    vi.resetModules();
    send.mockImplementation(async (message) => {
      if (message.type === 'settings') return { ok: true, settings: initial };
      if (message.type === 'pick_directory') {
        return {
          ok: true,
          directory: { path: '/tmp/picked-engine', cancelled: false },
          settings: { ...initial, engine: { ...initial.engine, downloadDir: '/tmp/picked-engine' }, recentDirs: ['/tmp/picked-engine'] },
        };
      }
      if (message.type === 'rpc.test') return { ok: true, connection: 'Aria2 1.37.0' };
      return { ok: true, settings: initial };
    });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-id', sendMessage: send,
        onMessage: { addListener: (cb: typeof runtimeListener) => { runtimeListener = cb; }, removeListener: vi.fn() },
      },
    });
    await import('../../src/ui/index');
    await openSettings();

    const engineSection = Array.from(document.querySelectorAll('section.settings-group'))
      .find((section) => section.querySelector('h2')?.textContent === 'Go 下载引擎')!;
    button('选择目录', engineSection).click();
    await vi.waitFor(() => expect(input('默认下载目录').value).toBe('/tmp/picked-engine'));
    expect(send).toHaveBeenCalledWith({ type: 'pick_directory', initialDir: '', persistTarget: 'engine' });

    runtimeListener?.({
      type: 'settings.directory', target: 'engine', path: '/tmp/broadcast-engine', recentDirs: ['/tmp/broadcast-engine'],
    }, { id: 'ext-id' } as chrome.runtime.MessageSender);
    expect(input('默认下载目录').value).toBe('/tmp/broadcast-engine');

    button('测试连接').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('已连接 · Aria2 1.37.0'));
    expect(send).toHaveBeenCalledWith({
      type: 'rpc.test', target: 'aria2', draft: { endpoint: 'http://127.0.0.1:16800/jsonrpc', username: '' },
    });

    const persist = input('本地持久化保存 RPC 密钥');
    expect(persist.checked).toBe(true);
    persist.click();
    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('设置已保存。'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'settings.update', patch: expect.objectContaining({ persistRpcSecrets: false }),
    }));
  });

  it('tracks unsaved state and marks and focuses invalid fields on submit', async () => {
    await mount();
    await openSettings();
    const dirty = get<HTMLElement>('.dirty-badge');
    expect(dirty.hidden).toBe(true);

    const engineDir = input('默认下载目录');
    engineDir.value = 'relative/path';
    engineDir.dispatchEvent(new Event('input', { bubbles: true }));
    expect(dirty.hidden).toBe(false);

    submit();
    expect(get('.save-feedback').textContent).toBe('请输入有效的绝对下载目录。');
    expect(engineDir.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(engineDir);

    engineDir.value = '/tmp/valid-dir';
    engineDir.dispatchEvent(new Event('input', { bubbles: true }));
    expect(engineDir.getAttribute('aria-invalid')).toBeNull();

    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('设置已保存。'));
    expect(dirty.hidden).toBe(true);
  });
});
