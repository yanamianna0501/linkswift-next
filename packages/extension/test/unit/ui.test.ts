// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { directoryControl, idmDirectoryNotice } from '../../src/shared/download-controls';
import { engineInstallGuide, installCommands } from '../../src/shared/engine-install';
import { WORKER_API_VERSION as workerApiVersion } from '../../src/shared/messages';
import type { PublicJob, QueueChanges, ReplyData, UIMessage } from '../../src/shared/messages';
import { migrateSettings } from '../../src/worker/settings';

const initial = migrateSettings(undefined);
const clientApiVersion = workerApiVersion;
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
function completedJob(index: number): PublicJob {
  const id = '22222222-2222-4222-8222-' + String(index).padStart(12, '0');
  return { ...job, id, name: String(index), snapshot: { ...job.snapshot!, jobId: id, phase: 'completed' } };
}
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
    if (message.type === 'settings') return { ok: true, workerApiVersion, settings: initial };
    const reply = await handler(message);
    if (message.type === 'queue') return { workerApiVersion, jobs: [], ...reply };
    return reply.ok && reply.settings ? { workerApiVersion, ...reply } : reply;
  });
  await import('../../src/ui/index');
}

function queuePort() {
  const onMessage = { addListener: vi.fn() };
  const onDisconnect = { addListener: vi.fn() };
  const port = { disconnect: vi.fn(), postMessage: vi.fn(), onMessage, onDisconnect };
  const runtime = { sendMessage: send, connect: vi.fn(() => port), lastError: undefined as { message: string } | undefined };
  vi.stubGlobal('chrome', { runtime });
  const receive = (update: unknown) => onMessage.addListener.mock.lastCall![0](update);
  const push = (update: QueueChanges) => receive({ workerApiVersion, ...update });
  function disconnect(message: string) {
    runtime.lastError = { message };
    onDisconnect.addListener.mock.lastCall![0]();
    runtime.lastError = undefined;
  }
  return { port, connect: runtime.connect, receive, push, disconnect };
}

async function mountQueue() {
  const { push } = queuePort();
  await mount();
  return push;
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('UI and worker compatibility', () => {
  it('migrates settings for viewing and cancels a pending reconnect on an explicit mismatch', async () => {
    vi.useFakeTimers();
    const { connect, disconnect } = queuePort();
    const read = Promise.withResolvers<ReplyData>();
    send.mockReturnValueOnce(read.promise);
    await import('../../src/ui/index');
    disconnect('Could not establish connection. Receiving end does not exist.');
    const legacy = { downloadMode: 'browser', engine: { downloadDir: '/tmp/legacy' }, rpc: { aria2: {} } };
    read.resolve({ ok: true, settings: legacy as typeof initial, workerApiVersion: workerApiVersion + 1 });
    await vi.advanceTimersByTimeAsync(0);
    get<HTMLButtonElement>('#settings-tab').click();
    expect(selectByLabel('下载模式').value).toBe('browser');
    expect(input('默认下载目录').value).toBe('/tmp/legacy');
    expect(selectByLabel('并发预设').value).toBe('balanced');
    expect(get<HTMLSelectElement>('select[data-provider]').value).toBe('default');
    expect(input('下载完成时通知').checked).toBe(false);
    expect(input('本地 RPC 接口地址').value).toBe(initial.rpc.aria2.endpoint);
    change(selectByLabel('生成命令'), 'aria2c');
    expect(get<HTMLElement>('.dirty-badge').hidden).toBe(false);
    expect(get('.banner').textContent).toContain('版本不匹配');
    expect(get('.banner').textContent).toContain('chrome://extensions');
    expect(get('.banner').textContent).not.toContain('Receiving end does not exist');
    expect(get('.banner').textContent).not.toContain('正在重新连接');

    send.mockResolvedValue({ ok: true, workerApiVersion, settings: { locale: 'en' } as typeof initial });
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(selectByLabel('Command').value).toBe('aria2c');
    expect(input('Default download folder').value).toBe('');
    expect(get('.banner').textContent).toContain('Reload LinkSwift');
    expect(get('.banner').textContent).toContain('reopen the popup or side panel');
    expect(connect).toHaveBeenCalledOnce();
  });

  it('recovers after a transient disconnect and clears the last error on a matching snapshot', async () => {
    vi.useFakeTimers();
    const { connect, disconnect, push } = queuePort();
    await mount();
    disconnect('Receiving end does not exist.');
    expect(get('.banner').textContent).toContain('Receiving end does not exist.');
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
    push({ reset: true, jobs: [job], removed: [] });
    expect(get('article h3').textContent).toBe(filename);
    expect(get('.banner').textContent).toBe('');
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('caps retry delays without locking out repeated worker wakeups and resets backoff on recovery', async () => {
    vi.useFakeTimers();
    const { connect, disconnect, push } = queuePort();
    await mount();
    for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      const attempts = connect.mock.calls.length;
      disconnect('Receiving end does not exist.');
      expect(get('.banner').textContent).not.toContain('chrome://extensions');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(connect).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(attempts + 1);
    }
    push({ reset: true, jobs: [job], removed: [] });
    expect(get('article h3').textContent).toBe(filename);
    expect(get('.banner').textContent).toBe('');
    disconnect('Restarting');
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(9);
  });

  it('allows manual reconnect after a context error and cancels the scheduled retry', async () => {
    vi.useFakeTimers();
    const { connect, push } = queuePort();
    connect.mockImplementationOnce(() => { throw new Error('Extension context invalidated.'); });
    await mount();
    expect(get('.banner').textContent).toContain('Extension context invalidated.');
    button('立即重连').click();
    expect(connect).toHaveBeenCalledTimes(2);
    push({ reset: true, jobs: [job], removed: [] });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(get('.banner').textContent).toBe('');
  });

  it('preserves the queue and snapshot deadline when malformed resets arrive during recovery', async () => {
    vi.useFakeTimers();
    const { connect, port, push, receive, disconnect } = queuePort();
    await mount();
    push({ reset: true, jobs: [job], removed: [] });
    const title = get('article h3');
    disconnect('Worker restarting');
    await vi.advanceTimersByTimeAsync(10_000);
    for (const data of [
      { jobs: [null] }, { jobs: [completedJob(1), null] }, { jobs: {} }, { removed: null },
      { removed: [jobId, 'invalid'] }, { reset: 1 }, { restoreError: {} }, { workerApiVersion: 'invalid' },
      { jobs: [{ ...job, provider: 'unknown' }] }, { jobs: [{ ...job, relativePath: 1 }] },
      { jobs: [{ ...job, snapshot: { ...job.snapshot, chunkCounts: null } }] },
      { jobs: [{ ...job, snapshot: completedJob(1).snapshot }] },
    ]) {
      receive({ workerApiVersion, reset: true, jobs: [], removed: [], ...data });
      expect(get('article h3')).toBe(title);
      expect(get('.banner').textContent).toContain('下载队列数据格式无效');
    }
    expect(port.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(port.disconnect).toHaveBeenCalledOnce();
    expect(get('.banner').textContent).toContain('等待下载队列快照超时');
    await vi.advanceTimersByTimeAsync(2000);
    expect(connect).toHaveBeenCalledTimes(3);
    push({ reset: true, jobs: [], removed: [] });
    expect(document.querySelector('article')).toBeNull();
    expect(get('.banner').textContent).toBe('');
  });

  it('keeps read-only views live and blocks UI writes after a mismatched port update', async () => {
    const { port, receive, push } = queuePort();
    await mount();
    push({ reset: true, jobs: [job], removed: [] });
    receive({ workerApiVersion: workerApiVersion + 1, reset: true, jobs: [], removed: [] });
    push({ reset: true, jobs: [], removed: [] });
    expect(port.disconnect).toHaveBeenCalledOnce();
    expect(get('.banner').textContent).toContain('chrome://extensions');
    expect(get('article h3').textContent).toBe(filename);
    send.mockClear();
    button('清除历史').click();
    button('暂停').click();
    await openSettings();
    change(selectByLabel('生成命令'), 'aria2c');
    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toContain('版本不匹配'));
    expect(send.mock.calls).toEqual([[{ type: 'engine.probe' }]]);
  });

  it('locks subsequent writes when the worker rejects the first write for an incompatible API', async () => {
    queuePort();
    await mount(() => ({
      ok: false, reason: 'api_version_mismatch', error: '版本不匹配', workerApiVersion: workerApiVersion + 1,
    }));
    send.mockClear();
    button('清除历史').click();
    await vi.waitFor(() => expect(button('全部继续').disabled).toBe(false));
    expect(get('.banner').textContent).toContain('chrome://extensions');
    button('全部继续').click();
    expect(send.mock.calls).toEqual([[{ type: 'queue.clearHistory', clientApiVersion }]]);
  });

  it('accepts unversioned legacy reads and preserves the last valid queue on a bad poll', async () => {
    vi.useFakeTimers();
    send.mockResolvedValueOnce({ ok: true, settings: { downloadMode: 'browser' } as typeof initial })
      .mockResolvedValueOnce({ ok: true, jobs: [job] })
      .mockResolvedValueOnce({ ok: true, workerApiVersion, jobs: [null] } as unknown as ReplyData)
      .mockResolvedValue({ ok: true, workerApiVersion: workerApiVersion + 1, jobs: [] });
    await import('../../src/ui/index');
    await vi.advanceTimersByTimeAsync(1000);
    expect(selectByLabel('下载模式').value).toBe('browser');
    expect(get('article h3').textContent).toBe(filename);
    expect(get('.banner').textContent).toContain('下载队列数据格式无效');
    button('立即重连').click();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send.mock.calls.filter(([message]) => message.type === 'queue')).toHaveLength(3);
    expect(get('.banner').textContent).toContain('chrome://extensions');
    expect(get('article h3').textContent).toBe(filename);
  });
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

  it('acknowledges valid queue deliveries and reconnects if the acknowledgement fails', async () => {
    vi.useFakeTimers();
    const { port, receive, connect } = queuePort();
    await mount();
    receive({ reset: true, deliveryId: 1, jobs: [job], removed: [] });
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ ack: 1 });
    receive({ deliveryId: 2, jobs: [null], removed: [] });
    expect(port.postMessage).toHaveBeenCalledOnce();
    port.postMessage.mockImplementationOnce(() => { throw new Error('gone'); });
    receive({ deliveryId: 3, jobs: [], removed: [jobId] });
    expect(port.disconnect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('updates the connected queue incrementally and pages only completed or canceled rows', async () => {
    const { port, push } = queuePort();
    await mount();
    const past = Array.from({ length: 55 }, (_, id) => completedJob(id));
    push({ reset: true, jobs: [job, ...past], removed: [] });
    expect(document.querySelectorAll('article')).toHaveLength(51);
    const active = get<HTMLProgressElement>('article[data-phase=downloading] progress');
    const untouched = get('article[data-phase=completed] h3');
    push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, seq: '2', committedBytes: '60' } }], removed: [] });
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

  it('coalesces live chunk pages, patches by index, keeps scroll and cancels trailing work on close', async () => {
    vi.useFakeTimers();
    const { push } = queuePort();
    const cursors: number[] = [];
    const slow = Promise.withResolvers<ReplyData>();
    const chunk = (index: number, state: 'pending' | 'committed') => ({
      index, start: String(index * 10), end: String(index * 10 + 9), attempts: 1, state,
    });
    await mount(message => {
      if (message.type !== 'chunks') return { ok: true };
      cursors.push(message.from);
      if (!message.from) return { ok: true, next: 8, chunks: [chunk(0, 'committed')] };
      if (cursors.length === 3) return slow.promise;
      return { ok: true, next: null, chunks: [chunk(8, 'pending'), chunk(9, 'pending')] };
    });
    push({ reset: true, jobs: [job], removed: [] });
    const dialog = get<HTMLDialogElement>('dialog');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };
    button('分片详情').click();
    await vi.advanceTimersByTimeAsync(0);
    button('下一页').click();
    await vi.advanceTimersByTimeAsync(0);
    const list = get<HTMLOListElement>('dialog ol');
    list.scrollTop = 107;
    const row = list.children[1];
    const segment = get('.chunk-overview').children[1];
    const progress = (bytes: string) => push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, committedBytes: bytes,
      chunkCounts: { committed: 2, pending: 1, inFlight: 1 } } }], removed: [] });
    progress('40');
    await vi.advanceTimersByTimeAsync(300);
    progress('45');
    await vi.advanceTimersByTimeAsync(199);
    expect(cursors).toEqual([0, 8]);
    expect(get('.chunk-subtitle').textContent).toContain('1 已完成');
    await vi.advanceTimersByTimeAsync(1);
    expect(cursors).toEqual([0, 8, 8]);
    progress('50');
    await vi.advanceTimersByTimeAsync(1000);
    expect(cursors).toHaveLength(3);
    slow.resolve({ ok: true, next: null, chunks: [
      { ...chunk(9, 'committed'), attempts: 3, end: '109' }, chunk(10, 'pending'),
    ] });
    await vi.advanceTimersByTimeAsync(0);
    expect(list.children[0]).toBe(row);
    expect(list.children[0].textContent).toBe('#9 · 90–109 · 已完成 · 已重试 2 次');
    expect(get('.chunk-overview').children[0]).toBe(segment);
    expect(segment.getAttribute('data-state')).toBe('committed');
    expect(get('.chunk-subtitle').textContent).toContain('2 已完成');
    expect(list.scrollTop).toBe(107);
    expect(list.children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(cursors).toEqual([0, 8, 8, 8]);
    progress('51');
    dialog.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(cursors).toHaveLength(4);
  });

  it('leaves no obsolete rows after an automatic refresh error and retries the current page', async () => {
    vi.useFakeTimers();
    const { push } = queuePort();
    let calls = 0;
    await mount(message => {
      if (message.type !== 'chunks') return { ok: true };
      if (++calls === 2) throw new Error('offline');
      return { ok: true, next: null, chunks: [
        { index: 0, start: '0', end: '99', state: calls === 1 ? 'pending' : 'committed', attempts: 1 },
      ] };
    });
    push({ reset: true, jobs: [job], removed: [] });
    const dialog = get<HTMLDialogElement>('dialog');
    dialog.showModal = () => { dialog.open = true; };
    button('分片详情').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(get('dialog li').textContent).toContain('等待中');
    push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, phase: 'completed',
      chunkCounts: { committed: 4, pending: 0, inFlight: 0 } } }], removed: [] });
    await vi.advanceTimersByTimeAsync(500);
    expect(get('dialog p').textContent).toBe('无法获取分片详情。');
    expect(document.querySelector('dialog li')).toBeNull();
    expect(get('.chunk-subtitle').textContent).toContain('4 已完成');
    button('重试', dialog).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(get('dialog li').textContent).toContain('已完成');
    expect(calls).toBe(3);
  });

  it('drops a late automatic chunk page when the user navigates away', async () => {
    vi.useFakeTimers();
    const { push } = queuePort();
    const slow = Promise.withResolvers<ReplyData>();
    let calls = 0;
    await mount(message => {
      if (message.type !== 'chunks') return { ok: true };
      if (++calls === 2) return slow.promise;
      return { ok: true, next: message.from ? null : 12, chunks: [
        { index: message.from, start: '0', end: '99', state: 'pending', attempts: 1 },
      ] };
    });
    push({ reset: true, jobs: [job], removed: [] });
    const dialog = get<HTMLDialogElement>('dialog');
    dialog.showModal = () => { dialog.open = true; };
    button('分片详情').click();
    await vi.advanceTimersByTimeAsync(0);
    push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, committedBytes: '26' } }], removed: [] });
    await vi.advanceTimersByTimeAsync(500);
    button('下一页').click();
    await vi.advanceTimersByTimeAsync(0);
    slow.resolve({ ok: false, error: 'late' });
    await vi.advanceTimersByTimeAsync(500);
    expect(get('dialog li').textContent).toContain('#12');
    expect(get('dialog p').textContent).toBe('');
    expect(calls).toBe(3);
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
    for (const action of ['resubmit', 'remove']) expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'control', jobId, action });
    await vi.waitFor(() => expect(button('移除').disabled).toBe(false));
    push({ jobs: [{ ...job, allocatedName: filename }], removed: [] });
    await new Promise(requestAnimationFrame);
    expect(get<HTMLElement>('.job-directory').hidden).toBe(true);
    expect(button('暂停').disabled).toBe(false);
    push({ jobs: [{ ...job, cancelRequested: true }], removed: [] });
    expect(get('.metric-phase').textContent).toBe('正在取消');
    expect(button('正在取消…').disabled).toBe(true);
    expect(document.querySelector('[data-control=pause]')).toBeNull();
    push({ jobs: [], removed: [jobId] });
    expect(document.querySelector('article')).toBeNull();
  });

  it('keeps retry cancel available across progress only for a failed cancellation write', async () => {
    const push = await mountQueue();
    const pending = { ...job, cancelRequested: true };
    push({ jobs: [{ ...pending, problem: 'storage' }], removed: [] });
    expect(button('正在取消…').disabled).toBe(true);
    for (const seq of ['2', '3']) {
      push({ jobs: [{ ...pending, snapshot: { ...job.snapshot!, seq }, problem: 'cancelStorage' }], removed: [] });
      expect(get('.metrics').textContent).toContain('取消请求保存失败');
      expect(button('重试取消').disabled).toBe(false);
    }
    button('重试取消').click();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'control', jobId, action: 'cancel' });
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
    expect(send).not.toHaveBeenCalledWith({ clientApiVersion, type: 'control', jobId, action: 'cancel' });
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
    for (const action of ['resume', 'cancel']) expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'control', jobId, action });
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
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'settings.update', patch: { cli: { tool: 'aria2c' } } });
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

    button('下一页', dialog).focus();
    button('下一页', dialog).click();
    await vi.waitFor(() => expect(get('dialog li').textContent).toBe('#12 · 100–199 · 下载中 · 已重试 1 次'));
    expect(document.activeElement).toBe(button('下一页', dialog));
    button('下一页', dialog).click();
    await vi.waitFor(() => expect(get('dialog li').textContent).toMatch(/^#31 ·/));
    expect(button('下一页', dialog).disabled).toBe(true);
    expect(document.activeElement).toBe(button('上一页', dialog));
    button('上一页', dialog).click();
    await vi.waitFor(() => expect(get('dialog li').textContent).toMatch(/^#12 ·/));
    expect(document.activeElement).toBe(button('上一页', dialog));
    button('返回首页', dialog).focus();
    button('返回首页', dialog).click();
    await vi.waitFor(() => expect(get('dialog p').textContent).toBe('暂无分片信息'));
    expect(cursors).toEqual([0, 12, 31, 12, 0]);
    expect(document.activeElement).toBe(button('下一页', dialog));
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
    await vi.waitFor(() => expect(get('.banner').textContent).toContain('队列读取超时。'));
    expect(get<HTMLElement>('.queue-skeleton').hidden).toBe(true);
    expect(get<HTMLElement>('.empty').hidden).toBe(false);
    button('立即重连').click();
    await vi.waitFor(() => expect(get('.banner').textContent).toBe(''));
    expect(polls).toBe(2);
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
    change(input('IDM Client ID'), 'invalid/id');
    submit();
    expect(get('.save-feedback').textContent).toContain('仅限字母');
    expect(send.mock.calls.filter(([message]) => message.type === 'settings.update')).toHaveLength(1);

    change(input('IDM Client ID'), 'fixture-id_1');
    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('设置已保存。'));
    expect(send).toHaveBeenLastCalledWith({
      clientApiVersion, type: 'settings.update', patch: expect.objectContaining({ downloadMode: 'browser', externalDownloader: 'idm' }),
      secrets: [{ key: 'idm', value: 'fixture-id_1', origin: 'http://127.0.0.1:1001' }],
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
    change(input('导出器密钥'), 'bitcomet-secret');

    change(rpc, 'idm');
    expect(document.body.textContent).toContain(idmDirectoryNotice);
    expect(() => input('下载保存目录')).toThrow();
    expect(input('IDM Client ID').value).toBe('');
    change(input('IDM Client ID'), 'idm-secret');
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
      { key: 'idm', value: 'idm-secret', origin: 'http://127.0.0.1:1001' },
      { key: 'bitcomet', value: 'bitcomet-secret', origin: 'http://127.0.0.1:9001', previousOrigin: 'http://127.0.0.1:8080' },
    ] }));
  });

  it('invalidates tests per downloader and ignores late successes, errors and finalizers across edits', async () => {
    const requests = Array.from({ length: 4 }, () => Promise.withResolvers<ReplyData>());
    let calls = 0;
    await mount(message => message.type === 'rpc.test' ? requests[calls++].promise : { ok: true });
    await openSettings();
    const target = selectByLabel('RPC 下载器');
    const test = button('测试连接');
    const status = get<HTMLElement>('.connection-status');
    const endpoint = input('本地 RPC 接口地址');
    test.click();
    expect(status.dataset.tone).toBe('loading');
    const original = endpoint.value;
    change(endpoint, 'http://127.0.0.1:6800/other');
    change(endpoint, original);
    expect(status.textContent).toBe('');
    expect(test.disabled).toBe(false);
    test.click();
    requests[0].resolve({ ok: true, connection: 'obsolete' });
    await new Promise(done => setTimeout(done, 0));
    expect(test.disabled).toBe(true);
    expect(status.dataset.tone).toBe('loading');
    const secret = input('导出器密钥');
    secret.value = 'new';
    secret.dispatchEvent(new Event('input', { bubbles: true }));
    expect(status.textContent).toBe('');
    expect(status.dataset.tone).toBeUndefined();
    test.click();
    change(target, 'motrix');
    const motrix = get('.settings-fields:not([hidden])');
    button('测试连接', motrix).click();
    change(input('导出器密钥'), 'other');
    requests[2].resolve({ ok: true, connection: 'current' });
    await vi.waitFor(() => expect(status.textContent).toContain('current'));
    requests[1].reject(new Error('obsolete'));
    requests[3].resolve({ ok: false, error: 'late' });
    await new Promise(done => setTimeout(done, 0));
    expect(status.dataset.tone).toBe('success');
    expect(motrix.querySelector('.connection-status')?.textContent).toBe('');
    change(target, 'aria2');
    change(secret, '');
    expect(status.textContent).toBe('');
    expect(calls).toBe(4);
  });

  it('clears only the changed RPC origin across windows, preserving same-origin and unrelated drafts', async () => {
    const storage = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', { runtime: { sendMessage: send }, storage: { onChanged: storage } });
    await mount();
    await openSettings();
    const sync = (endpoint: string, locale = 'zh-CN') => storage.addListener.mock.lastCall![0]({
      'linkswift.settings': { newValue: migrateSettings({ locale, rpc: { aria2: { endpoint } } }) },
    }, 'local');
    const target = selectByLabel('RPC 下载器');
    const secret = input('导出器密钥');
    change(secret, 'private-aria2');
    sync('http://127.0.0.1:16800/other');
    expect(secret.value).toBe('private-aria2');
    change(target, 'motrix');
    change(input('导出器密钥'), 'private-motrix');
    sync('http://127.0.0.1:6800/jsonrpc');
    expect(secret.value).toBe('');
    expect(input('导出器密钥').value).toBe('private-motrix');
    expect(get('.save-feedback').textContent).toContain('Aria2 · 连接地址已更改，已清除未保存的密钥');
    sync('http://127.0.0.1:6800/jsonrpc', 'en');
    expect(get('.save-feedback').textContent).toContain('Your unsaved secret was cleared');
    submit();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'settings.update', patch: {},
      secrets: [{ key: 'motrix', value: 'private-motrix', origin: 'http://127.0.0.1:16800' }],
    }));
    expect(JSON.stringify(send.mock.calls)).not.toContain('private-aria2');
  });

  it('clears a secret when an edited endpoint changes origin and checks again before test or save', async () => {
    await mount();
    await openSettings();
    const secret = input('导出器密钥');
    const endpoint = input('本地 RPC 接口地址');
    secret.value = 'private-aria2';
    secret.dispatchEvent(new Event('input', { bubbles: true }));
    change(endpoint, 'http://127.0.0.1:16800/path');
    expect(secret.value).toBe('private-aria2');
    change(endpoint, 'http://127.0.0.1:6800/path');
    expect(secret.value).toBe('');
    change(secret, 'private-probe');
    endpoint.value = 'http://127.0.0.1:6801/path';
    button('测试连接').click();
    expect(secret.value).toBe('');
    change(secret, 'private-save');
    endpoint.value = 'http://127.0.0.1:6802/path';
    submit();
    expect(secret.value).toBe('');
    expect(send.mock.calls.some(([msg]) => msg.type === 'settings.update' || msg.type === 'rpc.test')).toBe(false);
  });

  it.each(['save', 'test'])('cancels a pending %s when another window replaces the endpoint during the permission prompt', async action => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    const storage = { addListener: vi.fn(), removeListener: vi.fn() };
    const prompt = Promise.withResolvers<boolean>();
    const request = vi.fn(() => prompt.promise);
    vi.stubGlobal('chrome', { runtime: { sendMessage: send }, storage: { onChanged: storage }, permissions: { request } });
    await mount();
    await openSettings();
    change(input('本地 RPC 接口地址'), 'https://nas.example/api');
    change(input('导出器密钥'), 'private-draft');
    const trigger = button(action === 'save' ? '保存设置' : '测试连接');
    trigger.click();
    expect(request).toHaveBeenCalledExactlyOnceWith({ origins: ['https://nas.example/*'] });
    const next = migrateSettings({ rpc: { aria2: { endpoint: 'http://127.0.0.1:9999/api' } } });
    storage.addListener.mock.lastCall![0]({ 'linkswift.settings': { newValue: next } }, 'local');
    expect(input('导出器密钥').value).toBe('');
    expect(input('本地 RPC 接口地址').value).toBe('https://nas.example/api');
    prompt.resolve(true);
    await vi.waitFor(() => expect(trigger.disabled).toBe(false));
    expect(get('.save-feedback').textContent).toContain('已清除未保存的密钥');
    expect(send.mock.calls.some(([msg]) => msg.type === 'settings.update' || msg.type === 'rpc.test')).toBe(false);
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
    change(input('导出器密钥'), 'motrix-draft');
    button('测试连接', region).click();
    await vi.waitFor(() => expect(region.textContent).toContain('已连接 · Motrix · Aria2 1.37.0'));
    expect(send).toHaveBeenCalledWith({
      type: 'rpc.test', target: 'motrix',
      draft: { endpoint: 'http://127.0.0.1:16800/jsonrpc', username: '', secret: 'motrix-draft', origin: 'http://127.0.0.1:16800' },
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
    change(debugKey, 'draft-debug-key');
    toggle.click();
    expect(debugKey.closest('[hidden]')).not.toBeNull();
    toggle.click();
    expect(debugKey.value).toBe('draft-debug-key');

    submit();
    expect(get('form fieldset').hasAttribute('disabled')).toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({
      clientApiVersion, type: 'settings.update', patch: { debug: { enabled: true } },
      secrets: [{ key: 'debug', value: 'draft-debug-key', origin: 'http://127.0.0.1:17300' }],
    }));
    key.resolve({ ok: false, error: '连接密钥无效。' });
    await vi.waitFor(() => expect(get('.settings-footer [role="status"]').textContent).toBe('连接密钥无效。'));
    expect(get('form fieldset').hasAttribute('disabled')).toBe(false);
    expect(debugKey.value).toBe('draft-debug-key');
  });

  it('reports settings load errors and retries with an accessible loading state', async () => {
    const initialRead = Promise.withResolvers<ReplyData>();
    send.mockImplementation(async message => message.type === 'queue'
      ? { ok: true, workerApiVersion, jobs: [] } : { ok: true, workerApiVersion, settings: initial });
    send.mockReturnValueOnce(initialRead.promise);
    await import('../../src/ui/index');
    get<HTMLButtonElement>('#settings-tab').click();
    expect(get('#settings-panel .panel-state[role="status"]').textContent).toBe('正在加载设置…');
    initialRead.resolve({ ok: false, workerApiVersion, error: '读取失败。' });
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
    change(input('调试会话密钥'), 'draft-debug-key');
    submit();
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('写入设置失败。'));
    expect(send.mock.calls.filter(([message]) => message.type === 'settings.update')).toHaveLength(1);
  });

  it('normalizes legacy directory picker settings without reporting a host failure', async () => {
    const path = '/tmp/legacy';
    const legacy = { engine: { downloadDir: path } };
    await mount(message => message.type === 'pick_directory'
      ? { ok: true, directory: { path, cancelled: false }, settings: legacy as typeof initial }
      : { ok: true });
    await openSettings();
    const control = input('默认下载目录').closest('.directory-control')!;
    const picker = button('选择目录', control);
    picker.click();
    await vi.waitFor(() => expect(picker.disabled).toBe(false));
    expect(input('默认下载目录').value).toBe(path);
    expect(control.querySelector('.directory-feedback')!.textContent).toBe('');
    expect(control.querySelector('select')!.hidden).toBe(true);
    expect(get<HTMLElement>('.dirty-badge').hidden).toBe(true);
    send.mockResolvedValueOnce({
      ok: true, directory: { path, cancelled: false },
      settings: { ...initial, recentDirs: [path, path, 'invalid'] },
    });
    picker.click();
    await vi.waitFor(() => expect(picker.disabled).toBe(false));
    expect([...control.querySelectorAll('option')].map(option => option.value)).toEqual(['', path]);
  });

  it('clears missing or invalid recent folders in the shared directory control', () => {
    const control = directoryControl(document, '目录', '', ['/tmp/old'], async () => ({ ok: true }));
    const recent = control.wrapper.querySelector('select')!;
    for (const dirs of [undefined, null, 'invalid']) {
      control.setRecent(dirs);
      expect(recent.hidden).toBe(true);
      expect(recent.options).toHaveLength(1);
    }
  });

  it('picks directories, syncs runtime updates, tests RPC connections, and toggles secret persistence', async () => {
    let runtimeListener: ((msg: unknown, sender: chrome.runtime.MessageSender) => void) | undefined;
    vi.resetModules();
    send.mockImplementation(async (message) => {
      if (message.type === 'settings') return { ok: true, workerApiVersion, settings: initial };
      if (message.type === 'queue') return { ok: true, workerApiVersion, jobs: [] };
      if (message.type === 'pick_directory') {
        return {
          ok: true,
          workerApiVersion, directory: { path: '/tmp/picked-engine', cancelled: false },
          settings: { ...initial, engine: { ...initial.engine, downloadDir: '/tmp/picked-engine' }, recentDirs: ['/tmp/picked-engine'] },
        };
      }
      if (message.type === 'rpc.test') return { ok: true, connection: 'Aria2 1.37.0' };
      return { ok: true, workerApiVersion, settings: initial };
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
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'pick_directory', initialDir: '', persistTarget: 'engine' });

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

describe('queue filters, engine actions and locale', () => {
  it('patches only the final phase in a frame and lays out history once at the page boundary', async () => {
    vi.useFakeTimers();
    const push = await mountQueue();
    const past = Array.from({ length: 50 }, (_, i) => completedJob(i));
    push({ reset: true, jobs: [...past, job], removed: [] });
    const article = get('article');
    const untouched = get('article:nth-child(2)');
    const frames = vi.spyOn(window, 'requestAnimationFrame');
    const moves = vi.spyOn(get('.jobs'), 'insertBefore');
    const controls = vi.spyOn(get('.job-badges'), 'replaceChildren');
    const phase = (phase: NonNullable<PublicJob['snapshot']>['phase']) =>
      push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, phase } }], removed: [] });
    phase('paused');
    phase('probing');
    phase('failed');
    expect(frames).toHaveBeenCalledOnce();
    expect(controls).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    expect(get('article')).toBe(article);
    expect(article.getAttribute('data-phase')).toBe('failed');
    expect(controls).toHaveBeenCalledOnce();
    expect(moves).not.toHaveBeenCalled();
    expect(get('.count').textContent).toBe('0');
    phase('queued');
    await vi.advanceTimersByTimeAsync(20);
    expect(get('.count').textContent).toBe('1');
    phase('downloading');
    phase('completed');
    await vi.advanceTimersByTimeAsync(20);
    expect(document.querySelectorAll('article')).toHaveLength(50);
    expect(get('article:nth-child(2)')).toBe(untouched);
    expect(button('显示更多历史任务（剩余 1 个）').hidden).toBe(false);
    expect(get('.count').textContent).toBe('0');
    expect(moves).not.toHaveBeenCalled();
  });

  it('combines filters before history pagination and updates membership on live changes', async () => {
    const push = await mountQueue();
    const past = Array.from({ length: 55 }, (_, i): PublicJob => ({
      ...completedJob(i), provider: 'aliyun', name: i + '.MP4', relativePath: i ? 'clips' : 'Archive/old',
    }));
    push({ reset: true, jobs: [...past, job], removed: [] });
    const search = get<HTMLInputElement>('.queue-toolbar input');
    const [provider, status] = document.querySelectorAll<HTMLSelectElement>('.queue-toolbar select');
    const find = (value: string) => {
      search.value = value;
      search.dispatchEvent(new Event('input'));
    };
    find('archive');
    expect(get('article h3').textContent).toBe('0.MP4');
    find('mp4');
    change(provider, 'mockdrive');
    expect(document.querySelector('article')).toBeNull();
    expect(get('.empty h2').textContent).toBe('没有匹配的任务');
    find('');
    change(status, 'active');
    expect(get('article h3').textContent).toBe(filename);
    push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, phase: 'paused' } }], removed: [] });
    await new Promise(requestAnimationFrame);
    expect(document.querySelector('article')).toBeNull();
    change(status, 'paused');
    expect(get('article h3').textContent).toBe(filename);
    change(status, 'failed');
    push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, phase: 'failed', error: 'DISK_FULL' } }], removed: [] });
    await new Promise(requestAnimationFrame);
    expect(get('.metrics').textContent).toContain('磁盘空间不足');
    change(status, 'completed');
    change(provider, 'aliyun');
    expect(document.querySelectorAll('article')).toHaveLength(50);
    expect(get('.count').textContent).toBe('0');
  });

  it('updates priority in place and copies both digests while revealing only completed files', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const push = await mountQueue();
    push({ reset: true, jobs: [job], removed: [] });
    expect(get('.job-badges').textContent).toContain('range');
    expect(document.querySelector('[data-control=reveal]')).toBeNull();
    button('置顶优先').click();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'job.setPriority', jobId, priority: 'high' });
    push({ jobs: [{ ...job, snapshot: { ...job.snapshot!, priority: 'high', mode: 'stream' } }], removed: [] });
    expect(get('.job-badges').textContent).toContain('stream高优先级');
    await vi.waitFor(() => expect(button('取消置顶').disabled).toBe(false));
    button('取消置顶').click();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'job.setPriority', jobId, priority: 'normal' });
    const sha256 = 'a'.repeat(64);
    const verifiedHash = { algorithm: 'md5', value: 'b'.repeat(32) } as const;
    const done: PublicJob = { ...job, snapshot: { ...job.snapshot!, phase: 'completed', sha256, verifiedHash, skippedExisting: true } };
    push({ jobs: [done], removed: [] });
    await new Promise(requestAnimationFrame);
    expect(document.querySelector('[data-control=priority], [data-control=reveal]')).toBeNull();
    expect(get('.job-badges').textContent).toContain('已跳过已有文件');
    expect(get('.job-badges').textContent).toContain('SHA-256 ' + sha256);
    expect(get('.job-badges').textContent).toContain('已验证 MD5 ' + verifiedHash.value);
    for (const copy of document.querySelectorAll<HTMLButtonElement>('.job-badges button')) copy.click();
    expect(writeText.mock.calls).toEqual([[sha256], [verifiedHash.value]]);
    push({ jobs: [{ ...done, finalPath: '/downloads/result.bin' }], removed: [] });
    await vi.waitFor(() => expect(button('定位文件').disabled).toBe(false));
    button('定位文件').click();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'job.reveal', jobId });
  });

  it('dispatches bulk actions, handles errors, and restores the last nonzero speed', async () => {
    await mount(message => message.type === 'queue.clearHistory' ? { ok: false, error: '无法清除下载历史。' } : { ok: true });
    await openSettings();
    change(input('下载限速（MB/s，0 为不限速）'), '2.5');
    submit();
    await vi.waitFor(() => expect(button('2.5 MB/s').disabled).toBe(false));
    button('2.5 MB/s').click();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'engine.setSpeedLimit', maxBytesPerSec: 0 });
    await vi.waitFor(() => expect(button('不限速').disabled).toBe(false));
    button('不限速').click();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'engine.setSpeedLimit', maxBytesPerSec: 2621440 });
    for (const [label, type] of [['全部暂停', 'queue.pauseAll'], ['全部继续', 'queue.resumeAll'], ['清除历史', 'queue.clearHistory']]) {
      button(label).click();
      expect(send).toHaveBeenCalledWith({ clientApiVersion, type });
      await vi.waitFor(() => expect(button(label).disabled).toBe(false));
    }
    expect(get('.banner').textContent).toBe('无法清除下载历史。');
  });

  it('translates initial and live UI, preserving literal filenames and draft values', async () => {
    const storage = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', { runtime: { sendMessage: send }, storage: { onChanged: storage } });
    const english = migrateSettings({ locale: 'en' });
    send.mockImplementation(async message => message.type === 'settings' ? { ok: true, workerApiVersion, settings: english } :
      { ok: true, workerApiVersion, jobs: [{ ...job, name: '下载队列', snapshot: { ...job.snapshot!, phase: 'failed', error: 'DISK_FULL' } }] });
    await import('../../src/ui/index');
    await openSettings();
    expect(document.documentElement.lang).toBe('en');
    expect(get('#settings-tab').textContent).toBe('Settings');
    expect(get('.engine-guide summary').textContent).toBe('Install download engine');
    expect(get('.metrics').textContent).toContain('Disk full');
    expect(get('article h3').textContent).toBe('下载队列');
    change(input('Default download folder'), '/tmp/demo');
    storage.addListener.mock.lastCall![0]({ 'linkswift.settings': { newValue: initial } }, 'local');
    expect(input('默认下载目录').value).toBe('/tmp/demo');
    expect(get('.metrics').textContent).toContain('磁盘空间不足');
    expect(document.documentElement.lang).toBe('zh-CN');
  });
});

describe('performance, routing and settings tools', () => {
  it('shows engine details and clears the version warning after upgrading', async () => {
    let versionMismatch = true;
    await mount(message => message.type === 'engine.probe' ? { ok: true, engine: {
      hostName: 'host', extensionId: 'id', connected: true, versionMismatch, engineInfo: {
        engineVersion: '1.2.3', platform: 'linux', arch: 'arm64', protocolVersion: 1,
        capabilities: ['reveal', 'priority'], config: { maxBytesPerSec: '0', proxyUrl: '', concurrencyPreset: 'balanced' },
      },
    } } : { ok: true });
    await openSettings();
    await vi.waitFor(() => expect(get('.engine-info').textContent).toContain('1.2.3 · linux/arm64 · 功能 · reveal, priority'));
    expect(get<HTMLElement>('.engine-warning').hidden).toBe(false);
    versionMismatch = false;
    button('重新检测连接').click();
    await vi.waitFor(() => expect(get<HTMLElement>('.engine-warning').hidden).toBe(true));
  });

  it('validates custom proxies and saves only edited network, routing and locale fields', async () => {
    await mount();
    await openSettings();
    change(selectByLabel('代理模式'), 'custom');
    change(input('代理地址'), 'ftp://proxy.local');
    submit();
    expect(input('代理地址').getAttribute('aria-invalid')).toBe('true');
    expect(send.mock.calls.some(([m]) => m.type === 'settings.update')).toBe(false);
    change(input('代理地址'), 'socks5://proxy.local:8080');
    change(input('下载限速（MB/s，0 为不限速）'), '1.5');
    change(selectByLabel('并发预设'), 'aggressive');
    change(selectByLabel('同名文件处理'), 'skip');
    change(selectByLabel('子目录归档模板'), 'provider_date');
    input('外部下载器失败时自动切换到引擎').click();
    expect(get<HTMLDetailsElement>('details.routes').open).toBe(false);
    change(selectByLabel('夸克网盘'), 'browser');
    change(selectByLabel('语言'), 'en');
    submit();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'settings.update', patch: {
      engine: { proxyUrl: 'socks5://proxy.local:8080', maxBytesPerSec: 1572864, concurrencyPreset: 'aggressive' },
      conflictPolicy: 'skip', subdirTemplate: 'provider_date', autoFailoverToEngine: true,
      providerRoutes: { quark: 'browser' }, locale: 'en',
    } });
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('Settings saved.'));
    expect(get<HTMLElement>('.dirty-badge').hidden).toBe(true);
    for (const [mode, proxyUrl] of [['system', 'system'], ['direct', '']]) {
      change(selectByLabel('Proxy mode'), mode);
      submit();
      expect(send).toHaveBeenLastCalledWith({ clientApiVersion, type: 'settings.update', patch: { engine: { proxyUrl } } });
      await vi.waitFor(() => expect(button('Save settings').disabled).toBe(false));
    }
  });

  it.each([
    ['aria2', 'http://127.0.0.1:16800/jsonrpc', 'http://127.0.0.1/*'],
    ['aria2', 'https://nas.example:9443/jsonrpc', 'https://nas.example:9443/*'],
    ['motrix', 'http://192.168.1.5:16800/api', 'http://192.168.1.5:16800/*'],
  ])('requests only the %s endpoint %s synchronously for test and save', async (target, url, origin) => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    const request = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    vi.stubGlobal('chrome', { runtime: { sendMessage: send }, permissions: { request } });
    await mount();
    await openSettings();
    change(selectByLabel('自动模式的外部下载器'), target);
    change(input('本地 RPC 接口地址'), url);
    const test = button('测试连接', get('.settings-fields:not([hidden])'));
    test.click();
    expect(request).toHaveBeenNthCalledWith(1, { origins: [origin] });
    await vi.waitFor(() => expect(test.disabled).toBe(false));
    expect(send.mock.calls.some(([m]) => m.type === 'rpc.test')).toBe(false);
    test.click();
    expect(request).toHaveBeenNthCalledWith(2, { origins: [origin] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'rpc.test', target, draft: { endpoint: url, username: '' } }));
    submit();
    expect(request).toHaveBeenNthCalledWith(3, { origins: [origin] });
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('设置已保存。'));
  });

  it('rolls back denied notifications and never requests permission when disabling', async () => {
    const request = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    vi.stubGlobal('chrome', { runtime: { sendMessage: send }, permissions: { request } });
    await mount();
    await openSettings();
    const complete = input('下载完成时通知');
    complete.click();
    expect(request).toHaveBeenCalledWith({ permissions: ['notifications'] });
    expect(button('保存设置').disabled).toBe(true);
    await vi.waitFor(() => expect(complete.checked).toBe(false));
    expect(get('.save-feedback').textContent).toContain('未获通知权限');
    const error = input('下载失败时通知');
    error.click();
    await vi.waitFor(() => expect(error.disabled).toBe(false));
    submit();
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'settings.update', patch: { notifications: { onError: true } } });
    await vi.waitFor(() => expect(button('保存设置').disabled).toBe(false));
    error.click();
    expect(request).toHaveBeenCalledTimes(2);
  });

  async function importSettings(settings: typeof initial, permissions: { contains: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> }) {
    vi.stubGlobal('chrome', { runtime: { sendMessage: send }, permissions });
    await mount(message => message.type === 'settings.import' ? { ok: true, settings } : { ok: true });
    await openSettings();
    const file = input('导入配置');
    Object.defineProperty(file, 'files', { value: [{ text: async () => JSON.stringify(settings) }] });
    file.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(get('form fieldset').hasAttribute('disabled')).toBe(false));
    expect(permissions.request).not.toHaveBeenCalled();
    return get<HTMLElement>('.settings-callout[role="status"]');
  }

  it('audits imported notifications, routed and custom hosts and requests only missing grants on click', async () => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    const { migrateSettings } = await import('../../src/worker/settings');
    const loopback = 'http://127.0.0.1/*';
    const remote = 'https://nas.example:9443/*';
    const lan = 'http://192.168.0.7:6800/*';
    const granted = new Set([lan]);
    const contains = vi.fn(async (item: chrome.permissions.Permissions) =>
      granted.has(item.origins?.[0] ?? item.permissions![0]));
    const request = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const status = await importSettings(migrateSettings({
      locale: 'en', notifications: { onError: true, onComplete: true },
      externalDownloader: 'aria2', providerRoutes: { quark: 'abdm', uc: 'idm' }, debug: { enabled: true },
      rpc: { aria2: { endpoint: 'https://nas.example:9443/jsonrpc' }, motrix: { endpoint: 'http://192.168.0.7:6800/api' } },
    }), { contains, request });
    expect(contains.mock.calls).toEqual([
      [{ permissions: ['notifications'] }], [{ origins: [remote] }], [{ origins: [lan] }], [{ origins: [loopback] }],
    ]);
    expect(status.textContent).toContain('Desktop notifications');
    expect(status.textContent).toContain('https://nas.example:9443');
    expect(status.textContent).toContain('http://127.0.0.1');
    expect(status.textContent).not.toMatch(/192\.168|jsonrpc/);
    const grant = button('Grant missing permissions');
    grant.click();
    expect(request).toHaveBeenCalledExactlyOnceWith({ permissions: ['notifications'], origins: [remote, loopback] });
    expect(grant.disabled).toBe(true);
    await vi.waitFor(() => expect(status.textContent).toContain('still missing'));
    granted.add(remote);
    granted.add('notifications');
    grant.click();
    await vi.waitFor(() => expect(grant.disabled).toBe(false));
    expect(status.textContent).not.toMatch(/Desktop notifications|nas\.example/);
    expect(status.textContent).toContain('127.0.0.1');
    granted.add(loopback);
    grant.click();
    expect(request).toHaveBeenLastCalledWith({ origins: [loopback] });
    await vi.waitFor(() => expect(status.textContent).toBe('All required permissions have been granted.'));
    expect(grant.hidden).toBe(true);
  });

  it('checks only notifications in classroom and keeps the Chinese retry action after a dismissed prompt', async () => {
    const contains = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(false).mockResolvedValue(true);
    const request = vi.fn().mockRejectedValueOnce(new Error('dismissed')).mockResolvedValue(true);
    const status = await importSettings(migrateSettings({
      notifications: { onComplete: true }, externalDownloader: 'aria2',
    }), { contains, request });
    expect(contains).toHaveBeenCalledExactlyOnceWith({ permissions: ['notifications'] });
    expect(status.textContent).toContain('桌面通知');
    const grant = button('授予缺少的权限');
    grant.click();
    expect(request).toHaveBeenCalledExactlyOnceWith({ permissions: ['notifications'] });
    await vi.waitFor(() => expect(status.textContent).toContain('仍缺少以下权限'));
    grant.click();
    await vi.waitFor(() => expect(status.textContent).toBe('所需权限已全部授予。'));
    expect(grant.hidden).toBe(true);
    expect(input('下载完成时通知').checked).toBe(true);
  });

  it('skips unused live defaults and hides the permission notice when all configured origins are granted', async () => {
    vi.stubGlobal('__LINKSWIFT_PROFILE__', 'live');
    const { migrateSettings } = await import('../../src/worker/settings');
    const contains = vi.fn().mockResolvedValue(true);
    const status = await importSettings(migrateSettings({
      rpc: { motrix: { endpoint: 'https://nas.example:9443/jsonrpc' } },
    }), { contains, request: vi.fn() });
    expect(contains).toHaveBeenCalledExactlyOnceWith({ origins: ['https://nas.example:9443/*'] });
    expect(status.hidden).toBe(true);
    expect(button('授予缺少的权限').hidden).toBe(true);
  });

  it('downloads JSON with secrets opt-in and refreshes the form only on successful import', async () => {
    const downloads: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const create = vi.fn(() => 'blob:fixture');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = vi.fn();
    });
    await mount(message => message.type === 'settings.import'
      ? { ok: true, settings: migrateSettings({ conflictPolicy: 'overwrite' }) } : { ok: true, json: '{"version":2}' });
    await openSettings();
    expect(input('包含密钥（明文）').checked).toBe(false);
    button('导出脱敏诊断包').click();
    button('导出配置').click();
    await vi.waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenCalledWith({ type: 'diagnostics.export' });
    expect(send).toHaveBeenCalledWith({ type: 'settings.export', includeSecrets: false });
    input('包含密钥（明文）').click();
    button('导出配置').click();
    expect(send).toHaveBeenCalledWith({ type: 'settings.export', includeSecrets: true });
    await vi.waitFor(() => expect(downloads).toEqual(['linkswift-diagnostics.json', 'linkswift-settings.json', 'linkswift-settings.json']));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/json' }));
    click.mockRestore();
    const file = input('导入配置');
    const upload = (text: string) => {
      Object.defineProperty(file, 'files', { configurable: true, value: [{ text: async () => text }] });
      file.dispatchEvent(new Event('change', { bubbles: true }));
    };
    upload('bad JSON');
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toContain('无法导入'));
    expect(selectByLabel('同名文件处理').value).toBe('rename');
    upload('{"conflictPolicy":"overwrite"}');
    await vi.waitFor(() => expect(get('.save-feedback').textContent).toBe('配置已导入。'));
    expect(send).toHaveBeenCalledWith({ clientApiVersion, type: 'settings.import', data: { conflictPolicy: 'overwrite' } });
    expect(selectByLabel('同名文件处理').value).toBe('overwrite');
  });
});
