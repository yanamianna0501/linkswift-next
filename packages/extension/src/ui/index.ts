import './style.css';
import type { Chunk, ErrorCode, Phase } from '@linkswift/protocol';
import { engineInstallGuide } from '../shared/engine-install';
import type { PublicJob, QueueUpdate, ReplyData, SettingsDirectoryUpdate, UIMessage } from '../shared/messages';
import { migrateSettings, settingsKey } from '../worker/settings';
import { loadSettings } from './settings';
import type { SettingsPanel } from './settings';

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

const send = (message: UIMessage): Promise<ReplyData> => chrome.runtime.sendMessage(message);
const action = (label: string, run: () => void) => {
  const node = element('button', label);
  node.type = 'button';
  node.onclick = run;
  return node;
};

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  let scaled = value;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit++;
  }
  return `${unit === 0 ? Math.round(scaled) : numberFormat.format(scaled)} ${units[unit]}`;
}
function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 KiB/s';
  const kib = bytesPerSecond / 1024;
  return kib >= 1024 ? `${numberFormat.format(kib / 1024)} MiB/s` : `${numberFormat.format(kib)} KiB/s`;
}
function formatEta(etaSeconds: number): string {
  const total = Math.max(1, Math.ceil(etaSeconds));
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
function syncBanner() {
  const message = [restoreError, actionError || pollError].filter(Boolean).join(' ');
  if (status.textContent !== message) status.textContent = message;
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
activateTab(new URLSearchParams(location.search).get('tab') === 'settings' || location.hash === '#settings' ? 1 : 0);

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
queue.append(skeleton, jobList, empty);
app.append(header, nav, status, queue, settings);

const history = new Map<string, ReturnType<typeof createJob>>();
const terminal = new Set<Phase>(['completed', 'failed', 'canceled']);
const pausable = new Set<Phase>(['queued', 'probing', 'downloading']);
type Command = Extract<UIMessage, { type: 'control' }>['action'];
type ControlKey = Command | 'details';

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
  const pending = new Set<Command>();
  const buttons = new Map<ControlKey, HTMLButtonElement>();
  node.append(heading, directory, progress, metrics, controls);
  return { node, job, title, controls, directory, metrics: createMetrics(metrics), progress, state, pending, buttons };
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
    if (job.problem === 'storage') command('cancel', '重试取消', '正在取消…', true);
    else desired.push({ key: 'cancel', label: '正在取消…', disabled: true, run: () => undefined });
  } else {
    if (phase && pausable.has(phase)) command('pause', '暂停', '正在暂停…');
    if (!phase || phase === 'paused' || phase === 'needs_source' || phase === 'failed') {
      command('resume', '继续', '正在继续…');
    }
    if (!phase || phase === 'failed' || !terminal.has(phase)) command('cancel', '取消', '正在取消…', true);
  }
  if (job.snapshot && !job.missing) {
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
    let btn = buttons.get(spec.key);
    if (!btn) {
      btn = action(spec.label, spec.run);
      btn.dataset.control = spec.key;
      buttons.set(spec.key, btn);
    } else {
      if (btn.textContent !== spec.label) btn.textContent = spec.label;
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

async function control(item: ReturnType<typeof createJob>, command: Command) {
  if (item.pending.size) return;
  const button = document.activeElement;
  item.pending.add(command);
  renderControls(item);
  try {
    const result = await send({ type: 'control', jobId: item.job.id, action: command });
    if (!result.ok && result.restoreError) restoreError = result.restoreError;
    actionError = result.ok || result.restoreError ? '' : result.error;
    syncBanner();
  } catch {
    actionError = 'LinkSwift 暂不可用。';
    syncBanner();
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
for (const button of [first, previous, next]) button.className = 'ghost-button';
const close = action('关闭', () => chunkDialog.close());
chunkFooter.append(chunkPage, chunkRetry, first, previous, next, close);
chunkDialog.append(chunkHeader, chunkStatus, chunkOverview, chunkList, chunkFooter);
document.body.append(chunkDialog);
let chunkRequest = 0;
let chunkJobId: string | undefined;
let chunkOpener: HTMLButtonElement | null = null;

chunkDialog.addEventListener('close', () => {
  if (chunkDialog.open) return;
  chunkJobId = undefined;
  if (chunkOpener?.isConnected) chunkOpener.focus();
  chunkOpener = null;
});

function openChunks(job: PublicJob, opener: HTMLButtonElement | null) {
  chunkOpener = opener;
  chunkJobId = job.id;
  updateChunkSummary(job);
  void loadChunks(job.id, [0]);
}

function updateChunkSummary(job: PublicJob) {
  const counts = job.snapshot?.chunkCounts;
  const summary = counts ? ` · ${counts.committed} 已完成 / ${counts.inFlight} 传输中 / ${counts.pending} 等待` : '';
  setText(chunkSubtitle, `${job.name}${summary}`);
}

async function loadChunks(jobId: string, pages: number[]) {
  const request = ++chunkRequest;
  const from = pages[pages.length - 1];
  chunkPage.textContent = `第 ${pages.length} 页`;
  chunkOverview.replaceChildren();
  chunkList.replaceChildren();
  chunkList.scrollTop = 0;
  chunkStatus.textContent = '正在加载分片…';
  chunkStatus.dataset.tone = '';
  chunkRetry.hidden = true;
  chunkList.setAttribute('aria-busy', 'true');
  first.disabled = previous.disabled = next.disabled = true;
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
  chunkList.removeAttribute('aria-busy');
  const chunks = result.ok ? result.chunks ?? [] : [];
  chunkStatus.textContent = !result.ok ? result.error : chunks.length ? '' : '暂无分片信息';
  chunkStatus.dataset.tone = result.ok ? '' : 'error';
  chunkRetry.hidden = result.ok;
  chunkRetry.onclick = () => void loadChunks(jobId, pages);
  chunkOverview.replaceChildren(...chunks.map(({ start, end, state }) => {
    const segment = element('span');
    segment.dataset.state = state;
    segment.style.flexGrow = String(BigInt(end) - BigInt(start) + 1n);
    return segment;
  }));
  chunkList.replaceChildren(...chunks.map(showChunk));

  first.disabled = previous.disabled = pages.length === 1;
  first.onclick = () => void loadChunks(jobId, [0]);
  previous.onclick = () => void loadChunks(jobId, pages.slice(0, -1));
  const cursor = result.ok ? result.next : null;
  if (typeof cursor === 'number' && cursor > from) {
    next.disabled = false;
    next.onclick = () => void loadChunks(jobId, [...pages, cursor]);
  }
}

function showChunk(chunk: Chunk) {
  const node = element('li');
  const index = element('span', `#${chunk.index}`);
  index.className = 'chunk-index';
  const range = element('span', `${chunk.start}–${chunk.end}`);
  range.className = 'chunk-range';
  const state = element('span', chunkStates[chunk.state]);
  state.className = 'pill';
  state.dataset.phase = { pending: 'queued', in_flight: 'downloading', committed: 'completed' }[chunk.state];
  const retries = element('span', `已重试 ${Math.max(0, chunk.attempts - 1)} 次`);
  retries.className = 'chunk-retries';
  node.append(index, separator(), range, separator(), state, separator(), retries);
  return node;
}

function showJobs(jobs: PublicJob[]) {
  skeleton.hidden = true;
  const ids = new Set(jobs.map(({ id }) => id));
  for (const [key, item] of history) {
    if (ids.has(key)) continue;
    item.node.remove();
    history.delete(key);
  }
  const count = jobs.filter(({ snapshot, missing }) => !missing && (!snapshot || !terminal.has(snapshot.phase))).length;
  badge.hidden = count === 0;
  badge.title = `${count} 个活动任务`;
  badge.textContent = String(count);
  if (count) tabs[0].setAttribute('aria-description', `${count} 个活动任务`);
  else tabs[0].removeAttribute('aria-description');
  empty.hidden = jobs.length > 0;

  for (const [index, job] of jobs.entries()) {
    if (history.get(job.id)?.job !== job) renderJob(job);
    const node = history.get(job.id)!.node;
    if (jobList.children[index] !== node) jobList.insertBefore(node, jobList.children[index] ?? null);
  }
}

function renderJob(job: PublicJob) {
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
  setText(item.state, label);
  setText(item.title, job.name);
  if (!old || old.job.name !== job.name) item.progress.setAttribute('aria-label', `${job.name} 的下载进度`);
  if (item.progress.hidden !== !!job.missing) item.progress.hidden = !!job.missing;
  const saveDir = job.saveDir ?? snapshot?.saveDir;
  const relativePath = job.relativePath ?? snapshot?.relativePath;
  const allocated = job.allocatedName && job.allocatedName !== job.name ? '保存为 ' + job.allocatedName : '';
  const directory = [allocated, saveDir && '保存目录 ' + saveDir, relativePath && '相对目录 ' + relativePath]
    .filter(Boolean).join(' · ');
  if (item.directory.textContent !== directory) {
    item.directory.textContent = directory;
    item.directory.title = directory;
  }
  if (item.directory.hidden !== !directory) item.directory.hidden = !directory;

  const { metrics } = item;
  const counts = snapshot?.chunkCounts;
  const downloading = effectivePhase === 'downloading';
  setText(metrics.phase, label);
  let problem = job.problem ? problems[job.problem] : '';
  if (job.missing && job.problem === 'engine') problem = '';
  if (job.missing && job.problem === 'source') problem = '请打开原网盘或分享页，登录后重新提交';
  metrics.problem(problem);
  metrics.error(snapshot?.error ? engineErrors[snapshot.error] : '');
  metrics.bytes(snapshot ? `${formatBytes(current)}${total === null ? '' : ' / ' + formatBytes(total)}` : '');
  metrics.percent(fraction === null ? '' : `${numberFormat.format(fraction * 100)}%`);
  metrics.speed(downloading && snapshot ? formatSpeed(snapshot.bytesPerSecond) : '');
  metrics.eta(downloading && snapshot?.etaSeconds != null ? formatEta(snapshot.etaSeconds) : '');
  metrics.chunks(counts ? `${counts.committed} 已落盘 / ${counts.inFlight} 传输中 / ${counts.pending} 等待` : '');

  const changed = !old || old.job.snapshot?.phase !== phase || old.job.missing !== job.missing ||
    old.job.cancelRequested !== job.cancelRequested || (job.cancelRequested && old.job.problem !== job.problem);
  item.job = job;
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
    settings.onlinkswiftSettings?.(migrateSettings(changes[settingsKey].newValue));
  }
}

void loadSettings(settings, send, engine);

const jobs = new Map<string, PublicJob>();
const isHistory = (job: PublicJob) => job.snapshot?.phase === 'completed' || job.snapshot?.phase === 'canceled';
const historyPage = 50;
let visibleHistory = historyPage;
const more = action('显示更多历史任务', () => {
  visibleHistory += historyPage;
  renderQueue();
});
more.hidden = true;
queue.append(more);

function renderQueue() {
  let past = 0;
  showJobs([...jobs.values()].reverse().filter((job) => !isHistory(job) || ++past <= visibleHistory));
  more.hidden = past <= visibleHistory;
  more.textContent = '显示更多历史任务（剩余 ' + Math.max(0, past - visibleHistory) + ' 个）';
}

function updateQueue(update: QueueUpdate) {
  if (pollError || update.reset || update.restoreError !== undefined) {
    pollError = '';
    if (update.reset || update.restoreError !== undefined) restoreError = update.restoreError ?? '';
    syncBanner();
  }
  let layout = update.reset || update.removed.length > 0;
  if (update.reset) jobs.clear();
  for (const id of update.removed) jobs.delete(id);
  for (const job of update.jobs) {
    const old = jobs.get(job.id);
    if (!old || old.snapshot?.phase !== job.snapshot?.phase || old.missing !== job.missing) layout = true;
    jobs.set(job.id, job);
  }
  if (chunkDialog.open && chunkJobId) {
    const job = jobs.get(chunkJobId);
    if (!job || job.missing) chunkDialog.close();
    else if (update.jobs.includes(job)) updateChunkSummary(job);
  }
  if (layout) renderQueue();
  else for (const job of update.jobs) if (history.has(job.id)) renderJob(job);
}

let started = false;
let port: chrome.runtime.Port | undefined;
let retryTimer: number | undefined;
let generation = 0;
function connectQueue() {
  if (!started || port || document.hidden) return;
  clearTimeout(retryTimer);
  const current = ++generation;
  function retry(error: string) {
    if (generation !== current) return;
    port = undefined;
    skeleton.hidden = true;
    empty.hidden = history.size > 0;
    pollError = error;
    syncBanner();
    retryTimer = window.setTimeout(connectQueue, 1000);
  }
  if (!chrome.runtime.connect) {
    void send({ type: 'queue' }).then((reply) => {
      if (current !== generation) return;
      if (!reply.ok) {
        if (reply.restoreError) restoreError = reply.restoreError;
        return retry(reply.restoreError ? '' : reply.error);
      }
      updateQueue({ reset: true, jobs: [...reply.jobs ?? []].reverse(), removed: [] });
      retryTimer = window.setTimeout(connectQueue, 1000);
    }).catch(() => retry('LinkSwift 暂不可用。'));
    return;
  }
  try {
    port = chrome.runtime.connect({ name: 'linkswift.queue' });
    port.onMessage.addListener((update: QueueUpdate) => {
      if (generation === current) updateQueue(update);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      retry('正在重新连接下载队列…');
    });
  } catch {
    retry('LinkSwift 暂不可用。');
  }
}

function disconnectQueue() {
  generation++;
  clearTimeout(retryTimer);
  port?.disconnect();
  port = undefined;
}

function visibilityChanged() {
  if (document.hidden) disconnectQueue();
  else connectQueue();
}

function start() {
  if (started || !app.isConnected) return;
  started = true;
  chrome.runtime.onMessage?.addListener(onRuntimeMessage);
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
  disconnectQueue();
  document.removeEventListener('visibilitychange', visibilityChanged);
  chrome.runtime.onMessage?.removeListener(onRuntimeMessage);
  chrome.storage?.onChanged?.removeListener(onStorageChange);
});
start();
