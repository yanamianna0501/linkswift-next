import type { BatchProgress, DirectLinks, DownloadPlan, PageMessage, PublicRow, ReplyData } from '../shared/messages';
import type { AdapterCode, Selection } from '../adapters';
import { rpcNames } from '../shared/download-controls';
import type { Route } from '../shared/routes';
import { writeClipboard } from './clipboard';

const adapterErrors: Record<AdapterCode, string> = {
  AUTH_REQUIRED: '需要登录或重新授权',
  FOLDER: '暂不支持直接下载文件夹',
  INVALID_SELECTION: '选中项无效',
  NOT_FOUND: '未找到文件或链接已失效',
  PROVIDER_ERROR: '网盘接口返回异常',
  QUOTA: '已达网盘配额或频率限制',
  SHARE_SAVE_REQUIRED: '此分享需先转存才能获取直链',
  UNSUPPORTED_REFRESH: '暂不支持刷新该直链',
  UNSUPPORTED_SHARE: '暂不支持该分享页模式',
};

function friendlyError(error: unknown, fallback: string) {
  return error instanceof Error && /context invalidated/i.test(error.message)
    ? '扩展已更新或重新加载，请刷新当前网盘页面后再试。'
    : fallback;
}

const stylesheet = `
  :host {
    color-scheme: light dark;
    font: 13px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-variant-numeric: tabular-nums;
    display: inline-flex;
    align-items: center;
    align-self: center;
    vertical-align: middle;
    flex: 0 0 auto;
    width: auto;
    height: auto;
    -webkit-font-smoothing: antialiased;
  }
  :host(:not(:last-child)) .root.prepend { margin-inline-end: 8px; }
  :host(:not(:first-child)) .root.append { margin-inline-start: 8px; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  .root {
    --background: #f3f5f9;
    --surface: #ffffff;
    --input-bg: #f8fafc;
    --subtle: #e9edf4;
    --subtle-hover: #dfe5ef;
    --text: #161b26;
    --muted: #525d70;
    --border: rgba(15, 23, 42, .09);
    --control-border: rgba(15, 23, 42, .18);
    --control-border-hover: rgba(15, 23, 42, .30);
    --divider: rgba(15, 23, 42, .07);
    --accent: #355d90;
    --accent-hover: #284b78;
    --accent-ink: #ffffff;
    --accent-ring: rgba(53, 93, 144, .22);
    --tint: #e6eef8;
    --tint-text: #234775;
    --tint-border: #c3d4ea;
    --tint-hover: #dce7f5;
    --success: #1b6b42;
    --success-bg: #e6f5ed;
    --success-border: #b6e0ca;
    --danger: #b52b27;
    --danger-bg: #fdecec;
    --danger-border: #f2bcbc;
    --control-shadow: 0 1px 2px rgba(15, 23, 42, .05);
    --dialog-shadow: 0 18px 44px rgba(15, 23, 42, .22), 0 3px 10px rgba(15, 23, 42, .08);
    color: var(--text);
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    font: inherit;
    font-weight: 550;
    cursor: pointer;
    border: 1px solid var(--control-border);
    border-radius: 9px;
    padding: 4px 10px;
    min-height: 30px;
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--control-shadow);
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, transform 80ms ease;
  }
  button:hover:not(:disabled) {
    background: var(--subtle);
    border-color: var(--control-border-hover);
  }
  button:active:not(:disabled) {
    background: var(--subtle-hover);
    transform: translateY(.5px);
  }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button:disabled { opacity: .52; cursor: default; box-shadow: none; }
  .primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    padding: 0 12px;
    line-height: 1;
    white-space: nowrap;
    background: var(--tint);
    color: var(--tint-text);
    border-color: var(--tint-border);
  }
  .primary:hover:not(:disabled) {
    background: var(--tint-hover);
    border-color: var(--tint-border);
  }
  .primary svg { display: block; flex: none; }

  dialog {
    width: min(580px, calc(100vw - 32px));
    max-height: min(86dvh, 680px);
    padding: 16px;
    border: 1px solid var(--border);
    border-radius: 16px;
    box-shadow: var(--dialog-shadow);
    background: var(--background);
    color: var(--text);
    font: inherit;
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
    gap: 10px;
    animation: dialog-in 150ms cubic-bezier(.16, 1, .3, 1);
  }
  dialog > :not(ul) { flex-shrink: 0; }
  dialog::backdrop {
    background: rgba(15, 23, 42, .42);
    backdrop-filter: blur(4px);
  }
  h2 { font-size: 15.5px; font-weight: 650; letter-spacing: -.018em; margin: 0; }
  header, .actions, .batch-bar, .mode {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  header {
    justify-content: space-between;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--divider);
  }
  header button {
    background: transparent;
    border-color: transparent;
    box-shadow: none;
    color: var(--muted);
    min-height: 28px;
    padding: 3px 9px;
  }
  header button:hover:not(:disabled) {
    background: var(--subtle);
    color: var(--text);
    border-color: transparent;
  }
  .mode {
    justify-content: space-between;
    padding: 7px 11px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    font-size: 12.5px;
    font-weight: 550;
  }
  .resolution { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .resolution span { font-size: 12px; color: var(--muted); }
  .resolution progress {
    flex: 1 1 70px;
    height: 6px;
    accent-color: var(--accent);
    min-width: 40px;
  }
  .resolution button { font-size: 12px; padding: 3px 8px; min-height: 26px; }
  .settings-link {
    min-height: 26px;
    padding: 2px 8px;
    border-radius: 7px;
    color: var(--tint-text);
    background: var(--tint);
    box-shadow: none;
    border-color: var(--tint-border);
    font-size: 12px;
  }
  .settings-link:hover:not(:disabled) {
    background: var(--tint-hover);
    border-color: var(--tint-border);
  }
  .batch-bar {
    justify-content: space-between;
    padding-top: 10px;
    border-top: 1px solid var(--divider);
  }
  .batch-bar label {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-weight: 600;
    cursor: pointer;
    user-select: none;
  }
  .batch-count {
    margin-inline-end: auto;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--subtle);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
  }
  [data-action="download-all"] {
    background: var(--accent);
    color: var(--accent-ink);
    border-color: transparent;
    padding: 5px 14px;
    box-shadow: 0 1px 2px rgba(15, 23, 42, .14), inset 0 1px 0 rgba(255, 255, 255, .14);
  }
  [data-action="download-all"]:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: transparent;
  }
  input[type="checkbox"] {
    width: 15px;
    height: 15px;
    accent-color: var(--accent);
    cursor: pointer;
  }
  input[type="checkbox"]:disabled { cursor: default; }

  ul {
    overflow: auto;
    min-height: 0;
    scrollbar-gutter: stable;
    scrollbar-width: thin;
    scrollbar-color: var(--control-border) transparent;
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
  }
  li {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr) auto;
    align-items: start;
    gap: 4px 8px;
    padding: 10px 12px;
    overflow-wrap: anywhere;
    transition: background-color 120ms ease;
  }
  li + li {
    border-top: 1px solid var(--divider);
  }
  li:hover { background: var(--input-bg); }
  li[data-checked="true"] { background: color-mix(in srgb, var(--tint) 45%, var(--surface)); }
  li[data-checked="true"]:hover { background: color-mix(in srgb, var(--tint) 68%, var(--surface)); }
  li[data-done="true"] { opacity: .72; }
  li[data-failed="true"] { background: var(--danger-bg); }
  li > input { margin: 2px 0 0; }
  .file-label { grid-column: 2; font-weight: 600; color: var(--text); }
  .file-label small, .row-result {
    display: block;
    color: var(--muted);
    font-weight: 450;
    font-size: 12px;
    margin-top: 2px;
  }
  li > .actions, .row-result { grid-column: 2 / -1; }
  li > .actions { margin-top: 4px; }
  li > .actions button { min-height: 26px; padding: 2px 9px; font-size: 12px; }
  li > .actions [data-action="copy-cli"] { color: var(--tint-text); background: var(--tint); border-color: var(--tint-border); }
  .row-result:empty { display: none; }

  .feedback {
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-inline-start: 3px solid var(--accent);
    border-radius: 12px;
    background: var(--surface);
    overflow-wrap: anywhere;
  }
  .feedback[data-tone="success"] {
    border-color: var(--success-border);
    border-inline-start-color: var(--success);
  }
  .feedback[data-tone="error"] {
    border-color: var(--danger-border);
    border-inline-start-color: var(--danger);
  }
  .root > .feedback {
    position: fixed;
    inset: auto 16px 16px auto;
    z-index: 2147483647;
    inline-size: max-content;
    max-inline-size: min(440px, calc(100vw - 32px));
    box-shadow: var(--dialog-shadow);
    animation: toast-in 160ms cubic-bezier(.16, 1, .3, 1);
  }
  .feedback-line {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    justify-content: space-between;
  }
  .feedback .actions:not(:empty) { margin-block-start: 8px; }
  .feedback .actions button { min-height: 28px; padding: 3px 10px; font-size: 12px; }
  .feedback .actions button:first-child {
    background: var(--tint);
    color: var(--tint-text);
    border-color: var(--tint-border);
  }
  .feedback .actions button:first-child:hover:not(:disabled) {
    background: var(--tint-hover);
  }
  .feedback textarea {
    display: block;
    width: 100%;
    max-height: 96px;
    margin-block-start: 8px;
    padding: 6px 8px;
    border-radius: 8px;
    border: 1px solid var(--control-border);
    background: var(--input-bg);
    color: var(--text);
    font: 11.5px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    resize: vertical;
  }
  .feedback [aria-label="关闭提示"] {
    flex: none;
    border: 0;
    background: transparent;
    box-shadow: none;
    color: var(--muted);
    min-width: 26px;
    min-height: 26px;
    padding: 0;
    margin: -3px -4px -3px 0;
    border-radius: 7px;
    font-size: 16px;
    line-height: 1;
  }
  .feedback [aria-label="关闭提示"]:hover:not(:disabled) {
    background: var(--subtle);
    color: var(--text);
  }
  .status { margin: 0; font-weight: 550; line-height: 1.45; }
  [data-tone="success"] { color: var(--success); }
  [data-tone="error"] { color: var(--danger); }
  .status[data-loading]::before {
    content: "";
    display: inline-block;
    width: 11px;
    height: 11px;
    margin-inline-end: 7px;
    vertical-align: -1px;
    border: 2px solid var(--tint-border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin .7s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes toast-in {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes dialog-in {
    from { opacity: 0; transform: scale(.98); }
    to { opacity: 1; transform: scale(1); }
  }
  @media (prefers-color-scheme: dark) {
    .root {
      --background: #17191e;
      --surface: #21242b;
      --input-bg: #1a1d23;
      --subtle: #2c313c;
      --subtle-hover: #353b48;
      --text: #eef1f6;
      --muted: #9aa3b2;
      --border: rgba(255, 255, 255, .09);
      --control-border: rgba(255, 255, 255, .17);
      --control-border-hover: rgba(255, 255, 255, .28);
      --divider: rgba(255, 255, 255, .07);
      --accent: #7da7d9;
      --accent-hover: #96bbe6;
      --accent-ink: #121720;
      --accent-ring: rgba(125, 167, 217, .28);
      --tint: #2b3d54;
      --tint-text: #d5e5f8;
      --tint-border: #445f82;
      --tint-hover: #364d68;
      --success: #75d19e;
      --success-bg: rgba(117, 209, 158, .14);
      --success-border: rgba(117, 209, 158, .28);
      --danger: #f38c84;
      --danger-bg: rgba(243, 140, 132, .15);
      --danger-border: rgba(243, 140, 132, .30);
      --control-shadow: 0 1px 2px rgba(0, 0, 0, .22);
      --dialog-shadow: 0 18px 44px rgba(0, 0, 0, .52), 0 4px 12px rgba(0, 0, 0, .32);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; }
  }
`;

export function domSelection(doc: Document): Selection[] {
  return Array.from(doc.querySelectorAll<HTMLElement>('[data-file-id][data-file-name]')).flatMap((row) => {
    const select = row.querySelector<HTMLInputElement>('input[type="checkbox"]:checked');
    if (!select && row.getAttribute('aria-selected') !== 'true') return [];
    const { fileId, fileName, fileSize, fileSha256, fileDriveId } = row.dataset;
    return fileId && fileName ? [{
      id: fileId, name: fileName, size: fileSize ?? null, sha256: fileSha256 ?? null,
      meta: fileDriveId ? { driveId: fileDriveId } : undefined,
    }] : [];
  });
}

type Send = (message: PageMessage) => Promise<ReplyData>;

export function mountToolbar(anchor: Element, route: Route, send: Send): () => void {
  const doc = anchor.ownerDocument;
  const host = doc.createElement('linkswift-toolbar');
  host.lang = 'zh-CN';
  host.dataset.placement = route.placement;
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = doc.createElement('style');
  style.textContent = stylesheet;
  const root = doc.createElement('div');
  root.className = 'root ' + route.placement;
  let active = true;

  function button(label: string, act: () => void): HTMLButtonElement {
    const node = doc.createElement('button');
    node.type = 'button';
    node.textContent = label;
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      act();
    });
    return node;
  }

  const trigger = button('LinkSwift', () => run(load));
  trigger.className = 'primary';
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const icon = doc.createElementNS(svgNamespace, 'svg');
  icon.setAttribute('width', '15');
  icon.setAttribute('height', '15');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', 'M15.6 14.6h2.3a4 4 0 1 0-.4-8 4.8 4.8 0 0 0-8.7-2.2 3.4 3.4 0 0 0-4 2.7 3.9 3.9 0 0 0 .7 7.5c4.6 0 6.3-7.9 12.4-8');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.9');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  const bolt = doc.createElementNS(svgNamespace, 'path');
  bolt.setAttribute('d', 'm13.8 12-6 6.4h3.4l-1.1 4.1 5.7-6.3h-3.2z');
  bolt.setAttribute('fill', 'currentColor');
  icon.append(path, bolt);
  trigger.prepend(icon);

  const feedback = doc.createElement('div');
  feedback.className = 'feedback';
  feedback.hidden = true;
  const status = doc.createElement('p');
  status.className = 'status';
  status.setAttribute('role', 'status');
  const feedbackLine = doc.createElement('div');
  feedbackLine.className = 'feedback-line';
  const dismiss = button('×', () => {
    const inside = shadow.activeElement && feedback.contains(shadow.activeElement);
    hideFeedback();
    if (inside && !dialog.open) trigger.focus();
  });
  dismiss.setAttribute('aria-label', '关闭提示');
  feedbackLine.append(status, dismiss);
  const feedbackActions = doc.createElement('div');
  feedbackActions.className = 'actions';
  const manualCopy = doc.createElement('textarea');
  manualCopy.readOnly = true;
  manualCopy.hidden = true;
  manualCopy.rows = 3;
  manualCopy.setAttribute('aria-label', '下载链接');
  feedback.append(feedbackLine, feedbackActions, manualCopy);

  const dialog = doc.createElement('dialog');
  const heading = doc.createElement('h2');
  heading.id = 'linkswift-dialog-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  const title = doc.createElement('header');
  title.append(heading, button('关闭', () => dialog.close()));
  const mode = doc.createElement('div');
  mode.className = 'mode';
  const modeText = doc.createElement('span');
  const settings = button('打开设置', () => void openSettings());
  settings.className = 'settings-link';
  mode.append(modeText, settings);
  const prerequisites = doc.createElement('div');
  prerequisites.className = 'actions';

  const allLabel = doc.createElement('label');
  const all = doc.createElement('input');
  all.type = 'checkbox';
  allLabel.append(all, '全选');
  all.onchange = () => {
    checkIncoming = all.checked;
    for (const [row, view] of rowNodes) {
      if (!eligible(row) || row.checked === checkIncoming) continue;
      row.checked = checkIncoming;
      view.check!.checked = row.checked;
      view.node.dataset.checked = String(row.checked);
    }
    count = checkIncoming ? eligibleCount : 0;
    hideFeedback();
    updateBatchControls();
  };
  const batchCount = doc.createElement('span');
  batchCount.className = 'batch-count';
  const list = doc.createElement('ul');
  const batchBar = doc.createElement('div');
  batchBar.className = 'batch-bar';
  const download = button('批量下载', () => run(() => execute(selected(), true)));
  download.dataset.action = 'download-all';
  batchBar.append(allLabel, batchCount, download);
  const resolution = doc.createElement('div');
  resolution.className = 'resolution';
  resolution.hidden = true;
  const progressText = doc.createElement('span');
  progressText.setAttribute('role', 'status');
  const progressBar = doc.createElement('progress');
  progressBar.setAttribute('aria-label', '获取直链进度');
  const pause = button('暂停解析', () => {
    paused = !paused;
    renderProgress();
    if (!paused) {
      if (retryFeedback) hideFeedback();
      scheduleNext();
    }
  });
  const stop = button('停止解析', () => stopResolution(true));
  resolution.append(progressText, progressBar, pause, stop);
  dialog.append(title, mode, resolution, prerequisites, list, batchBar);

  if (route.provider === 'aliyun' && route.mode === 'share') {
    const pending = button('待清理副本', () => run(async () => {
      const reply = await send({ type: 'pending_cleanup' });
      if (!active) return;
      if (!reply.ok) report(reply.error, 'error');
      else if (reply.rows?.length) showBatch(reply.rows);
      else report('此分享页没有待清理的转存副本。');
    }));
    pending.className = 'settings-link';
    root.append(pending);
  }

  let cleanupView = false;
  let dialogSession = 0;
  function clearDialog() {
    dialogSession++;
    stopResolution();
    batchRows = [];
    resetRows();
    rowNodes.clear();
    list.replaceChildren();
    prerequisites.replaceChildren();
    hideFeedback();
    root.append(feedback);
  }

  function watchClose(session: number) {
    function closed() {
      if (session === dialogSession && dialog.open) return;
      dialog.removeEventListener('close', closed);
      if (session !== dialogSession || !active) return;
      clearDialog();
      trigger.focus();
    }
    dialog.addEventListener('close', closed);
  }
  root.append(trigger, feedback, dialog);
  shadow.append(style, root);

  type Action = { label: string; run: () => void };
  type Row = { item: PublicRow; checked: boolean; done?: boolean; result?: string; failed?: boolean };
  let batchRows: Row[] = [];
  let plan: DownloadPlan = { mode: 'auto', target: 'engine' };
  let running = false;
  let progress: BatchProgress | undefined;
  let checkIncoming = true;
  let paused = false;
  let fetching = false;
  let retryFeedback = false;
  let nextTimer: ReturnType<typeof setTimeout> | undefined;
  let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let feedbackAutoDismiss = false;
  let feedbackPaused = false;
  const rowNodes = new Map<Row, ReturnType<typeof createRow>>();

  const rowsById = new Map<string, Row>();
  let eligibleCount = 0;
  let count = 0;
  let needsAuth = false;
  let transfers: Row[] = [];
  let copies: Row[] = [];
  let controlsBusy = false;

  function resetRows() {
    rowsById.clear();
    eligibleCount = count = 0;
    needsAuth = false;
    transfers = [];
    copies = [];
  }

  list.addEventListener('change', (event) => {
    const check = event.target;
    if (!(check instanceof HTMLInputElement) || check.type !== 'checkbox') return;
    const node = check.parentElement!;
    const row = rowsById.get(node.dataset.row!);
    if (!row || !eligible(row) || row.checked === check.checked) return;
    row.checked = check.checked;
    count += row.checked ? 1 : -1;
    node.dataset.checked = String(row.checked);
    hideFeedback();
    updateBatchControls();
  });

  function renderProgress() {
    resolution.hidden = !progress;
    if (!progress) return;
    const label = paused ? '已暂停' : '已解析';
    progressText.textContent = label + ' ' + progress.offset + ' / ' + progress.total;
    progressBar.max = progress.total;
    progressBar.value = progress.offset;
    pause.textContent = paused ? '继续解析' : '暂停解析';
  }

  function stopResolution(showStatus = false) {
    clearTimeout(nextTimer);
    const previous = progress;
    progress = undefined;
    fetching = false;
    renderProgress();
    if (retryFeedback) hideFeedback();
    if (!previous) return;
    void send({ type: 'resolve.stop', id: previous.id }).catch(() => undefined);
    if (showStatus) {
      progressText.textContent = '已停止解析，保留前 ' + previous.offset + ' / ' + previous.total + ' 项';
      resolution.hidden = false;
      progressBar.hidden = pause.hidden = stop.hidden = true;
    }
  }

  function scheduleNext() {
    clearTimeout(nextTimer);
    if (!progress || paused || fetching) return;
    nextTimer = setTimeout(() => void fetchNext(), progress.delay);
  }

  function pauseForRetry(message: string) {
    paused = true;
    renderProgress();
    report(message, 'error');
    retryFeedback = true;
  }

  async function fetchNext() {
    const current = progress;
    if (!current || paused || fetching || !dialog.open || !active) return;
    fetching = true;
    try {
      const reply = await send({ type: 'resolve.next', id: current.id, offset: current.offset });
      if (current !== progress || !active || !dialog.open) return;
      if (!reply.ok && reply.retryable) {
        pauseForRetry(reply.error + ' 点击“继续解析”重试。');
        return;
      }
      if (!reply.ok || !reply.rows?.length) {
        stopResolution(true);
        report(reply.ok ? '未收到后续文件。' : reply.error, 'error');
        return;
      }
      const start = batchRows.length;
      batchRows.push(...reply.rows.map((item) => ({ item, checked: checkIncoming })));
      progress = reply.progress;
      if (!progress) void send({ type: 'resolve.stop', id: current.id }).catch(() => undefined);
      renderProgress();
      renderBatch(start);
    } catch (error) {
      if (current !== progress || !active || !dialog.open) return;
      pauseForRetry(friendlyError(error, '后续文件解析失败，请点击继续解析重试。'));
    } finally {
      if (current.id === progress?.id || !progress) {
        fetching = false;
        scheduleNext();
      }
    }
  }

  function scheduleAutoDismiss() {
    clearTimeout(feedbackTimer);
    if (!feedbackAutoDismiss || feedbackPaused || dialog.open || feedback.hidden) return;
    feedbackTimer = setTimeout(hideFeedback, 5500);
  }
  feedback.addEventListener('mouseenter', () => {
    feedbackPaused = true;
    clearTimeout(feedbackTimer);
  });
  feedback.addEventListener('mouseleave', () => {
    feedbackPaused = false;
    scheduleAutoDismiss();
  });
  feedback.addEventListener('focusin', () => {
    feedbackPaused = true;
    clearTimeout(feedbackTimer);
  });
  feedback.addEventListener('focusout', (event) => {
    if (!feedback.contains(event.relatedTarget as Node | null)) {
      feedbackPaused = false;
      scheduleAutoDismiss();
    }
  });

  const openSettingsAction: Action = { label: '打开设置', run: () => void openSettings() };
  const authorize: Action = { label: '前往授权', run: () => run(async () => {
    const reply = await send({ type: 'oauth.begin' });
    if (!active) return;
    if (!reply.ok) {
      report(reply.error, 'error', [authorize]);
      return;
    }
    report('请在新标签页完成登录或授权，然后重新解析所选文件。', '', [
      { label: '重新解析', run: () => run(load) },
    ]);
  }) };

  function hideFeedback() {
    clearTimeout(feedbackTimer);
    retryFeedback = false;
    feedbackAutoDismiss = false;
    feedback.hidden = true;
    delete feedback.dataset.tone;
    feedbackActions.replaceChildren();
    manualCopy.hidden = true;
    manualCopy.value = '';
  }

  function report(message: string, tone = '', actions: Action[] = [], loading = false) {
    if (!active) return;
    clearTimeout(feedbackTimer);
    retryFeedback = false;
    feedback.hidden = false;
    if (tone) feedback.dataset.tone = tone;
    else delete feedback.dataset.tone;
    manualCopy.hidden = true;
    manualCopy.value = '';
    status.textContent = message;
    status.dataset.tone = tone;
    status.toggleAttribute('data-loading', loading);
    dismiss.hidden = loading;
    feedbackActions.replaceChildren(...actions.map(({ label, run }) => button(label, run)));
    feedbackAutoDismiss = !actions.length && !loading && tone !== 'error' && !dialog.open;
    scheduleAutoDismiss();
  }

  async function openSettings() {
    try {
      const reply = await send({ type: 'open_settings' });
      if (reply.ok) return;
      throw new Error(reply.error);
    } catch {
      if (!active) return;
      if (feedback.hidden) report('无法打开 LinkSwift 设置。', 'error', [openSettingsAction]);
      else status.textContent += ' 无法打开 LinkSwift 设置。';
    }
  }

  function run(work: () => Promise<void>) {
    if (running || !active) return;
    running = trigger.disabled = true;
    updateBatchControls();
    void work().catch((error: unknown) => {
      report(friendlyError(error, 'LinkSwift 无法完成该操作。'), 'error');
    }).finally(() => {
      running = trigger.disabled = false;
      updateBatchControls();
    });
  }

  function eligible(row: Row) {
    return !row.item.cleanupOnly && !row.item.error && !row.done;
  }

  function selected() {
    return batchRows.filter((row) => row.checked && eligible(row));
  }

  function updateBatchControls() {
    all.checked = count > 0 && count === eligibleCount;
    all.indeterminate = count > 0 && count < eligibleCount;
    all.disabled = running || !eligibleCount;
    download.disabled = running || !count;
    batchCount.textContent = `已选 ${count} / ${eligibleCount}`;
    batchCount.hidden = batchRows.length === 0;
    const { target, mode } = plan;
    const [name, label] = target === 'engine' ? ['Go 下载引擎', '批量下载'] :
      target === 'browser' ? ['浏览器', '用浏览器下载所选文件'] :
        target === 'copy' ? ['复制直链', '批量复制直链'] : [rpcNames[target], '全部推送至 ' + rpcNames[target]];
    modeText.textContent = mode === 'auto' ? '自动 · ' + name : name;
    download.textContent = label;
    if (controlsBusy === running) return;
    controlsBusy = running;
    for (const control of prerequisites.querySelectorAll('button')) control.disabled = running;
    for (const [row, view] of rowNodes) syncDisabled(row, view);
  }

  function syncDisabled(row: Row, view: ReturnType<typeof createRow>) {
    const disabled = running || !!row.done;
    if (view.check && view.check.disabled !== disabled) view.check.disabled = disabled;
    for (const control of view.buttons) if (control.disabled !== running) control.disabled = running;
  }

  function renderBatch(appendFrom = 0) {
    mode.hidden = batchBar.hidden = cleanupView;
    heading.textContent = cleanupView ? `待清理副本（${batchRows.length} 个文件）` : `批量下载（${batchRows.length} 个文件）`;
    const hadAuth = needsAuth;
    const hadTransfers = transfers.length > 0;
    const hadCopies = copies.length > 0;
    if (!appendFrom) resetRows();
    for (let index = appendFrom; index < batchRows.length; index++) {
      const row = batchRows[index];
      rowsById.set(row.item.id, row);
      if (eligible(row)) {
        eligibleCount++;
        if (row.checked) count++;
      }
      if (row.item.error === 'AUTH_REQUIRED') needsAuth = true;
      if (row.item.error === 'SHARE_SAVE_REQUIRED') transfers.push(row);
      if (row.item.tempSaved) copies.push(row);
    }
    if (!appendFrom) prerequisites.replaceChildren();
    if (needsAuth && (!appendFrom || !hadAuth)) {
      prerequisites.prepend(button(authorize.label, authorize.run));
    }
    if (transfers.length && (!appendFrom || !hadTransfers)) {
      const save = button('全部转存并取链', () => run(() => transfer([...transfers], true)));
      save.dataset.action = 'save-all';
      prerequisites.insertBefore(save, prerequisites.querySelector('[data-action=clean-all]'));
    }
    if (copies.length && (!appendFrom || !hadCopies)) {
      const clean = button('清理全部临时转存', () => run(() => cleanup([...copies], true)));
      clean.dataset.action = 'clean-all';
      prerequisites.append(clean);
    }
    prerequisites.hidden = !prerequisites.childElementCount;
    for (const control of prerequisites.querySelectorAll('button')) control.disabled = running;

    if (!appendFrom) {
      for (const [row, view] of rowNodes) {
        if (rowsById.get(row.item.id) !== row) {
          view.node.remove();
          rowNodes.delete(row);
        }
      }
    }
    for (let index = appendFrom; index < batchRows.length; index++) {
      const row = batchRows[index];
      const { node } = syncRow(row);
      if (appendFrom || index === list.childElementCount) list.append(node);
      else if (list.children[index] !== node) list.insertBefore(node, list.children[index] ?? null);
    }
    updateBatchControls();
  }

  // The file and its base actions are immutable for the lifetime of a Row.
  // A transfer replaces that row, even if the worker reuses its ID.
  function createRow(row: Row) {
    const { item } = row;
    const node = doc.createElement('li');
    node.dataset.row = item.id;
    const check = !item.error && !item.cleanupOnly ? doc.createElement('input') : null;
    if (check) {
      check.type = 'checkbox';
      check.setAttribute('aria-label', '选择 ' + item.name);
      node.append(check);
    }
    const label = doc.createElement('span');
    label.className = 'file-label';
    const name = doc.createElement('span');
    name.textContent = item.name;
    label.append(name);
    if (item.relativePath) {
      const path = doc.createElement('small');
      path.textContent = item.relativePath;
      label.append(path);
    }
    const result = doc.createElement('span');
    result.className = 'row-result';
    node.append(label, result);
    const actions = doc.createElement('div');
    actions.className = 'actions';
    const buttons: HTMLButtonElement[] = [];
    if (check) {
      const action = cliAction(row, true);
      const cli = button(action.label, action.run);
      cli.dataset.action = 'copy-cli';
      cli.title = '复制 ' + item.name + ' 的下载命令';
      buttons.push(cli);
    }
    if (item.error === 'SHARE_SAVE_REQUIRED' || (item.error && item.tempSaved)) {
      buttons.push(button(item.tempSaved ? '重新获取直链' : '转存并取链', () => run(() => transfer([row], true))));
    }
    if (item.tempSaved) buttons.push(button('清理临时转存', () => run(() => cleanup([row], true))));
    if (buttons.length) {
      actions.append(...buttons);
      node.append(actions);
    }
    return { node, check, result, actions, buttons, fallback: null as HTMLButtonElement | null };
  }

  function syncRow(row: Row) {
    const view = rowNodes.get(row) ?? createRow(row);
    rowNodes.set(row, view);
    const { node, check, result, actions, buttons } = view;
    const { item } = row;
    const checked = eligible(row) && row.checked;
    const failed = !!(row.failed || item.error);
    if (node.dataset.checked !== String(checked)) node.dataset.checked = String(checked);
    if (node.dataset.done !== String(!!row.done)) node.dataset.done = String(!!row.done);
    if (node.dataset.failed !== String(failed)) node.dataset.failed = String(failed);
    if (check) {
      if (check.checked !== checked) check.checked = checked;
      check.toggleAttribute('data-done', !!row.done);
    }
    const text = row.result ?? (item.error ? adapterErrors[item.error] :
      item.requiredHeaders?.length ? '需下载请求头' : '');
    if (result.textContent !== text) result.textContent = text;
    const tone = failed ? 'error' : row.done ? 'success' : undefined;
    if (result.dataset.tone !== tone) {
      if (tone) result.dataset.tone = tone;
      else delete result.dataset.tone;
    }
    if (row.failed && !item.error) {
      if (!view.fallback) {
        const action = copyAction([row], false);
        view.fallback = button(action.label, action.run);
        buttons.push(view.fallback);
        actions.append(view.fallback);
      }
    } else if (view.fallback) {
      view.fallback.remove();
      buttons.pop();
      view.fallback = null;
    }
    syncDisabled(row, view);
    return view;
  }

  function setRowResult(row: Row, text: string, done: boolean) {
    if (done && eligible(row)) {
      eligibleCount--;
      if (row.checked) count--;
    }
    row.done = done;
    row.failed = !done;
    row.result = text;
    syncRow(row);
  }

  function showBatch(items: PublicRow[], downloadPlan?: DownloadPlan, pending?: BatchProgress) {
    stopResolution();
    progress = pending;
    checkIncoming = true;
    paused = false;
    progressBar.hidden = pause.hidden = stop.hidden = false;
    renderProgress();
    watchClose(++dialogSession);
    rowNodes.clear();
    list.replaceChildren();
    cleanupView = items.every((item) => item.cleanupOnly);
    batchRows = items.map((item) => ({ item, checked: true }));
    plan = downloadPlan ?? { mode: 'auto', target: 'engine' };
    hideFeedback();
    renderBatch();
    dialog.insertBefore(feedback, list);
    if (!dialog.open) dialog.showModal();
    scheduleNext();
  }

  async function load() {
    if (dialog.open) dialog.close();
    clearDialog();
    report('正在解析选中文件…', '', [], true);
    try {
      const reply = await send({ type: 'resolve', files: domSelection(doc) });
      if (!active) return;
      if (!reply.ok) report(reply.error, 'error');
      else if (reply.selectionErrors?.length) {
        const rows = reply.rows ?? [];
        if (rows.length) showBatch(rows, reply.downloadPlan, reply.progress);
        const invalid = reply.selectionErrors.map(({ index, field }) =>
          '第 ' + (index + 1) + ' 项' + (field === 'id' ? '文件标识无效' : '文件名无效'));
        const total = reply.selectionCount === undefined ? '' : '所选 ' + reply.selectionCount + ' 项中，';
        report(total + invalid.length + ' 项解析失败。' + invalid.slice(0, 3).join('、') +
          (invalid.length > 3 ? '等。' : '。'), 'error');
      } else await showResolved(reply.rows ?? [], reply.downloadPlan, reply.progress);
    } catch (error) {
      report(friendlyError(error, 'LinkSwift 无法解析所选文件。'), 'error');
    }
  }

  async function showResolved(items: PublicRow[], downloadPlan?: DownloadPlan, pending?: BatchProgress) {
    if (items.length > 1 || pending) {
      showBatch(items, downloadPlan, pending);
      return;
    }
    const [item] = items;
    if (!item) {
      report('暂无可下载文件。', 'error');
      return;
    }
    const row: Row = { item, checked: true };
    if (item.error) {
      const actions = cleanupAction([row], false);
      if (item.error === 'AUTH_REQUIRED') actions.unshift(authorize);
      if (item.error === 'SHARE_SAVE_REQUIRED' || item.tempSaved) {
        actions.unshift({ label: item.tempSaved ? '重新获取直链' : '转存并下载', run: () => run(() => transfer([row], false)) });
      }
      report(`${item.name}：${adapterErrors[item.error]}`, 'error', actions);
      return;
    }
    plan = downloadPlan ?? { mode: 'auto', target: 'engine' };
    await execute([row], false);
  }

  function cleanupAction(entries: Row[], batch: boolean): Action[] {
    const copies = entries.filter(({ item }) => item.tempSaved);
    return copies.length ? [{
      label: batch ? '清理全部临时转存' : '清理临时转存',
      run: () => run(() => cleanup(copies, batch)),
    }] : [];
  }

  function cliAction(row: Row, batch: boolean, confirmed = false): Action {
    return { label: confirmed ? '确认复制命令' : '复制命令', run: () => run(async () => {
      const session = dialogSession;
      const reply = await send({ type: 'copy_cli', rowId: row.item.id, ...(confirmed ? { confirmed: true } : {}) });
      if (!active || session !== dialogSession) return;
      const actions = batch ? [] : cleanupAction([row], false);
      if (reply.ok && reply.sensitive) {
        report('命令包含 Cookie 或访问令牌，可能留在剪贴板和终端历史中。请勿分享。', '', [
          cliAction(row, batch, true), { label: '取消', run: hideFeedback }, ...actions,
        ]);
        return;
      }
      if (!reply.ok || !reply.copy) {
        report(reply.ok ? '未收到下载命令。' : reply.error, 'error', [cliAction(row, batch), ...actions]);
        return;
      }
      const copied = await writeClipboard(shadow, reply.copy);
      if (!active || session !== dialogSession) return;
      if (copied) report('已复制下载命令：' + row.item.name, 'success', actions);
      else {
        report('无法写入剪贴板，请手动复制下载命令。', 'error', actions);
        showManualCopy(reply.copy, '下载命令', true);
      }
    }) };
  }

  function showManualCopy(value: string, label: string, focus: boolean) {
    manualCopy.setAttribute('aria-label', label);
    manualCopy.hidden = false;
    manualCopy.value = value;
    if (focus) {
      manualCopy.focus();
      manualCopy.select();
    }
  }

  function combineLinks(groups: DirectLinks[]): DirectLinks {
    const requiresHeaders = groups.some((group) => group.requiresHeaders);
    if (groups.some((group) => group.sensitive)) return { sensitive: true, requiresHeaders };
    return { copy: groups.map((group) => group.copy).join('\n'), requiresHeaders };
  }

  function copyAction(entries: Row[], batch: boolean, links?: DirectLinks, confirmed = false, failureNote = ''): Action {
    return { label: confirmed ? '确认复制直链' : batch ? '复制所选直链' : '复制直链', run: () => run(async () => {
      if (links) return copy(entries, batch, links, false, failureNote);
      const session = dialogSession;
      const groups: DirectLinks[] = [];
      for (let i = 0; i < entries.length; i += 1000) {
        const rowIds = entries.slice(i, i + 1000).map(({ item }) => item.id);
        const reply = await send({ type: 'copy_direct', rowIds, ...(confirmed ? { confirmed: true } : {}) });
        if (!active || session !== dialogSession) return;
        if (!reply.ok || !reply.links) {
          report(reply.ok ? '直链地址无效。' : reply.error, 'error', [openSettingsAction]);
          return;
        }
        groups.push(reply.links);
      }
      await copy(entries, batch, combineLinks(groups), false, failureNote);
    }) };
  }

  async function copy(entries: Row[], batch: boolean, links: DirectLinks, automatic = false, failureNote = '') {
    if (links.sensitive) {
      report('直链包含访问令牌，复制后可能留在剪贴板历史中。请勿分享。', '', [
        copyAction(entries, batch, undefined, true, failureNote), { label: '取消', run: hideFeedback },
        ...(batch ? [] : [cliAction(entries[0], false), ...cleanupAction(entries, false)]),
      ]);
      return;
    }
    const session = dialogSession;
    const copied = await writeClipboard(shadow, links.copy);
    if (!active || (batch && session !== dialogSession)) return;
    const actions = batch ? [] : [cliAction(entries[0], false), ...cleanupAction(entries, false)];
    const note = links.requiresHeaders ? '（下载需要额外请求头或 Cookie）' : '';
    if (copied) {
      const label = automatic ? '已自动复制下载链接' : '已复制下载链接';
      const detail = batch ? `${entries.length} 个文件` : entries[0].item.name;
      report(`${label}：${detail}${note}${failureNote}`, failureNote ? 'error' : 'success', actions);
    } else {
      report('无法写入剪贴板，请点击复制直链。' + note, 'error', [copyAction(entries, batch, links, false, failureNote), ...actions]);
      showManualCopy(links.copy, '下载链接', !automatic);
    }
  }

  type DownloadOptions = {
    selectionId?: string;
    allowDuplicate?: boolean;
    browserFailures?: Map<string, string>;
  };

  function downloadError(entries: Row[], batch: boolean, reply: Extract<ReplyData, { ok: false }>, selectionId: string) {
    const failed = new Map(reply.failed?.map(({ id, error }) => [id, error]));
    const available = entries.filter(({ item }) => !failed.has(item.id));
    const linked = reply.linkRowIds && new Set(reply.linkRowIds);
    const copyable = linked ? available.filter(({ item }) => linked.has(item.id)) : available;
    const actions: Action[] = [];
    let note = '';
    if (failed.size) {
      note = `，${failed.size} 个失败。 ${[...new Set(failed.values())].join(' ')}`;
      if (batch) for (const row of entries) {
        const error = failed.get(row.item.id);
        if (error) setRowResult(row, error, false);
      }
    }
    if (reply.downloadPlan) {
      plan = reply.downloadPlan;
      updateBatchControls();
      if (!batch) {
        const name = plan.target === 'engine' ? 'Go 下载引擎' : plan.target === 'browser' ? '浏览器' :
          plan.target === 'copy' ? '复制直链' : rpcNames[plan.target];
        actions.push({ label: '确认使用' + name, run: () => run(() => execute(entries, false)) });
      }
    }
    if (reply.needsConfirmation && available.length) {
      actions.push({ label: '仍尝试浏览器下载', run: () => run(() =>
        execute(available, batch, { selectionId, browserFailures: failed })) });
    }
    if (copyable.length) actions.push(copyAction(copyable, batch, reply.links, false, note));
    actions.push(openSettingsAction);
    if (!batch) actions.push(cliAction(entries[0], false), ...cleanupAction(entries, false));
    const detail = note ? ` 可复制 ${copyable.length} 个文件${note}` : '';
    return { message: reply.error + detail, actions };
  }

  async function execute(entries: Row[], batch: boolean, options: DownloadOptions = {}) {
    if (!entries.length) return;
    const session = dialogSession;
    const { selectionId = crypto.randomUUID(), browserFailures, allowDuplicate } = options;
    // Browser credential preflight must cover the entire selection before dispatch.
    const size = plan.target === 'browser' ? entries.length : 1000;
    const duplicates: Row[] = [];
    const failures: Row[] = [];
    const errors = new Set(browserFailures?.values());
    const links: DirectLinks[] = [];
    let allFailuresLinked = true;
    let success = '';
    let succeeded = 0;
    let interruption: ReturnType<typeof downloadError> | undefined;
    report('正在处理下载…', '', [], true);
    for (let start = 0; start < entries.length; start += size) {
      const group = entries.slice(start, start + size);
      let reply: ReplyData;
      try {
        reply = await send({ type: 'download', rowIds: group.map(({ item }) => item.id), selectionId,
          ...(plan.version ? { planVersion: plan.version } : {}),
          ...(browserFailures ? { forceBrowserDownload: true } : {}),
          ...(allowDuplicate ? { allowDuplicate: true } : {}) });
      } catch (error) {
        reply = { ok: false, error: friendlyError(error, 'LinkSwift 无法启动下载。') };
      }
      if (!active || session !== dialogSession) return;
      if (!reply.ok || !reply.download || (reply.download.plan.target === 'copy' && !reply.download.links)) {
        const error = reply.ok ? { ok: false as const, error: '未收到下载结果。' } : reply;
        interruption = downloadError(group, batch, error, selectionId);
        break;
      }

      const outcome = reply.download;
      plan = outcome.plan;
      const { target, mode } = plan;
      const repeated = new Set(outcome.duplicateRowIds);
      const failed = new Map(outcome.failed.map(({ id, error }) => [id, error]));
      if (target === 'copy') {
        links.push(outcome.links!);
        continue;
      }
      if (outcome.links && !batch && mode === 'auto' && target === 'engine' && failed.size && !repeated.size) {
        await copy(group, false, outcome.links, true);
        return;
      }
      if (outcome.links) links.push(outcome.links);
      else if (failed.size) allFailuresLinked = false;
      success = target === 'engine' ? '已加入下载队列' :
        target === 'browser' ? '已交给浏览器下载' : '已推送至 ' + rpcNames[target];
      for (const row of group) {
        const id = row.item.id;
        const error = failed.get(id);
        if (repeated.has(id)) {
          duplicates.push(row);
          if (batch) setRowResult(row, '重复任务，已在下载队列中', false);
        } else if (error !== undefined) {
          failures.push(row);
          errors.add(error);
          if (batch) setRowResult(row, error, false);
        } else {
          succeeded++;
          if (batch) setRowResult(row, success, true);
        }
      }
      if (batch) updateBatchControls();
    }

    if (interruption && !success) {
      report(interruption.message, 'error', interruption.actions);
      return;
    }
    const combined = links.length ? combineLinks(links) : undefined;
    if (!interruption && plan.target === 'copy' && combined) {
      await copy(entries, batch, combined, true);
      return;
    }
    const actions: Action[] = [];
    const failedCount = failures.length + (browserFailures?.size ?? 0);
    const detail = batch ? `${succeeded} 个文件` : entries[0].item.name;
    let message = `${success}：${detail}`;
    if (duplicates.length) {
      const note = `${duplicates.length} 个重复任务已在下载队列中`;
      message = batch ? message + '，' + note : note;
      actions.push({ label: '确认重复下载', run: () => run(() =>
        execute(duplicates, batch, { selectionId, allowDuplicate: true })) });
    }
    if (failedCount) {
      const reason = [...errors].join(' ');
      message = batch ? `${message}，${failedCount} 个失败。 ${reason}` : reason;
    }
    if (failures.length && !interruption) {
      actions.push(copyAction(failures, batch, allFailuresLinked ? combined : undefined));
      if (!batch && plan.target !== 'engine') {
        actions.push({ label: '重试', run: () => run(() => execute(failures, batch, options)) });
      }
      actions.push(openSettingsAction);
    }
    if (!batch) actions.push(cliAction(entries[0], false), ...cleanupAction(entries, false));
    if (interruption) {
      message += ' 后续批次已停止。' + interruption.message;
      actions.push(...interruption.actions);
    }
    report(message, failedCount || duplicates.length || interruption ? 'error' : 'success', actions);
  }

  async function transfer(entries: Row[], batch: boolean) {
    const session = dialogSession;
    report('正在转存并获取直链…', '', [], true);
    const errors = new Set<string>();
    for (const row of entries) {
      const reply = await send({ type: 'saveShareToDrive', rowId: row.item.id }).catch(() => null);
      if (!active || (batch && session !== dialogSession)) return;
      if (reply?.ok && reply.rows?.length) {
        if (!batch) {
          await showResolved(reply.rows, reply.downloadPlan);
          return;
        }
        if (reply.downloadPlan) plan = reply.downloadPlan;
        const updated = reply.rows.map((item) => ({ item, checked: true }));
        batchRows.splice(batchRows.indexOf(row), 1, ...updated);
        for (const { item } of updated) if (item.error) errors.add(adapterErrors[item.error]);
      } else {
        const error = reply && !reply.ok ? reply.error : '未能解析转存文件。';
        if (!batch) {
          report(error, 'error', [
            { label: '重试', run: () => run(() => transfer([row], false)) }, ...cleanupAction([row], false),
          ]);
          return;
        }
        row.result = error;
        row.failed = true;
        errors.add(error);
      }
    }
    renderBatch();
    report(errors.size ? [...errors].join(' ') : '已转存并获取直链。', errors.size ? 'error' : 'success');
  }

  async function cleanup(entries: Row[], batch: boolean) {
    const session = dialogSession;
    report('正在清理临时转存…', '', [], true);
    const failed: Row[] = [];
    const errors = new Set<string>();
    for (const row of entries) {
      const reply = await send({ type: 'cleanup_temp_save', rowId: row.item.id }).catch(() => null);
      if (!active || (batch && session !== dialogSession)) return;
      if (reply?.ok) batchRows = batchRows.filter((item) => item !== row);
      else {
        failed.push(row);
        errors.add(reply && !reply.ok ? reply.error : '无法清理临时转存。');
      }
    }
    if (batch) renderBatch();
    report(errors.size ? [...errors].join(' ') : '转存副本已移至回收站。', errors.size ? 'error' : 'success',
      batch ? [] : cleanupAction(failed, false));
  }

  function authorizationResult(message: { type?: string; ok?: boolean }, sender: chrome.runtime.MessageSender) {
    if (sender.id !== chrome.runtime.id || sender.tab || message?.type !== 'oauth.result') return;
    if (message.ok) report('授权完成，请重新解析所选文件。', 'success', [{ label: '重新解析', run: () => run(load) }]);
    else report('授权校验失败，请重试。', 'error', [authorize]);
  }
  const runtime = typeof chrome !== 'undefined' ? chrome.runtime : undefined;
  runtime?.onMessage?.addListener(authorizationResult);
  anchor[route.placement](host);
  return () => {
    active = false;
    stopResolution();
    runtime?.onMessage?.removeListener(authorizationResult);
    clearTimeout(feedbackTimer);
    if (dialog.open) dialog.close();
    host.remove();
  };
}
