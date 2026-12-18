import './style.css';
import { providerNames } from '../shared/download-controls';
import { formatBytes, hashNames, megabyte, numberFormat } from '../shared/format';
import { ui } from '../shared/i18n';
import type { Settings } from '../worker/settings';

import type { Chunk, ErrorCode, HashAlgorithm, Phase, Snapshot } from '@linkswift/protocol';
import { engineInstallGuide } from '../shared/engine-install';
import { apiMismatchReply, isQueueChanges, isReadOnlyRequest, WORKER_API_VERSION } from '../shared/messages';
import type { PublicJob, ReplyData, SettingsDirectoryUpdate, UIMessage } from '../shared/messages';
import { settingsKey } from '../worker/settings';
import { loadSettings } from './settings';
import type { SettingsPanel } from './settings';

const { t } = ui;
const phases: Record<Phase, string> = {
  queued: '排队中',
  probing: '探测中',
  downloading: '下载中',
  paused: '已暂停',
  needs_source: '需要重新获取直链',
  verifying: '校验中',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消',
};
const chunkStates: Record<Chunk['state'], string> = {
  pending: '等待中',
  in_flight: '下载中',
  committed: '已完成',
};
const problems: Record<NonNullable<PublicJob['problem']>, string> = {
  engine: '正在等待下载引擎响应',
  offline: '引擎连接已断开',
  cancelStorage: '取消请求保存失败，请重试取消',
  storage: '扩展无法保存任务状态，请检查浏览器存储空间',
  source: '请打开原网盘或分享页，登录后点击继续',
};
const engineErrors: Record<ErrorCode, string> = {
  INVALID: '请求参数无效',
  DENIED: '引擎拒绝访问该地址',
  NOT_FOUND: '下载任务或文件不存在',
  CONFLICT: '本地文件名冲突',
  AUTH_EXPIRED: '登录状态或直链已过期',
  SOURCE_CHANGED: '源文件已变更',
  RANGE_INVALID: '分片范围异常',
  RETRY_EXHAUSTED: '重试次数已用尽',
  IO: '磁盘读写或状态异常',
  DISK_FULL: '磁盘空间不足',
  HASH_MISMATCH: '文件校验失败（SHA-256 不一致）',
};
const app = document.querySelector<HTMLElement>('#app')!;
const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};

const svgNamespace = 'http://www.w3.org/2000/svg';
function svgIcon(paths: string[], size = 14) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(svgNamespace, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

async function send(message: UIMessage): Promise<ReplyData> {
  const readOnly = isReadOnlyRequest(message.type);
  if (reloadRequired && !readOnly) return apiMismatchReply();
  const request = readOnly ? message : { ...message, clientApiVersion: WORKER_API_VERSION };
  const reply: ReplyData = await chrome.runtime.sendMessage(request);
  // Poll replies must pass the connection generation check first.
  if (message.type !== 'queue') checkWorkerVersion(reply);
  return reply;
}
const action = (label: string, run: () => void) => {
  const node = element('button', label);
  node.type = 'button';
  node.onclick = run;
  return node;
};

function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 KiB/s';
  const kib = bytesPerSecond / 1024;
  return kib >= 1024 ? `${numberFormat.format(kib / 1024)} MiB/s` : `${numberFormat.format(kib)} KiB/s`;
}
function formatEta(etaSeconds: number): string {
  const total = Math.max(1, Math.ceil(etaSeconds));
  if (ui.en) {
    const h = Math.floor(total / 3600);
    const m = Math.floor(total / 60) % 60;
    return (h ? h + 'h ' + m + 'm' : m ? m + 'm ' + total % 60 + 's' : total + 's') + ' left';
  }
  if (total < 60) return `剩余 ${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `剩余 ${minutes} 分 ${seconds} 秒` : `剩余 ${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `剩余 ${hours} 小时 ${remMinutes} 分` : `剩余 ${hours} 小时`;
}

const status = element('p');
status.className = 'banner';
status.setAttribute('role', 'status');
let restoreError = '';
let pollError = '';
let actionError = '';
let reloadRequired = false;
let queueDetail = '';
const reconnect = action('', () => {
  disconnectQueue();
  connectQueue();
});
function syncBanner() {
  const messages = reloadRequired
    ? ['扩展界面与后台服务版本不匹配。请在浏览器扩展管理页（chrome://extensions）重新加载 LinkSwift，然后重新打开弹窗或侧边栏。', restoreError]
    : [restoreError, actionError || pollError, queueDetail];
  const canReconnect = !reloadRequired && !!(pollError || queueDetail);
  const message = messages.filter(Boolean).map(t).join(' ') + (canReconnect ? ' ' : '');
  if (canReconnect) reconnect.textContent = t('立即重连');
  if (status.firstChild?.textContent === message && reconnect.isConnected === canReconnect) return;
  status.textContent = message;
  if (canReconnect) status.append(reconnect);
}

const header = element('header');
header.className = 'app-header';
const brand = element('div');
brand.className = 'brand';
const mark = element('img');
mark.src = './icons/128.png';
mark.alt = '';
mark.width = mark.height = 26;
brand.append(mark, element('h1', 'LinkSwift'));
header.append(brand);

if (document.body.classList.contains('popup')) {
  let windowId: number | undefined;
  const open = action('打开侧边栏', () => {
    if (windowId === undefined) return;
    void chrome.sidePanel.open({ windowId }).catch(() => {
      actionError = '无法打开侧边栏。';
      syncBanner();
    });
  });
  ui.label(open.firstChild!, '打开侧边栏');
  open.prepend(svgIcon(['M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z', 'M14 3v18']));
  open.className = 'ghost-button';
  open.disabled = true;
  void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    windowId = tab?.windowId;
    open.disabled = windowId === undefined;
  }).catch(() => undefined);
  header.append(open);
}

const nav = element('div');
nav.className = 'segmented';
nav.setAttribute('role', 'tablist');
nav.setAttribute('aria-label', 'LinkSwift');
const queue = element('section');
const settings: SettingsPanel = element('section');
const engine = engineInstallGuide(document, () => send({ type: 'engine.probe' }));
const panels = [queue, settings];
const tabs = ['下载队列', '设置'].map((label, index) => {
  const panel = panels[index];
  const tab = action(label, () => activateTab(index));
  ui.label(tab.firstChild!, label);
  tab.id = index === 0 ? 'queue-tab' : 'settings-tab';
  panel.id = index === 0 ? 'queue-panel' : 'settings-panel';
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-controls', panel.id);
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', tab.id);
  panel.tabIndex = 0;
  nav.append(tab);
  return tab;
});
let checkedEngine = false;
function activateTab(index: number, focus = false) {
  if (index === 1 && !checkedEngine) {
    checkedEngine = true;
    void engine.check();
  }
  tabs.forEach((tab, i) => {
    tab.setAttribute('aria-selected', String(i === index));
    tab.tabIndex = i === index ? 0 : -1;
    panels[i].hidden = i !== index;
  });
  if (focus) tabs[index].focus();
}
nav.onkeydown = (event) => {
  const index = tabs.findIndex((tab) => tab === event.target);
  if (index < 0) return;
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowRight':
      activateTab(1 - index, true);
      break;
    case 'Home':
      activateTab(0, true);
      break;
    case 'End':
      activateTab(1, true);
      break;
    default:
      return;
  }
  event.preventDefault();
};
const badge = element('span');
badge.className = 'count';
badge.hidden = true;
badge.setAttribute('aria-hidden', 'true');
tabs[0].append(badge);

const jobList = element('div');
jobList.className = 'jobs';

const skeleton = element('div');
skeleton.className = 'queue-skeleton';
skeleton.setAttribute('aria-hidden', 'true');
for (let i = 0; i < 2; i++) {
  const card = element('div');
  card.className = 'skeleton-card';
  const titleBar = element('div');
  titleBar.className = 'skeleton-bar title';
  const trackBar = element('div');
  trackBar.className = 'skeleton-bar track';
  const metaBar = element('div');
  metaBar.className = 'skeleton-bar meta';
  const actionsBar = element('div');
  actionsBar.className = 'skeleton-bar actions';
  card.append(titleBar, trackBar, metaBar, actionsBar);
  skeleton.append(card);
}

const empty = element('div');
empty.className = 'empty';
empty.hidden = true;
const svg = document.createElementNS(svgNamespace, 'svg');
svg.setAttribute('viewBox', '0 0 24 24');
svg.setAttribute('aria-hidden', 'true');
const path = document.createElementNS(svgNamespace, 'path');
path.setAttribute('d', 'M12 3v12m-4-4 4 4 4-4M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4');
svg.append(path);
empty.append(svg, element('h2', '当前队列为空'), element('p', '在网盘页面勾选文件，然后点击 LinkSwift 添加下载。'));
const toolbar = element('div');
toolbar.className = 'queue-toolbar';
const search = element('input');
search.type = 'search';
ui.bind(search, () => {
  search.placeholder = t('搜索文件名或路径');
  search.setAttribute('aria-label', search.placeholder);
});
function filter(options: Record<string, string>) {
  const select = element('select');
  for (const [value, label] of Object.entries(options)) {
    const option = new Option(label, value);
    ui.label(option, label);
    select.add(option);
  }
  ui.bind(select, () => select.setAttribute('aria-label', t(options.all)));
  select.onchange = filterChanged;
  return select;
}
const provider = filter({ all: '全部网盘', ...providerNames });
const phaseFilter = filter({ all: '全部状态', active: '进行中', paused: '已暂停', completed: '已完成', failed: '失败' });
search.oninput = filterChanged;
function filterChanged() {
  visibleHistory = historyPage;
  renderQueue();
}
let limit = 0;
let lastLimit = 5 * megabyte;
const speed = action('', async () => {
  const maxBytesPerSec = limit ? 0 : lastLimit;
  speed.disabled = true;
  const reply = await request({ type: 'engine.setSpeedLimit', maxBytesPerSec });
  if (reply?.ok) {
    if (reply.settings) settings.onlinkswiftSettings?.(reply.settings);
    else showLimit(maxBytesPerSec);
  }
  speed.disabled = false;
});
function showLimit(value: number) {
  limit = value;
  if (limit) lastLimit = limit;
  speed.textContent = limit ? limit / megabyte + ' MB/s' : t('不限速');
  speed.title = limit ? t('不限速') : lastLimit / megabyte + ' MB/s';
  speed.setAttribute('aria-pressed', String(!!limit));
}
showLimit(0);
const bulk = element('div');
bulk.className = 'controls';
const commands = [
  ['queue.pauseAll', '全部暂停'], ['queue.resumeAll', '全部继续'], ['queue.clearHistory', '清除历史'],
] as const;
const bulkButtons = commands.map(([type, label]) => {
  const button = action('', async () => {
    for (const node of bulkButtons) node.disabled = true;
    await request({ type });
    for (const node of bulkButtons) node.disabled = false;
  });
  ui.bind(button, () => {
    button.textContent = t(label);
    if (type === 'queue.clearHistory') button.title = t('清除已完成和已取消的任务');
  });
  return button;
});
bulk.append(speed, ...bulkButtons);
toolbar.append(search, provider, phaseFilter, bulk);
queue.append(toolbar, skeleton, jobList, empty);
app.append(header, nav, status, queue, settings);

const history = new Map<string, ReturnType<typeof createJob>>();
const terminal = new Set<Phase>(['completed', 'failed', 'canceled']);
const pausable = new Set<Phase>(['queued', 'probing', 'downloading']);
type Command = Extract<UIMessage, { type: 'control' }>['action'];
type ControlKey = Command | 'details' | 'reveal' | 'priority';

function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

// Keep the text separators for assistive technology without making them flex/grid items.
function separator(text = ' · ') {
  const node = element('i', text);
  node.className = 'sr-only';
  return node;
}

function createMetrics(node: HTMLElement) {
  const phase = element('span');
  phase.className = 'metric-phase';
  node.append(phase);
  function metric(className = '') {
    const divider = separator('');
    const value = element('span');
    if (className) value.className = className;
    node.append(divider, value);
    return (text: string) => {
      if (value.textContent === text) return;
      setText(divider, text ? ' · ' : '');
      value.textContent = text;
    };
  }
  return {
    phase, problem: metric('metric-error'), error: metric('metric-error'), bytes: metric(),
    percent: metric('metric-percent'), speed: metric(), eta: metric(), chunks: metric(),
  };
}

function createJob(job: PublicJob) {
  const node = element('article');
  const heading = element('div');
  heading.className = 'job-heading';
  const state = element('span');
  state.className = 'pill';
  state.setAttribute('aria-hidden', 'true');
  const title = element('h3', job.name);
  heading.append(title, state);
  const progress = element('progress');
  const metrics = element('p');
  metrics.className = 'metrics';
  const controls = element('div');
  controls.className = 'controls';
  const directory = element('div');
  directory.className = 'job-directory';
  const badges = element('div');
  badges.className = 'job-badges';
  const pending = new Set<ControlKey>();
  const buttons = new Map<ControlKey, HTMLButtonElement>();
  node.append(heading, directory, badges, progress, metrics, controls);
  return { node, job, title, controls, directory, badges, metrics: createMetrics(metrics), progress, state, pending, buttons };
}

function renderControls(item: ReturnType<typeof createJob>) {
  const { job, controls, pending, buttons } = item;
  const phase = job.snapshot?.phase;
  const focused = document.activeElement instanceof HTMLButtonElement && controls.contains(document.activeElement)
    ? document.activeElement
    : null;
  const focusedKey = focused ? ([...buttons.entries()].find(([, btn]) => btn === focused)?.[0] ?? null) : null;

  const desired: { key: ControlKey; label: string; className?: string; disabled: boolean; run: () => void }[] = [];
  function command(key: Command, label: string, pendingLabel: string, danger = false) {
    desired.push({
      key, label: pending.has(key) ? pendingLabel : label,
      className: danger ? 'danger-button' : 'tint-button',
      disabled: pending.size > 0,
      run: () => void control(item, key),
    });
  }
  if (job.missing) {
    command('resubmit', '重新提交', '正在重新提交…');
    command('remove', '移除', '正在移除…', true);
  } else if (job.cancelRequested) {
    if (job.problem === 'cancelStorage') command('cancel', '重试取消', '正在取消…', true);
    else desired.push({ key: 'cancel', label: '正在取消…', disabled: true, run: () => undefined });
  } else {
    if (phase && pausable.has(phase)) command('pause', '暂停', '正在暂停…');
    if (!phase || phase === 'paused' || phase === 'needs_source' || phase === 'failed') {
      command('resume', '继续', '正在继续…');
    }
    if (!phase || phase === 'failed' || !terminal.has(phase)) command('cancel', '取消', '正在取消…', true);
  }
  if (job.snapshot && !job.missing) {
    // v1 hosts keep the published name private and resolve it by job ID on reveal.
    if (phase === 'completed' && (job.finalPath || job.snapshot.finalPath || job.snapshot.saveDir || job.saveDir)) {
      desired.push({ key: 'reveal', label: '定位文件', disabled: !!pending.size, run: () => void control(item, 'reveal') });
    }
    if (phase && !terminal.has(phase) && !job.cancelRequested) {
      desired.push({ key: 'priority', label: job.snapshot.priority === 'high' ? '取消置顶' : '置顶优先',
        disabled: !!pending.size, run: () => void control(item, 'priority') });
    }
    desired.push({
      key: 'details',
      label: '分片详情',
      className: 'details-button',
      disabled: false,
      run: () => void openChunks(item.job, buttons.get('details') ?? null),
    });
  }

  const desiredKeys = new Set(desired.map(({ key }) => key));
  for (const [key, btn] of buttons) {
    if (!desiredKeys.has(key)) {
      btn.remove();
      buttons.delete(key);
    }
  }

  desired.forEach((spec, index) => {
    const label = t(spec.label);
    let btn = buttons.get(spec.key);
    if (!btn) {
      btn = action(label, spec.run);
      btn.dataset.control = spec.key;
      buttons.set(spec.key, btn);
    } else {
      setText(btn, label);
      btn.onclick = spec.run;
    }
    btn.className = spec.className ?? '';
    btn.disabled = spec.disabled;
    if (controls.children[index] !== btn) controls.insertBefore(btn, controls.children[index] ?? null);
  });

  if (focused && (!focused.isConnected || focused.disabled)) {
    const successorKey: ControlKey | null = focusedKey === 'pause' ? 'resume' : focusedKey === 'resume' ? 'pause' : null;
    const target = (successorKey ? buttons.get(successorKey) : undefined)
      ?? [...buttons.values()].find((btn) => !btn.disabled);
    if (target && !target.disabled) target.focus();
  }
}

async function request(message: UIMessage) {
  try {
    const result = await send(message);
    if (!result.ok && result.restoreError) restoreError = result.restoreError;
    actionError = result.ok || result.restoreError ? '' : result.error;
    return result;
  } catch {
    actionError = 'LinkSwift 暂不可用。';
  } finally {
    syncBanner();
  }
}

async function control(item: ReturnType<typeof createJob>, command: Exclude<ControlKey, 'details'>) {
  if (item.pending.size) return;
  const button = document.activeElement;
  const jobId = item.job.id;
  item.pending.add(command);
  renderControls(item);
  try {
    if (command === 'priority') {
      const priority = item.job.snapshot?.priority === 'high' ? 'normal' : 'high';
      await request({ type: 'job.setPriority', jobId, priority });
    } else if (command === 'reveal') await request({ type: 'job.reveal', jobId });
    else await request({ type: 'control', jobId, action: command });
  } finally {
    item.pending.clear();
    renderControls(item);
    if (document.activeElement === document.body && button instanceof HTMLButtonElement && !button.isConnected) {
      item.controls.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    }
  }
}

const chunkDialog = element('dialog');
chunkDialog.className = 'chunk-dialog';
const chunkHeader = element('header');
chunkHeader.className = 'chunk-header';
const chunkTitleWrap = element('div');
chunkTitleWrap.className = 'chunk-title-wrap';
const chunkTitle = element('h2', '分片详情');
chunkTitle.id = 'chunk-dialog-title';
const chunkSubtitle = element('div');
chunkSubtitle.className = 'chunk-subtitle';
chunkTitleWrap.append(chunkTitle, chunkSubtitle);
chunkHeader.append(chunkTitleWrap);
chunkDialog.setAttribute('aria-labelledby', chunkTitle.id);

const chunkStatus = element('p');
chunkStatus.className = 'panel-state';
chunkStatus.setAttribute('role', 'status');
const chunkOverview = element('div');
chunkOverview.className = 'chunk-overview';
chunkOverview.setAttribute('aria-hidden', 'true');
const chunkList = element('ol');
const chunkFooter = element('footer');
chunkFooter.className = 'controls';
const chunkPage = element('span');
chunkPage.className = 'chunk-page';
const chunkRetry = action('重试', () => undefined);
chunkRetry.className = 'chunk-retry';
chunkRetry.hidden = true;
const first = action('返回首页', () => undefined);
const previous = action('上一页', () => undefined);
const next = action('下一页', () => undefined);
const pagination = [first, previous, next];
for (const button of pagination) button.className = 'ghost-button';
const close = action('关闭', () => chunkDialog.close());
for (const node of [chunkTitle, chunkRetry, first, previous, next, close]) ui.label(node, node.textContent!);
chunkFooter.append(chunkPage, chunkRetry, first, previous, next, close);
chunkDialog.append(chunkHeader, chunkStatus, chunkOverview, chunkList, chunkFooter);
document.body.append(chunkDialog);
let chunkRequest = 0;
let chunkPages: number[] = [];
let chunkTimer: number | undefined;
let chunkLoading = false;
let chunkDirty = false;
let displayedJob: PublicJob | undefined;
const chunkRows = new Map<number, ReturnType<typeof createChunk>>();
let chunkJobId: string | undefined;
let chunkOpener: HTMLButtonElement | null = null;

function stopChunkRefresh() {
  window.clearTimeout(chunkTimer);
  chunkTimer = undefined;
  chunkRequest++;
  displayedJob = undefined;
  chunkJobId = undefined;
}

chunkDialog.addEventListener('close', () => {
  if (chunkDialog.open) return;
  stopChunkRefresh();
  if (chunkOpener?.isConnected) chunkOpener.focus();
  chunkOpener = null;
});

function openChunks(job: PublicJob, opener: HTMLButtonElement | null) {
  chunkOpener = opener;
  chunkJobId = job.id;
  void loadChunks(job.id, [0]);
}

function formatChunkCounts(counts: Snapshot['chunkCounts'], overview = false) {
  const { committed, inFlight, pending } = counts;
  if (ui.en) return `${committed} ${overview ? 'completed' : 'saved'} / ${inFlight} transferring / ${pending} pending`;
  return `${committed} ${overview ? '已完成' : '已落盘'} / ${inFlight} 传输中 / ${pending} 等待`;
}

function updateChunkSummary(job: PublicJob) {
  displayedJob = job;
  const counts = job.snapshot?.chunkCounts;
  setText(chunkSubtitle, job.name + (counts ? ' · ' + formatChunkCounts(counts, true) : ''));
}

function scheduleChunkRefresh() {
  if (chunkLoading || chunkTimer !== undefined) return;
  chunkTimer = window.setTimeout(() => {
    chunkTimer = undefined;
    if (chunkJobId && chunkDialog.open) void loadChunks(chunkJobId, chunkPages, true);
  }, 500);
}

function updateChunks(job: PublicJob, previous?: PublicJob) {
  const before = previous?.snapshot;
  const after = job.snapshot;
  const a = before?.chunkCounts;
  const b = after?.chunkCounts;
  if (before?.phase !== after?.phase || before?.committedBytes !== after?.committedBytes ||
      before?.totalBytes !== after?.totalBytes || a?.committed !== b?.committed ||
      a?.pending !== b?.pending || a?.inFlight !== b?.inFlight) {
    chunkDirty = true;
    scheduleChunkRefresh();
  }
  // Publish the counts together with their page, including during a slow refresh.
  if ((!chunkDirty && !chunkLoading) || !chunkRows.size) updateChunkSummary(job);
}

async function loadChunks(jobId: string, pages: number[], refresh = false) {
  window.clearTimeout(chunkTimer);
  chunkTimer = undefined;
  chunkPages = pages;
  chunkDirty = false;
  chunkLoading = true;
  const request = ++chunkRequest;
  const job = allJobs.get(jobId)!;
  const from = pages[pages.length - 1];
  const focused = pagination.findIndex(button => button === document.activeElement);
  if (!refresh) {
    ui.bind(chunkPage, () => { chunkPage.textContent = ui.en ? `Page ${pages.length}` : `第 ${pages.length} 页`; });
    chunkRows.clear();
    chunkOverview.replaceChildren();
    chunkList.replaceChildren();
    chunkList.scrollTop = 0;
    updateChunkSummary(job);
    ui.label(chunkStatus, '正在加载分片…');
    chunkStatus.dataset.tone = '';
    chunkRetry.hidden = true;
    first.disabled = previous.disabled = next.disabled = true;
  }
  chunkList.setAttribute('aria-busy', 'true');
  if (!chunkDialog.open) {
    chunkDialog.showModal();
    close.focus();
  }
  let result: ReplyData;
  try {
    result = await send({ type: 'chunks', jobId, from });
  } catch {
    result = { ok: false, error: '无法获取分片详情。' };
  }
  if (request !== chunkRequest || !chunkDialog.open) return;
  chunkLoading = false;
  chunkList.removeAttribute('aria-busy');
  if (chunkDirty) scheduleChunkRefresh();
  const chunks = result.ok ? result.chunks ?? [] : [];
  ui.label(chunkStatus, !result.ok ? result.error : chunks.length ? '' : '暂无分片信息');
  chunkStatus.dataset.tone = result.ok ? '' : 'error';
  chunkRetry.hidden = result.ok;
  chunkRetry.onclick = () => void loadChunks(jobId, pages);
  patchChunks(chunks);
  updateChunkSummary(chunkDirty && chunks.length ? job : allJobs.get(jobId)!);
  first.disabled = previous.disabled = pages.length === 1;
  first.onclick = () => void loadChunks(jobId, [0]);
  previous.onclick = () => void loadChunks(jobId, pages.slice(0, -1));
  const cursor = result.ok ? result.next : null;
  next.disabled = typeof cursor !== 'number' || cursor <= from;
  if (typeof cursor === 'number' && cursor > from) {
    next.onclick = () => void loadChunks(jobId, [...pages, cursor]);
  }
  if (focused >= 0 && (document.activeElement === document.body || document.activeElement === pagination[focused])) {
    const nearest = pagination.filter(button => !button.disabled)
      .sort((a, b) => Math.abs(pagination.indexOf(a) - focused) - Math.abs(pagination.indexOf(b) - focused))[0];
    (nearest ?? (result.ok ? close : chunkRetry)).focus({ preventScroll: true });
  }
}

function createChunk(index: number) {
  const node = element('li');
  const label = element('span', `#${index}`);
  label.className = 'chunk-index';
  const range = element('span');
  range.className = 'chunk-range';
  const state = element('span');
  state.className = 'pill';
  const retries = element('span');
  retries.className = 'chunk-retries';
  node.append(label, separator(), range, separator(), state, separator(), retries);
  const segment = element('span');
  let previous: Chunk | undefined;
  function patch(chunk: Chunk) {
    if (previous?.start !== chunk.start || previous.end !== chunk.end) {
      setText(range, `${chunk.start}–${chunk.end}`);
      segment.style.flexGrow = String(BigInt(chunk.end) - BigInt(chunk.start) + 1n);
    }
    if (previous?.state !== chunk.state) {
      segment.dataset.state = chunk.state;
      ui.label(state, chunkStates[chunk.state]);
      state.dataset.phase = { pending: 'queued', in_flight: 'downloading', committed: 'completed' }[chunk.state];
    }
    if (previous?.attempts !== chunk.attempts) {
      const n = Math.max(0, chunk.attempts - 1);
      ui.bind(retries, () => { retries.textContent = ui.en ? `Retries: ${n}` : `已重试 ${n} 次`; });
    }
    previous = chunk;
  }
  return { node, segment, patch };
}

function patchChunks(chunks: Chunk[]) {
  const scroll = chunkList.scrollTop;
  const ids = new Set(chunks.map(chunk => chunk.index));
  for (const [id, row] of chunkRows) {
    if (ids.has(id)) continue;
    row.node.remove();
    row.segment.remove();
    chunkRows.delete(id);
  }
  for (const [i, chunk] of chunks.entries()) {
    const row = chunkRows.get(chunk.index) ?? createChunk(chunk.index);
    chunkRows.set(chunk.index, row);
    row.patch(chunk);
    if (chunkList.children[i] !== row.node) {
      chunkList.insertBefore(row.node, chunkList.children[i] ?? null);
      chunkOverview.insertBefore(row.segment, chunkOverview.children[i] ?? null);
    }
  }
  chunkList.scrollTop = scroll;
}

function showCount() {
  const count = activeCount;
  badge.hidden = count === 0;
  badge.title = ui.en ? `${count} active` : `${count} 个活动任务`;
  setText(badge, String(count));
  if (count) tabs[0].setAttribute('aria-description', badge.title);
  else tabs[0].removeAttribute('aria-description');
}

function showJobs(jobs: PublicJob[]) {
  skeleton.hidden = true;
  const ids = new Set(jobs.map(({ id }) => id));
  for (const [key, item] of history) {
    if (ids.has(key)) continue;
    item.node.remove();
    history.delete(key);
  }
  showCount();
  empty.hidden = jobs.length > 0;
  setText(empty.querySelector('h2')!, t(allJobs.size ? '没有匹配的任务' : '当前队列为空'));
  setText(empty.querySelector('p')!, allJobs.size ? '' : t('在网盘页面勾选文件，然后点击 LinkSwift 添加下载。'));

  for (const [index, job] of jobs.entries()) {
    if (history.get(job.id)?.job !== job) renderJob(job);
    const node = history.get(job.id)!.node;
    if (jobList.children[index] !== node) jobList.insertBefore(node, jobList.children[index] ?? null);
  }
}

function renderBadges(item: ReturnType<typeof createJob>) {
  const { badges, job: { snapshot } } = item;
  badges.replaceChildren();
  if (!snapshot) return;
  function pill(text: string) {
    const node = element('span', text);
    node.className = 'pill';
    badges.append(node);
    return node;
  }
  if (snapshot.mode !== 'unknown') pill(snapshot.mode);
  if (snapshot.skippedExisting) pill(t('已跳过已有文件'));
  if (snapshot.priority === 'high') pill(t('高优先级')).dataset.phase = 'downloading';
  const hashes = new Map<HashAlgorithm, string>();
  if (snapshot.sha256) hashes.set('sha256', snapshot.sha256);
  const verified = snapshot.verifiedHash;
  if (verified) hashes.set(verified.algorithm, verified.value);
  for (const [key, value] of hashes) {
    const name = hashNames[key];
    const hash = pill((verified?.algorithm === key ? t('已验证') + ' ' : '') + name + ' ' + value);
    hash.classList.add('hash');
    hash.title = value;
    const copy = action(t('复制哈希'), async () => {
      try {
        await navigator.clipboard.writeText(value);
        copy.textContent = t('已复制');
        actionError = '';
      } catch {
        actionError = '复制哈希失败。';
      }
      syncBanner();
    });
    copy.title = name;
    badges.append(copy);
  }
}

function renderJob(job: PublicJob, refresh = false) {
  const old = history.get(job.id);
  const item = old ?? createJob(job);
  const snapshot = job.snapshot;
  const phase = snapshot?.phase;
  const current = Number(snapshot?.committedBytes ?? 0);
  const total = snapshot?.totalBytes === null ? null : Number(snapshot?.totalBytes ?? 0);
  const fraction = phase === 'completed' ? 1 : total && total > 0 ? current / total : null;
  if (fraction === null) {
    if (item.progress.hasAttribute('value')) item.progress.removeAttribute('value');
  } else if (!item.progress.hasAttribute('value') || item.progress.value !== fraction) {
    item.progress.value = fraction;
  }

  const effectivePhase = job.missing ? 'missing' : job.cancelRequested ? 'canceling' : phase ?? 'queued';
  const label = job.missing ? '任务缺失' : job.cancelRequested ? '正在取消' : phase ? phases[phase] : '等待引擎';
  if (item.node.dataset.phase !== effectivePhase) {
    item.node.dataset.phase = item.progress.dataset.phase = item.state.dataset.phase = effectivePhase;
  }
  setText(item.state, t(label));
  setText(item.title, job.name);
  if (refresh || !old || old.job.name !== job.name) {
    item.progress.setAttribute('aria-label', ui.en ? 'Download progress for ' + job.name : `${job.name} 的下载进度`);
  }
  if (item.progress.hidden !== !!job.missing) item.progress.hidden = !!job.missing;
  const saveDir = job.saveDir ?? snapshot?.saveDir;
  const relativePath = job.relativePath ?? snapshot?.relativePath;
  const allocated = job.allocatedName && job.allocatedName !== job.name ? t('保存为') + ' ' + job.allocatedName : '';
  const directory = [allocated, saveDir && t('保存目录') + ' ' + saveDir, relativePath && t('相对目录') + ' ' + relativePath]
    .filter(Boolean).join(' · ');
  if (item.directory.textContent !== directory) {
    item.directory.textContent = directory;
    item.directory.title = directory;
  }
  if (item.directory.hidden !== !directory) item.directory.hidden = !directory;

  const { metrics } = item;
  const counts = snapshot?.chunkCounts;
  const downloading = effectivePhase === 'downloading';
  setText(metrics.phase, t(label));
  let problem = job.problem ? problems[job.problem] : '';
  if (job.missing && job.problem === 'engine') problem = '';
  if (job.missing && job.problem === 'source') problem = '请打开原网盘或分享页，登录后重新提交';
  metrics.problem(t(problem));
  metrics.error(snapshot?.error ? t(engineErrors[snapshot.error]) : '');
  metrics.bytes(snapshot ? `${formatBytes(current)}${total === null ? '' : ' / ' + formatBytes(total)}` : '');
  metrics.percent(fraction === null ? '' : `${numberFormat.format(fraction * 100)}%`);
  metrics.speed(downloading && snapshot ? formatSpeed(snapshot.bytesPerSecond) : '');
  metrics.eta(downloading && snapshot?.etaSeconds != null ? formatEta(snapshot.etaSeconds) : '');
  metrics.chunks(counts ? formatChunkCounts(counts) : '');

  const prev = old?.job.snapshot;
  const changed = refresh || !old || old.job.finalPath !== job.finalPath || old.job.saveDir !== job.saveDir ||
    prev?.finalPath !== snapshot?.finalPath || prev?.saveDir !== snapshot?.saveDir || prev?.priority !== snapshot?.priority ||
    prev?.phase !== phase || old.job.missing !== job.missing ||
    old.job.cancelRequested !== job.cancelRequested || (job.cancelRequested && old.job.problem !== job.problem);
  item.job = job;
  if (changed || prev?.mode !== snapshot?.mode || prev?.skippedExisting !== snapshot?.skippedExisting ||
      prev?.sha256 !== snapshot?.sha256 || prev?.verifiedHash?.value !== snapshot?.verifiedHash?.value ||
      prev?.verifiedHash?.algorithm !== snapshot?.verifiedHash?.algorithm) renderBadges(item);
  if (changed) renderControls(item);
  history.set(job.id, item);
}

function onRuntimeMessage(message: SettingsDirectoryUpdate, sender: chrome.runtime.MessageSender) {
  if (sender.id === chrome.runtime.id && !sender.tab && message?.type === 'settings.directory') {
    settings.onlinkswiftDirectory?.(message);
  }
}
function onStorageChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  if (area === 'local' && changes[settingsKey]) {
    settings.onlinkswiftSettings?.(changes[settingsKey].newValue);
  }
}

function applyPreferences(prefs: Settings) {
  const changed = ui.setLocale(prefs.locale, document.documentElement);
  showLimit(prefs.engine.maxBytesPerSec);
  if (!changed) return;
  syncBanner();
  for (const { job } of history.values()) renderJob(job, true);
  if (skeleton.hidden) renderQueue();
  if (displayedJob) updateChunkSummary(displayedJob);
}

const allJobs = new Map<string, PublicJob>();
const isHistory = (job: PublicJob) => job.snapshot?.phase === 'completed' || job.snapshot?.phase === 'canceled';
const historyPage = 50;
let visibleHistory = historyPage;
const more = action('显示更多历史任务', () => {
  visibleHistory += historyPage;
  renderQueue();
});
more.hidden = true;
queue.append(more);

function matches(job: PublicJob, query: string) {
  if (provider.value !== 'all' && job.provider !== provider.value) return false;
  if (query && ![job.name, job.allocatedName, job.relativePath, job.snapshot?.relativePath]
    .some(value => value?.toLowerCase().includes(query))) return false;
  const phase = job.snapshot?.phase ?? 'queued';
  const filter = phaseFilter.value;
  if (filter === 'all') return true;
  if (job.missing) return filter === 'failed';
  if (filter === 'active') return pausable.has(phase) || phase === 'verifying';
  return filter === phase || (filter === 'paused' && phase === 'needs_source');
}

const active = (job: PublicJob) => !job.missing && (!job.snapshot || !terminal.has(job.snapshot.phase));
let activeCount = 0;
let matchingHistory = 0;
const changedRows = new Map<string, PublicJob>();
let layoutFrame: number | undefined;

function renderQueue() {
  if (layoutFrame !== undefined) cancelAnimationFrame(layoutFrame);
  layoutFrame = undefined;
  changedRows.clear();
  const query = search.value.trim().toLowerCase();
  const jobs: PublicJob[] = [];
  matchingHistory = 0;
  for (const job of allJobs.values()) {
    if (!matches(job, query)) continue;
    if (isHistory(job)) matchingHistory++;
    jobs.push(job);
  }
  let past = 0;
  jobs.reverse();
  showJobs(matchingHistory > visibleHistory ? jobs.filter(job => !isHistory(job) || ++past <= visibleHistory) : jobs);
  more.hidden = matchingHistory <= visibleHistory;
  const remaining = Math.max(0, matchingHistory - visibleHistory);
  setText(more, ui.en ? `Show more history (${remaining} left)` : `显示更多历史任务（剩余 ${remaining} 个）`);
}

function flushRows() {
  layoutFrame = undefined;
  // Compare the first and last state of each row, ignoring intermediate phases.
  const query = search.value.trim().toLowerCase();
  let historyDelta = 0;
  let historyChanged = false;
  for (const [id, old] of changedRows) {
    const job = allJobs.get(id)!;
    if (old.snapshot?.phase === job.snapshot?.phase && old.missing === job.missing && old.provider === job.provider &&
        (!query || (old.name === job.name && old.allocatedName === job.allocatedName &&
          old.relativePath === job.relativePath && old.snapshot?.relativePath === job.snapshot?.relativePath))) continue;
    const included = matches(job, query);
    if (included !== matches(old, query)) return renderQueue();
    if (included && isHistory(old) !== isHistory(job)) {
      historyChanged = true;
      historyDelta += isHistory(job) ? 1 : -1;
    }
  }
  if (historyChanged && Math.max(matchingHistory, matchingHistory + historyDelta) > visibleHistory) return renderQueue();
  matchingHistory += historyDelta;
  for (const id of changedRows.keys()) {
    if (history.has(id)) renderJob(allJobs.get(id)!);
  }
  changedRows.clear();
  if (badge.textContent !== String(activeCount)) showCount();
}

function updateQueue(update: unknown, source: 'port' | 'poll') {
  if (!isQueueChanges(update)) return false;
  if (update.reset) {
    window.clearTimeout(queueTimer);
    queueTimer = undefined;
    retryDelay = initialRetryDelay;
    queueDetail = '';
  }
  if (pollError || update.reset || update.restoreError !== undefined) {
    pollError = '';
    if (update.reset || update.restoreError !== undefined) restoreError = update.restoreError ?? '';
    syncBanner();
  }
  const previousChunkJob = chunkJobId ? allJobs.get(chunkJobId) : undefined;
  let structural = !!update.reset;
  let phaseChanged = false;
  if (update.reset) {
    allJobs.clear();
    activeCount = 0;
  }
  for (const id of update.removed) {
    const old = allJobs.get(id);
    if (!old) continue;
    if (active(old)) activeCount--;
    allJobs.delete(id);
    structural = true;
  }
  for (let i = 0; i < update.jobs.length; i++) {
    // Poll returns newest first. Keep the map in creation order for both feeds.
    const job = update.jobs[source === 'poll' ? update.jobs.length - 1 - i : i];
    const old = allJobs.get(job.id);
    allJobs.set(job.id, job);
    activeCount += Number(active(job)) - Number(!!old && active(old));
    if (!old) structural = true;
    if (structural || !old) continue;
    if (!changedRows.has(job.id)) changedRows.set(job.id, old);
    phaseChanged ||= old.snapshot?.phase !== job.snapshot?.phase;
  }
  if (chunkDialog.open && chunkJobId) {
    const job = allJobs.get(chunkJobId);
    if (!job || job.missing) chunkDialog.close();
    else if (job !== previousChunkJob) updateChunks(job, previousChunkJob);
  }
  if (structural) renderQueue();
  else if (phaseChanged) layoutFrame ??= requestAnimationFrame(flushRows);
  else if (layoutFrame === undefined) flushRows();
  return true;
}

let started = false;
let port: chrome.runtime.Port | undefined;
let queueTimer: number | undefined;
let generation = 0;
const initialRetryDelay = 1000;
const maxRetryDelay = 30_000;
let retryDelay = initialRetryDelay;
const snapshotTimeout = 10_000;

function checkWorkerVersion(reply: unknown) {
  if (!reply || typeof reply !== 'object' || !('workerApiVersion' in reply)) return;
  const version = reply.workerApiVersion;
  if (!Number.isSafeInteger(version) || version === WORKER_API_VERSION || reloadRequired) return;
  reloadRequired = true;
  disconnectQueue();
  skeleton.hidden = true;
  syncBanner();
}

function connectQueue() {
  if (!started || reloadRequired || port || document.hidden) return;
  window.clearTimeout(queueTimer);
  const current = ++generation;
  function retry(error: string, detail = '') {
    if (generation !== current) return;
    disconnectQueue();
    skeleton.hidden = true;
    empty.hidden = history.size > 0;
    pollError = error;
    queueDetail = detail;
    syncBanner();
    queueTimer = window.setTimeout(connectQueue, retryDelay);
    retryDelay = Math.min(retryDelay * 2, maxRetryDelay);
  }
  function waitForSnapshot() {
    queueTimer = window.setTimeout(() => retry('正在重新连接下载队列…', '等待下载队列快照超时。'), snapshotTimeout);
  }
  function invalidUpdate() {
    queueDetail = '下载队列数据格式无效。';
    syncBanner();
    // Keep an existing deadline. A dropped delta also needs a fresh snapshot.
    if (queueTimer === undefined) waitForSnapshot();
  }
  waitForSnapshot();
  if (!chrome.runtime?.connect) {
    void send({ type: 'queue' }).then((reply) => {
      if (current !== generation) return;
      checkWorkerVersion(reply);
      if (reloadRequired) return;
      if (reply?.ok === false) {
        if (typeof reply.error !== 'string' || (reply.restoreError !== undefined && typeof reply.restoreError !== 'string')) {
          return invalidUpdate();
        }
        if (reply.restoreError) restoreError = reply.restoreError;
        return retry(reply.restoreError ? '' : reply.error);
      }
      if (reply?.ok !== true) return invalidUpdate();
      const { jobs, workerApiVersion } = reply;
      if (!updateQueue({ reset: true, jobs, removed: [], workerApiVersion }, 'poll')) return invalidUpdate();
      queueTimer = window.setTimeout(connectQueue, 1000);
    }).catch(error => retry('LinkSwift 暂不可用。', String(error)));
    return;
  }
  try {
    const connection = port = chrome.runtime.connect({ name: 'linkswift.queue' });
    port.onMessage.addListener((update: unknown) => {
      if (generation !== current) return;
      checkWorkerVersion(update);
      if (reloadRequired) return;
      if (!updateQueue(update, 'port')) return invalidUpdate();
      if (update && typeof update === 'object' && 'deliveryId' in update && Number.isSafeInteger(update.deliveryId)) {
        try { connection.postMessage({ ack: update.deliveryId }); }
        catch { retry('正在重新连接下载队列…'); }
      }
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime?.lastError?.message;
      if (generation !== current) return;
      port = undefined;
      retry('正在重新连接下载队列…', detail);
    });
  } catch (error) {
    retry('LinkSwift 暂不可用。', String(error));
  }
}

function disconnectQueue() {
  generation++;
  window.clearTimeout(queueTimer);
  try { port?.disconnect(); } catch { /* Context already invalidated. */ }
  port = undefined;
}

function visibilityChanged() {
  if (document.hidden) disconnectQueue();
  else connectQueue();
}

function start() {
  if (started || !app.isConnected) return;
  started = true;
  chrome.runtime?.onMessage?.addListener(onRuntimeMessage);
  chrome.storage?.onChanged?.addListener(onStorageChange);
  document.addEventListener('visibilitychange', visibilityChanged);
  if (settings.onlinkswiftSettings) {
    void send({ type: 'settings' }).then((reply) => {
      if (reply.ok && reply.settings) settings.onlinkswiftSettings?.(reply.settings);
    }).catch(() => undefined);
  }
  connectQueue();
}
window.addEventListener('pageshow', start);
window.addEventListener('pagehide', () => {
  if (!started) return;
  started = false;
  if (chunkDialog.open) {
    stopChunkRefresh();
    chunkDialog.close?.();
  }
  if (layoutFrame !== undefined) cancelAnimationFrame(layoutFrame);
  layoutFrame = undefined;
  changedRows.clear();
  disconnectQueue();
  document.removeEventListener('visibilitychange', visibilityChanged);
  chrome.runtime?.onMessage?.removeListener(onRuntimeMessage);
  chrome.storage?.onChanged?.removeListener(onStorageChange);
});
activateTab(new URLSearchParams(location.search).get('tab') === 'settings' || location.hash === '#settings' ? 1 : 0);
void loadSettings(settings, send, engine, applyPreferences);
start();
