import './style.css';
import type { Chunk, ErrorCode, Phase } from '@linkswift/protocol';
import { engineInstallGuide } from '../shared/engine-install';
import type { PublicJob, ReplyData, SettingsDirectoryUpdate, UIMessage } from '../shared/messages';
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
  source: '请返回原网盘页面重新选中文件并下载',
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
  HASH_MISMATCH: '文件校验失败（SHA-256 不一致）',
};
const app = document.querySelector<HTMLElement>('#app')!;
const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};

const send = (message: UIMessage): Promise<ReplyData> => chrome.runtime.sendMessage(message);
const action = (label: string, run: () => void) => {
  const node = element('button', label);
  node.type = 'button';
  node.onclick = run;
  return node;
};

const status = element('p');
status.className = 'banner';
status.setAttribute('role', 'status');
const header = element('header');
const brand = element('div');
brand.className = 'brand';
const mark = element('img');
mark.src = './icons/48.png';
mark.alt = '';
mark.width = mark.height = 26;
brand.append(mark, element('h1', 'LinkSwift'));
header.append(brand);

if (document.body.classList.contains('popup')) {
  let windowId: number | undefined;
  const open = action('打开侧边栏', () => {
    if (windowId === undefined) return;
    void chrome.sidePanel.open({ windowId }).catch(() => { status.textContent = '无法打开侧边栏。'; });
  });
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
const install = action('安装下载引擎', () => {
  activateTab(1);
  engine.open();
});
const engineBar = element('div');
engineBar.className = 'engine-bar';
engineBar.append(engine.status, install);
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
function activateTab(index: number, focus = false) {
  install.hidden = index === 1;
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
activateTab(0);

const jobList = element('div');
jobList.className = 'jobs';
queue.append(jobList);
const empty = element('div');
empty.className = 'empty';
const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
svg.setAttribute('viewBox', '0 0 24 24');
svg.setAttribute('aria-hidden', 'true');
const path = document.createElementNS(svg.namespaceURI, 'path');
path.setAttribute('d', 'M12 3v12m-4-4 4 4 4-4M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4');
svg.append(path);
empty.append(svg, element('h2', '当前队列为空'), element('p', '在网盘页面勾选文件，然后点击 LinkSwift 添加下载。'));
queue.append(empty);
app.append(header, nav, engineBar, status, queue, settings);

const history = new Map<string, ReturnType<typeof createJob>>();
const bytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const terminal = new Set<Phase>(['completed', 'failed', 'canceled']);
const pausable = new Set<Phase>(['queued', 'probing', 'downloading']);
type Command = 'pause' | 'resume' | 'cancel';

function createJob(job: PublicJob) {
  const node = element('article');
  const heading = element('div');
  heading.className = 'job-heading';
  const state = element('span');
  state.className = 'pill';
  state.setAttribute('aria-hidden', 'true');
  heading.append(element('h3', job.name), state);
  const progress = element('progress');
  progress.setAttribute('aria-label', `${job.name} 的下载进度`);
  const metrics = element('p');
  metrics.className = 'metrics';
  const controls = element('div');
  controls.className = 'controls';
  const directory = element('div');
  directory.className = 'job-directory';
  const pending = new Set<Command>();
  node.append(heading, directory, progress, metrics, controls);
  return { node, job, controls, directory, metrics, progress, state, pending };
}

function renderControls(item: ReturnType<typeof createJob>) {
  const { job, controls, pending } = item;
  const phase = job.snapshot?.phase;
  function command(label: string, ongoing: string, name: Command) {
    const button = action(pending.has(name) ? ongoing : label, () => void control(item, name));
    button.disabled = pending.size > 0;
    return button;
  }
  controls.replaceChildren();
  if (phase && pausable.has(phase)) controls.append(command('暂停', '正在暂停…', 'pause'));
  if (!phase || phase === 'paused' || phase === 'needs_source') controls.append(command('继续', '正在继续…', 'resume'));
  if (!phase || !terminal.has(phase)) {
    const cancel = command('取消', '正在取消…', 'cancel');
    cancel.className = 'danger-button';
    controls.append(cancel);
  }
  if (job.snapshot) {
    const details = action('分片详情', () => void loadChunks(job.id, [0]));
    details.className = 'details-button';
    controls.append(details);
  }
}

async function control(item: ReturnType<typeof createJob>, command: Command) {
  if (item.pending.size) return;
  const button = document.activeElement;
  item.pending.add(command);
  renderControls(item);
  try {
    const result = await send({ type: 'control', jobId: item.job.id, action: command });
    status.textContent = result.ok ? '' : result.error;
  } catch {
    status.textContent = 'LinkSwift 暂不可用。';
  } finally {
    item.pending.clear();
    renderControls(item);
    if (document.activeElement === document.body && button instanceof HTMLButtonElement && !button.isConnected) {
      item.controls.querySelector('button')?.focus();
    }
  }
}

const chunkDialog = element('dialog');
chunkDialog.className = 'chunk-dialog';
const chunkTitle = element('h2', '分片详情');
chunkTitle.id = 'chunk-dialog-title';
chunkDialog.setAttribute('aria-labelledby', chunkTitle.id);
const chunkStatus = element('p');
chunkStatus.className = 'panel-state';
chunkStatus.setAttribute('role', 'status');
const chunkList = element('ol');
const chunkFooter = element('footer');
chunkFooter.className = 'controls';
const first = action('返回首页', () => undefined);
const previous = action('上一页', () => undefined);
const next = action('下一页', () => undefined);
const close = action('关闭', () => chunkDialog.close());
close.className = 'accent-button';
chunkFooter.append(first, previous, next, close);
chunkDialog.append(chunkTitle, chunkStatus, chunkList, chunkFooter);
document.body.append(chunkDialog);
let chunkRequest = 0;

async function loadChunks(jobId: string, pages: number[]) {
  const request = ++chunkRequest;
  const from = pages[pages.length - 1];
  chunkList.replaceChildren();
  chunkStatus.textContent = '正在加载分片…';
  chunkStatus.dataset.tone = '';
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
  const node = element('li', `#${chunk.index} · ${chunk.start}–${chunk.end} · `);
  const state = element('span', chunkStates[chunk.state]);
  state.className = 'pill';
  state.dataset.phase = { pending: 'queued', in_flight: 'downloading', committed: 'completed' }[chunk.state];
  node.append(state, ` · 已重试 ${chunk.attempts} 次`);
  return node;
}

function run(work: () => Promise<void>) {
  void work().catch(() => { status.textContent = 'LinkSwift 暂不可用。'; });
}

function showJobs(jobs: PublicJob[]) {
  const ids = new Set(jobs.map(({ id }) => id));
  for (const [key, item] of history) {
    if (ids.has(key)) continue;
    item.node.remove();
    history.delete(key);
  }
  const count = jobs.filter(({ snapshot }) => !snapshot || !terminal.has(snapshot.phase)).length;
  badge.hidden = count === 0;
  badge.textContent = String(count);
  if (count) tabs[0].setAttribute('aria-description', `${count} 个活动任务`);
  else tabs[0].removeAttribute('aria-description');
  empty.hidden = jobs.length > 0;

  for (const [index, job] of jobs.entries()) {
    const old = history.get(job.id);
    const item = old ?? createJob(job);
    const snapshot = job.snapshot;
    const phase = snapshot?.phase;
    const current = Number(snapshot?.committedBytes ?? 0);
    const total = snapshot?.totalBytes === null ? null : Number(snapshot?.totalBytes ?? 0);
    const fraction = phase === 'completed' ? 1 : total && total > 0 ? current / total : null;
    if (fraction === null) item.progress.removeAttribute('value');
    else {
      item.progress.max = 1;
      item.progress.value = fraction;
    }

    item.state.textContent = phase ? phases[phase] : '等待引擎';
    item.state.dataset.phase = phase ?? 'queued';
    const saveDir = job.saveDir ?? snapshot?.saveDir;
    const relativePath = job.relativePath ?? snapshot?.relativePath;
    const directory = [saveDir && '保存目录 ' + saveDir, relativePath && '相对目录 ' + relativePath]
      .filter(Boolean).join(' · ');
    if (item.directory.textContent !== directory) item.directory.textContent = directory;
    item.directory.hidden = !directory;
    const counts = snapshot?.chunkCounts;
    const metrics = [
      phase ? phases[phase] : '',
      job.problem ? problems[job.problem] : phase ? '' : problems.engine,
      snapshot?.error ? engineErrors[snapshot.error] : '',
      snapshot ? `${bytes.format(current)}${total === null ? '' : ' / ' + bytes.format(total)} B` : '',
      fraction === null ? '' : `${bytes.format(fraction * 100)}%`,
      counts ? `${counts.committed} 块已落盘` : '',
      counts ? `${counts.inFlight} 块传输中` : '',
      counts ? `${counts.pending} 块等待` : '',
      snapshot ? `${bytes.format(snapshot.bytesPerSecond / 1024)} KiB/s` : '',
      snapshot?.etaSeconds != null ? `剩余 ${Math.ceil(snapshot.etaSeconds)} 秒` : '',
    ].filter(Boolean);
    if (item.metrics.textContent !== metrics.join(' · ')) {
      item.metrics.replaceChildren(...metrics.flatMap((text, position) => [
        ...(position ? [' · '] : []), element('span', text),
      ]));
    }

    const changed = !old || old.job.snapshot?.phase !== phase;
    item.job = job;
    if (changed) renderControls(item);
    history.set(job.id, item);
    if (jobList.children[index] !== item.node) jobList.insertBefore(item.node, jobList.children[index] ?? null);
  }
}

function onRuntimeMessage(message: SettingsDirectoryUpdate, sender: chrome.runtime.MessageSender) {
  if (sender.id === chrome.runtime.id && !sender.tab && message?.type === 'settings.directory') {
    settings.onlinkswiftDirectory?.(message);
  }
}
chrome.runtime.onMessage?.addListener(onRuntimeMessage);
void loadSettings(settings, send, engine.panel);
void engine.check();

let polling = false;
function poll() {
  if (polling || document.hidden) return;
  polling = true;
  run(async () => {
    try {
      const result = await send({ type: 'queue' });
      if (result.ok) showJobs(result.jobs ?? []);
    } finally {
      polling = false;
    }
  });
}
poll();
const timer = window.setInterval(poll, 250);
window.addEventListener('pagehide', () => {
  clearInterval(timer);
  chrome.runtime.onMessage?.removeListener(onRuntimeMessage);
}, { once: true });
