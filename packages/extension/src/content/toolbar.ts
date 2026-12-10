import type { ModalSettings, PageMessage, PublicRow, ReplyData } from '../shared/messages';
import type { AdapterCode, Selection } from '../adapters';
import { credentialLabels, directoryControl, idmDirectoryNotice, rpcNames } from '../shared/download-controls';
import { engineInstallGuide } from '../shared/engine-install';
import type { Route } from '../shared/routes';
import { rpcExporter, validDirectory } from '../worker/settings';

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
    font: 13px/1.45 system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
    display: inline-flex;
    align-items: center;
    align-self: center;
    vertical-align: middle;
    flex: 0 0 auto;
    width: auto;
    height: auto;
  }
  :host(:not(:last-child)) .root.prepend { margin-right: 8px; }
  :host(:not(:first-child)) .root.append { margin-left: 8px; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  .root {
    --background: #f5f6f8;
    --surface: #ffffff;
    --subtle: #ebedf0;
    --text: #1c1e21;
    --muted: #5f6368;
    --border: rgba(15, 23, 42, .07);
    --divider: rgba(15, 23, 42, .055);
    --accent: #3b6294;
    --accent-hover: #2f5280;
    --accent-ink: #ffffff;
    --tint: #e6eef8;
    --tint-text: #234775;
    --tint-border: #c3d4ea;
    --tint-hover: #dce7f5;
    --success: #247a4d;
    --warning: #a86400;
    --danger: #c43e37;
    --control-shadow: 0 1px 3px rgba(15, 23, 42, .055);
    --card-shadow: 0 2px 8px rgba(15, 23, 42, .06);
    --dialog-shadow: 0 12px 36px rgba(15, 23, 42, .18), 0 2px 8px rgba(15, 23, 42, .07);
    color: var(--text);
  }
  button {
    font: inherit;
    font-weight: 550;
    cursor: pointer;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 4px 10px;
    min-height: 29px;
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--control-shadow);
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }
  button:hover:not(:disabled) { background: var(--subtle); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button:disabled { opacity: .55; cursor: default; }
  .primary, dialog > button {
    background: var(--tint);
    color: var(--tint-text);
    border-color: var(--tint-border);
  }
  .primary:hover:not(:disabled), dialog > button:hover:not(:disabled) {
    background: var(--tint-hover);
  }
  .batch-bar :is([data-action="download-all"], [data-action="save-all"]), .actions button:first-child {
    background: var(--accent);
    color: var(--accent-ink);
    border-color: transparent;
  }
  .batch-bar :is([data-action="download-all"], [data-action="save-all"]):hover:not(:disabled),
  .actions button:first-child:hover:not(:disabled) { background: var(--accent-hover); }
  .primary:active:not(:disabled) { background: var(--tint-border); }
  .primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    padding: 0 11px;
    line-height: 1;
    white-space: nowrap;
  }
  .primary svg { display: block; flex: none; }
  dialog {
    width: min(680px, calc(100vw - 32px));
    max-height: min(86dvh, 680px);
    padding: 16px;
    overflow: auto;
    scrollbar-width: thin;
    border: 1px solid var(--border);
    border-radius: 16px;
    box-shadow: var(--dialog-shadow);
    background: var(--background);
    color: var(--text);
    font: inherit;
  }
  dialog[open] { display: flex; flex-direction: column; gap: 10px; }
  dialog > * { flex-shrink: 0; }
  dialog > button { align-self: flex-start; }
  dialog::backdrop { background: rgba(15, 23, 42, .35); backdrop-filter: blur(3px); }
  h2 { font-size: 16px; font-weight: 650; line-height: 1.25; margin: 0; }
  header, .actions, .batch-bar, .modal-controls, .directory-control { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  header { justify-content: space-between; }
  .engine-install {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 10px;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--control-shadow);
  }
  .engine-status {
    display: flex;
    flex: 1 1 105px;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    color: var(--muted);
    font-size: 12.5px;
    font-weight: 550;
    overflow-wrap: anywhere;
  }
  .engine-status::before {
    content: "";
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    align-self: flex-start;
    margin-top: .48em;
  }
  .engine-status[data-tone="success"] { color: var(--success); }
  .engine-status[data-tone="error"] { color: var(--danger); }
  .engine-guide { margin-inline-start: auto; min-width: 0; }
  .engine-guide summary {
    display: flex;
    align-items: center;
    gap: 7px;
    width: fit-content;
    list-style: none;
    color: var(--accent);
    cursor: pointer;
    font-size: 12px;
    font-weight: 650;
    white-space: nowrap;
  }
  .engine-guide summary::-webkit-details-marker { display: none; }
  .engine-guide summary::after {
    content: "";
    width: 5px;
    height: 5px;
    border: solid currentColor;
    border-width: 0 1.5px 1.5px 0;
    transform: translateY(-1px) rotate(45deg);
  }
  .engine-guide[open] {
    flex-basis: 100%;
    margin-top: 4px;
    padding: 10px 12px;
    border: 1px solid var(--divider);
    border-radius: 10px;
    background: var(--background);
    overflow-wrap: anywhere;
  }
  .engine-guide[open] summary::after { transform: translateY(1px) rotate(225deg); }
  .engine-guide ol { padding-inline-start: 20px; }
  .engine-guide ol li { padding: 2px 0; }
  .engine-guide a { color: var(--accent); }
  .engine-commands { display: grid; gap: 8px; margin-block: 8px; }
  .engine-commands > div { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 3px 8px; align-items: center; }
  .engine-commands strong { grid-column: 1 / -1; }
  .engine-commands code { overflow-wrap: anywhere; user-select: all; }
  .engine-guide > button + span { margin-inline-start: 6px; }
  .modal-controls, .batch-bar, ul > li {
    padding: 11px 12px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--card-shadow);
  }
  .modal-controls { gap: 8px 10px; }
  .directory-settings {
    display: grid;
    flex-basis: 100%;
    gap: 5px;
    min-width: 0;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--divider);
  }
  .directory-control label { display: flex; align-items: center; flex: 1 1 245px; gap: 6px; min-width: 0; }
  .directory-control label > span { flex: none; }
  .directory-control input { flex: 1; width: 100%; min-width: 0; }
  .directory-control select { max-inline-size: min(100%, 200px); }
  select, input:not([type="checkbox"]) {
    font: inherit;
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    min-height: 29px;
    padding: 3px 7px;
    max-width: 100%;
  }
  .modal-controls > label { display: inline-flex; align-items: center; gap: 6px; }
  .directory-feedback, .idm-notice { flex-basis: 100%; }
  .directory-feedback, .directory-summary, .connection-status, .idm-notice {
    color: var(--muted);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .directory-feedback:empty, .directory-summary:empty { display: none; }
  input[type="checkbox"] { accent-color: var(--accent); }
  .badge { font-size: 12px; padding: 2px 7px; border-radius: 8px; background: var(--tint); color: var(--tint-text); }
  .modal-controls .badge.warning {
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--subtle);
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .batch-bar { padding: 10px 12px; gap: 8px; }
  .batch-bar label { display: inline-flex; align-items: center; gap: 5px; margin-inline-end: auto; }
  .batch-bar input[type="checkbox"], ul > li > input[type="checkbox"] { margin: 0; }
  .browser-note {
    flex-basis: 100%;
    padding-top: 6px;
    border-top: 1px solid var(--divider);
    font-size: 11.5px;
    color: var(--muted);
    margin: 0;
  }
  .browser-warning {
    display: grid;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid color-mix(in srgb, var(--warning) 24%, var(--surface));
    border-radius: 14px;
    background: color-mix(in srgb, var(--warning) 9%, var(--surface));
    overflow-wrap: anywhere;
  }
  .browser-warning p { margin: 0; }
  ul { display: grid; gap: 8px; list-style: none; margin: 0; padding: 0; }
  ul:empty { display: none; }
  ul > li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "label badge"
      "error error"
      "actions actions"
      "result result";
    column-gap: 8px;
    align-items: start;
    overflow-wrap: anywhere;
  }
  ul > li:has(> input[type="checkbox"]) {
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-areas:
      "check label badge"
      ". error error"
      ". actions actions"
      ". result result";
  }
  ul > li > input[type="checkbox"] { grid-area: check; margin-top: 3px; }
  .file-label { grid-area: label; min-width: 0; font-weight: 600; }
  .file-label small { display: block; font-weight: 400; color: var(--muted); }
  .row-badges {
    grid-area: badge;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 4px;
    max-inline-size: min(34vw, 220px);
  }
  li .badge.warning { background: color-mix(in srgb, var(--warning) 12%, var(--surface)); color: var(--warning); }
  li > .row-error { grid-area: error; color: var(--danger); font-size: 12px; }
  li > .actions { grid-area: actions; }
  .row-result { grid-area: result; color: var(--success); }
  li > :is(.row-error, .actions, .row-result) { padding-top: 6px; }
  .row-result:empty { display: none; }
  [data-tone="success"] { color: var(--success); }
  [data-tone="error"] { color: var(--danger); }
  .actions button { font-size: 12px; }
  .status:empty, .connection-status:empty {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    margin: 0;
    padding: 0;
  }
  .status {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    padding: 6px 9px;
    border-radius: 11px;
    background: var(--subtle);
    color: var(--muted);
    overflow-wrap: anywhere;
    font-variant-numeric: tabular-nums;
  }
  .status[data-tone="success"] { color: var(--success); }
  .status[data-tone="error"] { color: var(--danger); }
  .status[data-loading]::before, button[aria-busy="true"]:not(.primary)::after {
    content: "";
    display: inline-block;
    flex: none;
    width: 11px;
    height: 11px;
    border: 2px solid var(--tint-border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin .7s linear infinite;
  }
  button[aria-busy="true"]::after { margin-inline-start: 5px; vertical-align: middle; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-color-scheme: dark) {
    .root {
      --background: #1c1d21;
      --surface: #26282e;
      --subtle: #31343d;
      --text: #e8eaed;
      --muted: #9aa0a6;
      --border: rgba(255, 255, 255, .08);
      --divider: rgba(255, 255, 255, .065);
      --accent: #7da7d9;
      --accent-hover: #94b9e5;
      --accent-ink: #1c1d21;
      --tint: #2b3d54;
      --tint-text: #d5e5f8;
      --tint-border: #445f82;
      --tint-hover: #364d68;
      --success: #6bc493;
      --warning: #e5b55c;
      --danger: #ea7f78;
      --control-shadow: 0 1px 3px rgba(0, 0, 0, .16);
      --card-shadow: 0 2px 8px rgba(0, 0, 0, .23);
      --dialog-shadow: 0 12px 36px rgba(0, 0, 0, .42), 0 2px 8px rgba(0, 0, 0, .24);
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

  const trigger = button('LinkSwift', () => {
    trigger.disabled = true;
    void load().finally(() => { trigger.disabled = false; });
  });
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
  const status = doc.createElement('p');
  status.className = 'status';
  status.setAttribute('role', 'status');
  const dialog = doc.createElement('dialog');
  const heading = doc.createElement('h2');
  heading.id = 'linkswift-dialog-title';
  heading.textContent = '下载选中文件';
  dialog.setAttribute('aria-labelledby', heading.id);
  const title = doc.createElement('header');
  title.append(heading, button('关闭', () => dialog.close()));
  const engine = engineInstallGuide(doc, () => send({ type: 'engine.probe' }));
  const install = doc.createElement('div');
  install.className = 'engine-install';
  install.append(engine.status, engine.panel);
  const list = doc.createElement('ul');
  const controls = doc.createElement('div');
  controls.className = 'modal-controls';
  const batchBar = doc.createElement('div');
  batchBar.className = 'batch-bar';
  controls.hidden = batchBar.hidden = true;

  const directory = directoryControl(doc, '本批次保存目录', '', [], (initialDir) =>
    send({ type: 'pick_directory', initialDir }));
  const summary = doc.createElement('span');
  summary.className = 'directory-summary';
  const directorySettings = doc.createElement('div');
  directorySettings.className = 'directory-settings';
  directorySettings.append(directory.wrapper, summary);
  const targetLabel = doc.createElement('label');
  targetLabel.textContent = '外部下载器 ';
  const target = doc.createElement('select');
  for (const [value, label] of Object.entries(rpcNames)) {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = label;
    target.append(option);
  }
  targetLabel.append(target);
  const connection = doc.createElement('span');
  connection.className = 'connection-status';
  connection.setAttribute('role', 'status');
  const test = button('测试', () => void testConnection());
  const credential = doc.createElement('span');
  credential.className = 'badge warning';
  const idmNote = doc.createElement('span');
  idmNote.className = 'idm-notice';
  idmNote.textContent = idmDirectoryNotice;
  controls.append(directorySettings, targetLabel, test, connection, credential, idmNote);

  const allLabel = doc.createElement('label');
  const all = doc.createElement('input');
  all.type = 'checkbox';
  allLabel.append(all, ' 全选');
  const download = button('批量下载', () => void runRows('submit', selected('submit')));
  const browser = button('用浏览器下载所选文件', () => void downloadInBrowser(selected('browser')));
  const push = button('全部推送至下载器', () => void runRows('push', selected('push')));
  const saveAll = button('全部转存并取链', () => void runRows('saveShareToDrive', needingSave()));
  const cleanAll = button('清理全部临时转存', () => void runRows('cleanup_temp_save', havingCopies()));
  download.dataset.action = 'download-all';
  browser.dataset.action = 'browser-download-all';
  push.dataset.action = 'push-all';
  saveAll.dataset.action = 'save-all';
  cleanAll.dataset.action = 'clean-all';
  const browserNote = doc.createElement('p');
  browserNote.className = 'browser-note';
  browserNote.textContent = '浏览器下载使用浏览器的保存设置，不提供多分片并发或 SHA-256 校验。';
  batchBar.append(allLabel, download, browser, push, saveAll, cleanAll, browserNote);
  const warning = doc.createElement('div');
  warning.className = 'browser-warning';
  warning.hidden = true;
  const warningText = doc.createElement('p');
  warningText.setAttribute('role', 'status');
  const warningActions = doc.createElement('div');
  warningActions.className = 'actions';
  warningActions.append(button('安装下载引擎', () => engine.open()),
    button('仍尝试浏览器下载', () => void downloadInBrowser(browserConfirmation, true)));
  warning.append(warningText, warningActions);
  const auth = button('前往授权', () => void copyOrAuthorize(auth, { type: 'oauth.begin' },
    '请在新打开的标签页完成授权，然后重新解析所选文件。'));
  auth.hidden = true;
  dialog.append(title, status, install, controls, batchBar, warning, list, auth);
  root.append(trigger, dialog);
  shadow.append(style, root);
  anchor[route.placement](host);

  type RowAction = 'submit' | 'push' | 'saveShareToDrive' | 'cleanup_temp_save';
  type Row = {
    item: PublicRow;
    node: HTMLLIElement;
    feedback: HTMLSpanElement;
    check?: HTMLInputElement;
    download?: HTMLButtonElement;
    browser?: HTMLButtonElement;
    push?: HTMLButtonElement;
    save?: HTMLButtonElement;
    clean?: HTMLButtonElement;
    queued: boolean;
    browserStarted: boolean;
    pushed: Set<string>;
  };
  const headerNames = { referer: 'Referer', cookie: 'Cookie', userAgent: 'User-Agent' };
  const rows = new Map<string, Row>();
  let settings: ModalSettings | undefined;
  let generation = 0;
  let probe = 0;
  let running = false;
  let browserConfirmation: Row[] = [];

  function report(message: string, tone = '') {
    status.textContent = message;
    status.dataset.tone = tone;
  }

  function busy(control: HTMLButtonElement, pending: boolean) {
    control.disabled = pending;
    if (pending) control.setAttribute('aria-busy', 'true');
    else control.removeAttribute('aria-busy');
  }

  function rpcTarget() {
    return rpcExporter(target.value) ? target.value : 'aria2';
  }

  function pushKey() {
    return JSON.stringify([rpcTarget(), directory.input.value || settings?.rpcDirs[rpcTarget()] || '']);
  }

  function selected(action: 'submit' | 'push' | 'browser') {
    const key = pushKey();
    return [...rows.values()].filter((row) => {
      if (!row.check?.checked) return false;
      if (action === 'submit') return !row.queued;
      if (action === 'browser') return !row.browserStarted;
      return !row.pushed.has(key);
    });
  }

  function needingSave() {
    return [...rows.values()].filter(({ item }) => item.error === 'SHARE_SAVE_REQUIRED');
  }

  function havingCopies() {
    return [...rows.values()].filter(({ item }) => item.tempSaved);
  }

  function updateControls() {
    const eligible = [...rows.values()].filter(({ check }) => check);
    const checked = eligible.filter(({ check }) => check?.checked).length;
    const saves = needingSave().length;
    const copies = havingCopies().length;
    all.checked = checked > 0 && checked === eligible.length;
    all.indeterminate = checked > 0 && checked < eligible.length;
    all.disabled = running || !eligible.length;
    download.disabled = running || !selected('submit').length;
    browser.disabled = running || !selected('browser').length;
    push.disabled = running || !selected('push').length;
    saveAll.disabled = cleanAll.disabled = running;
    saveAll.hidden = !saves;
    cleanAll.hidden = copies < 2;
    allLabel.hidden = download.hidden = browser.hidden = push.hidden = browserNote.hidden = !eligible.length;
    batchBar.hidden = !eligible.length && !saves && copies < 2;

    const key = pushKey();
    for (const row of rows.values()) {
      if (row.check && row.download && row.push) {
        row.check.disabled = running;
        row.download.disabled = running || row.queued;
        row.download.textContent = row.queued ? '已加入队列' : '下载';
        const pushed = row.pushed.has(key);
        row.push.disabled = running || pushed;
        row.push.textContent = pushed ? '已推送' : '一键推送';
      }
      if (row.browser) {
        row.browser.disabled = running || row.browserStarted;
        row.browser.textContent = row.browserStarted ? '已交给浏览器' : '用浏览器下载';
      }
      if (row.save) row.save.disabled = running;
      if (row.clean) row.clean.disabled = running;
    }
  }

  function showDirectories() {
    const engine = settings?.engineDir || '宿主默认目录';
    const rpc = settings?.rpcDirs[rpcTarget()] || '下载器默认目录';
    directory.input.placeholder = settings?.engineDir || '使用各下载器的默认目录';
    summary.textContent = directory.input.value ? '' :
      `Go 引擎 · ${engine}${rpcTarget() === 'idm' ? '' : ' · ' + rpcNames[rpcTarget()] + ' · ' + rpc}`;
    idmNote.hidden = rpcTarget() !== 'idm';
  }

  function resetConnection() {
    probe++;
    busy(test, false);
    connection.textContent = '';
    connection.title = '';
    delete connection.dataset.tone;
  }

  target.onchange = () => {
    resetConnection();
    showDirectories();
    updateControls();
  };
  directory.input.oninput = () => {
    directory.feedback.textContent = '';
    showDirectories();
    updateControls();
  };
  all.onchange = () => {
    for (const { check } of rows.values()) if (check) check.checked = all.checked;
    clearBrowserWarning();
    updateControls();
  };

  async function testConnection() {
    const request = ++probe;
    busy(test, true);
    connection.textContent = '检测中';
    connection.title = '';
    delete connection.dataset.tone;
    try {
      const result = await send({ type: 'rpc.test', target: rpcTarget() });
      if (!active || request !== probe) return;
      connection.textContent = result.ok ? `已连接${result.connection ? ' · ' + result.connection : ''}` : '未连接 · ' + result.error;
      connection.dataset.tone = result.ok ? 'success' : 'error';
    } catch (error) {
      if (active && request === probe) {
        connection.textContent = '未连接 · ' + friendlyError(error, 'LinkSwift 暂不可用。');
        connection.dataset.tone = 'error';
      }
    } finally {
      if (active && request === probe) busy(test, false);
    }
  }

  async function load() {
    generation++;
    rows.clear();
    list.replaceChildren();
    list.setAttribute('aria-busy', 'true');
    controls.hidden = batchBar.hidden = auth.hidden = true;
    engine.panel.open = false;
    clearBrowserWarning();
    resetConnection();
    status.setAttribute('data-loading', '');
    report('正在解析直链…');
    if (!dialog.open) dialog.showModal();
    try {
      const resolution = send({ type: 'resolve', files: domSelection(doc) });
      void engine.check();
      const result = await resolution;
      if (!active) return;
      if (!result.ok) {
        report(result.error, 'error');
        return;
      }
      settings = result.modalSettings;
      target.value = settings?.rpcTarget ?? 'aria2';
      directory.input.value = '';
      directory.feedback.textContent = '';
      directory.setRecent(settings?.recentDirs ?? []);
      credential.textContent = '导出凭据 · ' + credentialLabels[settings?.forwardCredentials ?? 'minimum'];
      showDirectories();
      controls.hidden = false;
      report(result.rows?.length ? '' : '暂无可下载文件。');
      auth.hidden = !result.needsOAuth;
      for (const item of result.rows ?? []) list.append(renderRow(item).node);
      updateControls();
    } catch (error) {
      if (active) report(friendlyError(error, 'LinkSwift 无法解析所选文件。'), 'error');
    } finally {
      list.removeAttribute('aria-busy');
      status.removeAttribute('data-loading');
    }
  }

  function renderRow(item: PublicRow, previous?: Row): Row {
    const node = doc.createElement('li');
    node.dataset.row = item.id;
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
    const actions = doc.createElement('div');
    actions.className = 'actions';
    const feedback = doc.createElement('span');
    feedback.className = 'row-result';
    feedback.setAttribute('role', 'status');
    const row: Row = {
      item, node, feedback, queued: previous?.queued ?? false, browserStarted: previous?.browserStarted ?? false,
      pushed: previous?.pushed ?? new Set(),
    };
    if (!item.error) {
      const check = doc.createElement('input');
      check.type = 'checkbox';
      check.checked = previous?.check?.checked ?? true;
      check.setAttribute('aria-label', '选择 ' + item.name);
      check.onchange = () => {
        clearBrowserWarning();
        updateControls();
      };
      row.check = check;
      node.append(check);
    }
    node.append(label);

    const badges = doc.createElement('div');
    badges.className = 'row-badges';
    function badge(text: string, warning = false) {
      const badge = doc.createElement('span');
      badge.className = warning ? 'badge warning' : 'badge';
      badge.textContent = text;
      badges.append(badge);
    }

    if (item.requiredHeaders?.length) {
      badge('需要 ' + item.requiredHeaders.map((name) => headerNames[name]).join('、'), true);
    }
    if (item.tempSaved) badge('/' + item.tempSaved.folderName);
    if (badges.childElementCount) node.append(badges);
    if (item.error) {
      const error = doc.createElement('span');
      error.className = 'row-error';
      error.textContent = adapterErrors[item.error];
      node.append(error);
      if (item.error === 'SHARE_SAVE_REQUIRED' || item.tempSaved) {
        row.save = button(item.tempSaved ? '重新获取直链' : '转存至 /LinkSwift转存 并取链',
          () => void runRows('saveShareToDrive', [row]));
        row.save.dataset.action = 'save';
        actions.append(row.save);
      }
    } else {
      row.download = button('下载', () => void runRows('submit', [row]));
      row.download.dataset.action = 'download';
      row.browser = button('用浏览器下载', () => void downloadInBrowser([row]));
      row.browser.dataset.action = 'browser-download';
      row.push = button('一键推送', () => void runRows('push', [row]));
      row.push.dataset.action = 'push';
      actions.append(row.download, row.browser, row.push);
      for (const [type, label] of [
        ['copy_direct', '复制直链'], ['copy_cli', '复制 CLI'],
        ...(item.hasMirrors ? [['mirrors', '复制备用地址'] as const] : []),
      ] as const) {
        const copy = button(label, () => {
          const dir = type === 'copy_cli' ? readDirectory() : '';
          if (dir === null) return;
          void copyOrAuthorize(copy, { type, rowId: item.id, ...(dir ? { batchSaveDir: dir } : {}) }, '已复制到剪贴板。');
        });
        actions.append(copy);
      }
    }
    if (item.tempSaved) {
      row.clean = button('清理临时转存', () => void runRows('cleanup_temp_save', [row]));
      row.clean.dataset.action = 'clean';
      actions.append(row.clean);
    }
    if (actions.childElementCount) node.append(actions);
    node.append(feedback);
    rows.set(item.id, row);
    return row;
  }

  function readDirectory() {
    const dir = directory.input.value;
    if (validDirectory(dir)) return dir;
    directory.feedback.textContent = '请输入有效的绝对下载目录。';
    directory.input.focus();
    return null;
  }

  function clearBrowserWarning() {
    browserConfirmation = [];
    warning.hidden = true;
  }

  async function downloadInBrowser(entries: Row[], force = false) {
    if (running || !entries.length) return;
    clearBrowserWarning();
    running = trigger.disabled = true;
    updateControls();
    report('正在启动浏览器下载…');
    try {
      const result = await send({
        type: 'browser.download', rowIds: entries.map(({ item }) => item.id),
        ...(force ? { forceBrowserDownload: true } : {}),
      });
      if (!active) return;
      if (!result.ok) {
        if (result.needsConfirmation && !force) {
          browserConfirmation = entries;
          warningText.textContent = result.error;
          warning.hidden = false;
          report('');
        } else report(result.error, 'error');
        return;
      }
      if (!result.browserDownloads) {
        report('无法启动浏览器下载。', 'error');
        return;
      }
      const failed = new Set(result.browserDownloads.failedRowIds);
      for (const row of entries) {
        row.browserStarted = !failed.has(row.item.id);
        row.feedback.textContent = row.browserStarted ? '已交给浏览器下载。' : '浏览器未能启动下载。';
        row.feedback.dataset.tone = row.browserStarted ? '' : 'error';
      }
      const started = entries.length - failed.size;
      report(`已交给浏览器下载 ${started} 个文件${failed.size ? `，${failed.size} 个未能启动` : ''}。`,
        failed.size ? 'error' : 'success');
    } catch (error) {
      if (active) report(friendlyError(error, '无法启动浏览器下载。'), 'error');
    } finally {
      running = trigger.disabled = false;
      if (active) updateControls();
    }
  }

  const actionLabels: Record<RowAction, { pending: string; success: string; count: string }> = {
    submit: { pending: '正在加入下载队列…', success: '已加入 LinkSwift 下载队列。', count: '已加入队列' },
    push: { pending: '正在推送至下载器…', success: '已推送至下载器。', count: '已推送' },
    saveShareToDrive: { pending: '正在转存并获取直链…', success: '已转存并获取直链。', count: '已转存并取链' },
    cleanup_temp_save: { pending: '正在清理临时转存…', success: '转存副本已移至回收站。', count: '已清理' },
  };

  async function runRows(type: RowAction, entries: Row[]) {
    if (running || !entries.length) return;
    const dest = rpcTarget();
    const dir = type === 'submit' || (type === 'push' && dest !== 'idm') ? readDirectory() : '';
    if (dir === null) return;
    clearBrowserWarning();
    const key = pushKey();
    const options = dir ? { batchSaveDir: dir } : {};
    const labels = actionLabels[type];
    const errors = new Set<string>();
    let failed = 0;
    running = trigger.disabled = true;
    updateControls();
    report(labels.pending);
    try {
      for (const row of entries) {
        if (!active) return;
        const rowId = row.item.id;
        row.feedback.textContent = labels.pending;
        row.feedback.dataset.tone = '';
        let error = '';
        let current = row;
        try {
          let message: PageMessage;
          if (type === 'push') message = { type: 'push', rowId, target: dest, ...options };
          else if (type === 'submit') message = { type: 'submit', rowId, ...options };
          else if (type === 'saveShareToDrive') message = { type: 'saveShareToDrive', rowId };
          else message = { type: 'cleanup_temp_save', rowId };
          const result = await send(message);
          if (!active) return;
          if (!result.ok) {
            error = result.error;
            if (result.engineOffline) {
              engine.showStatus(false, result.error);
              if (dialog.open && !engine.panel.open) engine.open();
            }
          }
          else if (type === 'submit') row.queued = true;
          else if (type === 'push') row.pushed.add(key);
          else if (type === 'cleanup_temp_save') {
            rows.delete(rowId);
            row.node.remove();
          } else {
            const updated = result.rows?.[0];
            if (!updated) error = '未能解析转存文件。';
            else {
              if (updated.error) error = adapterErrors[updated.error];
              if (!error || updated.tempSaved) {
                current = renderRow(updated, row);
                row.node.replaceWith(current.node);
              }
            }
          }
        } catch (failure) {
          error = friendlyError(failure, 'LinkSwift 无法完成该操作。');
        }
        current.feedback.textContent = error || labels.success;
        current.feedback.dataset.tone = error ? 'error' : '';
        if (error) {
          failed++;
          errors.add(error);
        }
      }
      if (entries.length === 1) report(failed ? [...errors][0]! : labels.success, failed ? 'error' : 'success');
      else {
        const count = entries.length - failed;
        report(`${labels.count} ${count} 个文件${failed ? `，${failed} 个失败。${[...errors].join(' ')}` : '。'}`,
          failed ? 'error' : 'success');
      }
    } finally {
      running = trigger.disabled = false;
      if (active) updateControls();
    }
  }

  async function copyOrAuthorize(control: HTMLButtonElement, message: PageMessage, success: string) {
    const request = generation;
    busy(control, true);
    try {
      const result = await send(message);
      if (!active || request !== generation) return;
      if (!result.ok) {
        report(result.error, 'error');
        return;
      }
      if (result.copy !== undefined) await doc.defaultView!.navigator.clipboard.writeText(result.copy);
      if (active && request === generation) report(success, 'success');
    } catch (error) {
      if (active && request === generation) report(friendlyError(error, 'LinkSwift 无法完成该操作。'), 'error');
    } finally {
      busy(control, false);
    }
  }

  return () => {
    active = false;
    if (dialog.open) dialog.close();
    host.remove();
  };
}
