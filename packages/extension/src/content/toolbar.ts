import type { BatchFormat } from '../exports';
import { createI18n } from '../shared/i18n';
import { formatBytes, hashNames } from '../shared/format';
import { settingsKey } from '../worker/settings';
import type { BatchProgress, DirectLinks, DownloadPlan, PageMessage, PublicRow, ReplyData } from '../shared/messages';
import type { AdapterCode, Selection } from '../adapters';
import { downloadText, rpcNames } from '../shared/download-controls';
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
    font: 13px/1.5 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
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
    --background: #f2f5fb;
    --bg-ambient: radial-gradient(circle at 12% 0%, rgba(110, 164, 232, 0.14), transparent 46%), radial-gradient(circle at 90% 8%, rgba(155, 198, 248, 0.12), transparent 42%), #f2f5fb;
    --surface: rgba(255, 255, 255, 0.86);
    --surface-solid: #ffffff;
    --surface-raised: rgba(255, 255, 255, 0.96);
    --surface-glass: rgba(247, 250, 255, 0.80);
    --input-bg: #f5f8fd;
    --subtle: #e8eef8;
    --subtle-hover: #dce6f5;
    --text: #131b2b;
    --text-secondary: #38455c;
    --muted: #5c6b82;
    --border: rgba(20, 38, 70, 0.08);
    --control-border: rgba(20, 38, 70, 0.14);
    --control-border-hover: rgba(50, 98, 168, 0.30);
    --divider: rgba(20, 38, 70, 0.065);
    --accent: #3262a8;
    --accent-hover: #26508e;
    --accent-ink: #ffffff;
    --accent-ring: rgba(50, 98, 168, 0.22);
    --tint: #e6eef8;
    --tint-hover: #dae7f7;
    --tint-text: #234775;
    --tint-border: #c3d4ea;
    --success: #157448;
    --success-bg: rgba(21, 116, 72, 0.09);
    --success-border: rgba(21, 116, 72, 0.20);
    --warning: #9a5804;
    --warning-bg: rgba(217, 138, 17, 0.11);
    --warning-border: rgba(217, 138, 17, 0.24);
    --danger: #c03430;
    --danger-bg: rgba(192, 52, 48, 0.09);
    --danger-border: rgba(192, 52, 48, 0.22);
    --shadow-control: 0 1px 2px rgba(15, 29, 58, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.8);
    --shadow-card: 0 2px 8px rgba(15, 29, 58, 0.045), 0 1px 2px rgba(15, 29, 58, 0.03), inset 0 1px 0 rgba(255, 255, 255, 0.85);
    --shadow-dialog: 0 20px 48px rgba(15, 29, 58, 0.16), 0 4px 14px rgba(15, 29, 58, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.88);
    --backdrop: rgba(15, 26, 46, 0.26);
    --backdrop-blur: 4px;
    --radius-xs: 6px;
    --radius-sm: 9px;
    --radius-md: 12px;
    --radius-lg: 16px;
    --radius-xl: 20px;
    --radius-pill: 999px;
    --motion: 160ms cubic-bezier(.22, 1, .36, 1);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--text);
    text-align: left;
    white-space: normal;
  }

  @media (prefers-color-scheme: dark) {
    .root {
      --background: #0f141e;
      --bg-ambient: radial-gradient(circle at 14% 0%, rgba(92, 148, 224, 0.14), transparent 46%), radial-gradient(circle at 86% 12%, rgba(65, 116, 196, 0.09), transparent 42%), #0f141e;
      --surface: rgba(23, 31, 46, 0.86);
      --surface-solid: #171f2e;
      --surface-raised: #222d42;
      --surface-glass: rgba(20, 27, 41, 0.82);
      --input-bg: #121824;
      --subtle: #1b2436;
      --subtle-hover: #253147;
      --text: #edf2fa;
      --text-secondary: #c2cde0;
      --muted: #90a0b8;
      --border: rgba(190, 212, 245, 0.09);
      --control-border: rgba(176, 204, 242, 0.30);
      --control-border-hover: rgba(142, 184, 242, 0.50);
      --field-border: color-mix(in srgb, var(--control-border) 75%, #b0ccf2);
      --divider: rgba(190, 212, 245, 0.07);
      --accent: #6ea4e8;
      --accent-hover: #88b7f0;
      --accent-ink: #0c1320;
      --accent-ring: rgba(110, 164, 232, 0.28);
      --tint: #2b3d54;
      --tint-hover: #354b67;
      --tint-text: #d5e5f8;
      --tint-border: #445f82;
      --success: #6ad8a2;
      --success-bg: rgba(106, 216, 162, 0.12);
      --success-border: rgba(106, 216, 162, 0.24);
      --warning: #f3c469;
      --warning-bg: rgba(243, 196, 105, 0.12);
      --warning-border: rgba(243, 196, 105, 0.24);
      --danger: #f48a82;
      --danger-bg: rgba(244, 138, 130, 0.13);
      --danger-border: rgba(244, 138, 130, 0.26);
      --shadow-control: 0 1px 2px rgba(0, 0, 0, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      --shadow-card: 0 3px 12px rgba(0, 0, 0, 0.24), 0 1px 2px rgba(0, 0, 0, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      --shadow-dialog: 0 24px 56px rgba(0, 0, 0, 0.54), 0 4px 16px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      --backdrop: rgba(6, 10, 18, 0.54);
    }
  }

  button, input, textarea {
    min-width: 0;
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    font: inherit;
    background-color: var(--input-bg);
    color: var(--text);
    transition: background-color var(--motion), border-color var(--motion), color var(--motion),
      box-shadow var(--motion), transform var(--motion);
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 32px;
    padding: 3px 10px;
    font-size: 12.5px;
    font-weight: 500;
    background: var(--surface-raised);
    color: var(--text-secondary);
    box-shadow: var(--shadow-control);
    cursor: pointer;
  }
  button:where(:enabled:hover) { background: var(--subtle); border-color: var(--control-border-hover); }
  button:enabled:active { transform: translateY(1px); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  :disabled { cursor: default; opacity: .58; box-shadow: none; }
  button.primary {
    height: 32px;
    padding: 0 12px 0 10px;
    font-size: 13px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    background: var(--tint);
    color: var(--tint-text);
    border-color: var(--tint-border);
  }
  .primary svg { display: block; flex: none; }
  .primary:enabled:hover {
    background: var(--tint-hover);
    box-shadow: var(--shadow-control), 0 3px 10px var(--accent-ring);
  }
  .primary:enabled:hover:not(:active) { transform: translateY(-1px); }
  .root > .settings-link { background: var(--surface-glass); color: var(--tint-text); }
  .root > .settings-link:enabled:hover { background: var(--tint-hover); }

  dialog, .feedback {
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border);
    backdrop-filter: blur(16px);
    overflow-wrap: anywhere;
  }
  dialog {
    width: min(540px, calc(100vw - 32px));
    max-height: min(86dvh, 680px);
    padding: 18px;
    border-radius: 18px;
    box-shadow: var(--shadow-dialog);
    font: inherit;
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
    gap: 12px;
    animation: dialog-in var(--motion);
  }
  dialog > :not(ul) { flex-shrink: 0; }
  dialog::backdrop {
    background: var(--backdrop);
    backdrop-filter: blur(var(--backdrop-blur));
    animation: fade-in var(--motion);
  }
  header, .actions, .batch-bar, .mode, .resolution {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  header, .mode { justify-content: space-between; }
  h2 { font-size: 16px; font-weight: 600; line-height: 1.3; letter-spacing: -.02em; margin: 0; }
  header button, .mode button, .resolution button, li button, .feedback button {
    min-height: 28px;
    padding: 2px 9px;
    font-size: 12px;
  }
  header button, .mode button, [data-action="copy-cli"], .feedback .dismiss {
    border-radius: var(--radius-pill);
    background: transparent;
    color: var(--muted);
    border-color: transparent;
    box-shadow: none;
  }
  header button:enabled:hover, .feedback .dismiss:enabled:hover {
    background: var(--subtle);
    color: var(--text);
  }
  .mode {
    padding: 6px 8px 6px 12px;
    border-radius: var(--radius-md);
    background: var(--input-bg);
    border: 1px solid var(--border);
    color: var(--text-secondary);
    font-size: 12px;
    font-weight: 500;
  }
  .mode button, [data-action="copy-cli"] {
    background: color-mix(in srgb, var(--surface-raised) 60%, transparent);
    color: var(--tint-text);
  }
  @media (prefers-color-scheme: dark) {
    [data-action="copy-cli"] {
      background: rgba(255, 255, 255, 0.06);
      border-color: rgba(176, 204, 242, 0.28);
    }
  }
  .mode button:enabled:hover, [data-action="copy-cli"]:enabled:hover {
    background: var(--surface-raised);
    border-color: var(--control-border);
    color: var(--accent);
  }
  .resolution span { font-size: 12px; color: var(--muted); }
  .resolution progress {
    flex: 1 1 70px;
    height: 6px;
    accent-color: var(--accent);
    min-width: 40px;
  }
  [data-action="clean-all"] {
    color: var(--danger);
    background: var(--danger-bg);
    border-color: var(--danger-border);
    box-shadow: none;
  }
  [data-action="clean-all"]:enabled:hover { border-color: var(--danger); }
  .batch-filters, .script-formats, .extensions {
    display: flex; align-items: center; gap: 6px;
  }
  .batch-filters { flex-wrap: wrap; }
  .batch-filters textarea {
    flex: 1 1 140px; resize: none; padding: 5px 9px; height: 32px; overflow: hidden; white-space: nowrap;
  }
  .extensions { width: 100%; overflow-x: auto; scrollbar-width: thin; padding: 2px; }
  .extensions button { border-radius: var(--radius-pill); min-height: 26px; flex: none; }
  .extensions [aria-pressed=true] { background: var(--tint); color: var(--tint-text); border-color: var(--tint-border); }
  .script-formats label { display: flex; align-items: center; gap: 6px; font-size: 12px; cursor: pointer; }
  .script-formats { flex-wrap: wrap; margin-top: 6px; }
  .scripts summary { color: var(--accent); cursor: pointer; font-weight: 500; font-size: 12px; }
  .file-info .hash { color: var(--success); background: var(--success-bg); border-radius: 6px; padding: 2px 5px; }
  .no-matches { color: var(--muted); text-align: center; }
  .batch-bar { padding-inline-start: 12px; }
  .batch-bar label {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-secondary);
    cursor: pointer;
    user-select: none;
  }
  .batch-count {
    margin-inline-end: auto;
    padding: 3px 9px;
    border-radius: var(--radius-pill);
    background: var(--subtle);
    color: var(--text-secondary);
    font-size: 11.5px;
    font-weight: 500;
  }
  [data-action="download-all"] {
    background: var(--accent);
    color: var(--accent-ink);
    border-color: transparent;
    padding-inline: 14px;
    box-shadow: 0 2px 5px var(--accent-ring), inset 0 1px rgba(255, 255, 255, .16);
  }
  [data-action="download-all"]:enabled:hover { background: var(--accent-hover); }

  input, textarea { border-color: var(--field-border, var(--control-border)); }
  input[type="checkbox"] {
    appearance: none;
    display: grid;
    place-items: center;
    flex: none;
    width: 16px;
    height: 16px;
    margin: 0;
    padding: 0;
    border-radius: 5px;
    cursor: pointer;
  }
  input:enabled:hover { border-color: var(--accent); }
  input:is(:checked, :indeterminate) {
    background: var(--accent);
    border-color: var(--accent);
  }
  input:is(:checked, :indeterminate):enabled:hover { background: var(--accent-hover); }
  input:is(:checked, :indeterminate)::after {
    content: "";
    background: var(--accent-ink);
  }
  /* Use an SVG path directly so the host page's image policy cannot block the tick. */
  input:checked::after {
    width: 12px;
    height: 12px;
    clip-path: path("M.5 6.2 2 4.7 4.6 7.3 10 1.9 11.5 3.4 4.6 10.3Z");
  }
  input:indeterminate::after {
    width: 8px;
    height: 2px;
    clip-path: none;
  }
  input:disabled { cursor: default; }
  input:focus-visible, textarea:focus-visible {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-ring);
  }

  dialog, ul, .feedback {
    scrollbar-width: thin;
    scrollbar-color: var(--control-border-hover) transparent;
    overscroll-behavior: contain;
  }
  ul::-webkit-scrollbar { width: 6px; }
  ul::-webkit-scrollbar-track { background: transparent; }
  ul::-webkit-scrollbar-thumb {
    background: var(--control-border-hover);
    border-radius: var(--radius-pill);
  }
  ul {
    overflow: auto;
    min-height: 46px;
    list-style: none;
    margin: 0;
    padding: 0;
    border-radius: var(--radius-md);
    background: var(--surface-glass);
    box-shadow: 0 0 0 1px var(--border);
  }
  ul:empty, .row-result:empty { display: none; }
  li {
    display: grid;
    grid-template-columns: 16px minmax(0, 1fr) auto;
    grid-template-rows: 1fr auto;
    grid-template-areas: "check label actions" ". result actions";
    align-items: center;
    column-gap: 10px;
    padding: 9px 12px;
    transition: background-color var(--motion);
  }
  /* Cleanup and unresolved rows have no checkbox. */
  li:has(> .file-info:first-child) {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: "label actions" "result actions";
  }
  li + li { border-top: 1px solid var(--control-border); }
  li:where(:hover) { background-color: var(--subtle); }
  li[data-checked="true"] {
    background-color: color-mix(in srgb, var(--accent) 9%, transparent);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  li[data-checked="true"]:where(:hover) {
    background-color: color-mix(in srgb, var(--accent) 15%, transparent);
  }
  li[data-done="true"] .file-label { color: var(--muted); }
  li[data-failed="true"] {
    background-color: var(--danger-bg);
    box-shadow: inset 3px 0 0 var(--danger);
  }
  li > input { grid-area: check; }
  .file-info { grid-area: label; font-weight: 550; }
  .file-info small, .row-result {
    display: block;
    margin-top: 2px;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 400;
  }
  .file-info small { font: 400 12px/1.5 var(--mono); }
  .row-result {
    grid-area: result;
    color: color-mix(in srgb, var(--muted) 70%, var(--text-secondary));
  }
  li > .actions {
    grid-area: actions;
    justify-content: flex-end;
    max-width: 178px;
    gap: 6px;
  }

  .feedback {
    padding: 12px 14px;
    border-radius: 14px;
    border-left: 3px solid var(--accent);
    box-shadow: var(--shadow-card);
  }
  .feedback[data-tone="success"] {
    border-color: var(--success-border);
    border-left-color: var(--success);
  }
  .feedback[data-tone="error"] {
    border-color: var(--danger-border);
    border-left-color: var(--danger);
  }
  .root > .feedback {
    position: fixed;
    bottom: 18px;
    right: 18px;
    z-index: 2147483647;
    width: max-content;
    max-width: min(420px, calc(100vw - 32px));
    max-height: calc(100dvh - 36px);
    overflow: auto;
    box-shadow: var(--shadow-dialog);
    animation: toast-in var(--motion);
  }
  .feedback-line {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    justify-content: space-between;
  }
  .feedback .actions:not(:empty) { margin-top: 9px; gap: 6px; }
  .feedback .actions button:first-child {
    background: var(--tint);
    color: var(--tint-text);
    border-color: var(--tint-border);
  }
  .feedback .actions button:first-child:enabled:hover { background: var(--tint-hover); }
  .feedback textarea {
    display: block;
    width: 100%;
    max-height: 96px;
    margin-top: 8px;
    padding: 6px 8px;
    font: 12px/1.5 var(--mono);
    resize: vertical;
  }
  .feedback .dismiss {
    flex: none;
    width: 28px;
    padding: 0;
    margin: -4px -6px -4px 0;
    font: 400 20px/1 system-ui, sans-serif;
  }
  .status { margin: 0; font-weight: 500; line-height: 1.55; }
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
  @keyframes fade-in { from { opacity: 0; } }
  @keyframes toast-in {
    from { opacity: 0; transform: translateY(6px); }
  }
  @keyframes dialog-in {
    from { opacity: 0; transform: translateY(4px) scale(.985); }
  }
  @media (max-width: 480px) {
    dialog[open] { padding: 12px; gap: 10px; }
    li {
      grid-template-columns: 16px minmax(0, 1fr);
      grid-template-areas: "check label" ". result" ". actions";
    }
    li:has(> .file-info:first-child) {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas: "label" "result" "actions";
    }
    li > .actions { margin-top: 6px; justify-content: flex-start; max-width: none; }
    .batch-bar { padding: 0; }
    .batch-bar label { margin-inline-start: 12px; }
    .batch-bar button { width: 100%; }
  }
  @media (forced-colors: active) {
    input[type="checkbox"] { appearance: auto; }
    input::after { display: none; }
    :focus-visible { outline: 2px solid Highlight !important; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after, dialog::backdrop { animation: none !important; transition: none !important; }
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
  const language = createI18n();
  const { t } = language;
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
    if (label === 'LinkSwift') node.textContent = label;
    else language.label(node, label);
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
  icon.setAttribute('width', '16');
  icon.setAttribute('height', '16');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', 'M15.6 14.6h2.3a4 4 0 1 0-.4-8 4.8 4.8 0 0 0-8.7-2.2 3.4 3.4 0 0 0-4 2.7 3.9 3.9 0 0 0 .7 7.5c4.6 0 6.3-7.9 12.4-8');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.95');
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
  dismiss.className = 'dismiss';
  language.bind(dismiss, () => dismiss.setAttribute('aria-label', t('关闭提示')));
  feedbackLine.append(status, dismiss);
  const feedbackActions = doc.createElement('div');
  feedbackActions.className = 'actions';
  const manualCopy = doc.createElement('textarea');
  manualCopy.readOnly = true;
  manualCopy.hidden = true;
  manualCopy.rows = 3;
  language.bind(manualCopy, () => manualCopy.setAttribute('aria-label', t('下载链接')));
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

  const filters = doc.createElement('div');
  filters.className = 'batch-filters';
  const search = doc.createElement('textarea');
  search.rows = 1;
  search.setAttribute('role', 'searchbox');
  search.setAttribute('aria-multiline', 'false');
  search.onkeydown = event => { if (event.key === 'Enter') event.preventDefault(); };
  language.bind(search, () => {
    search.placeholder = t('搜索文件名或路径');
    search.setAttribute('aria-label', search.placeholder);
  });
  const extensions = doc.createElement('div');
  extensions.className = 'extensions';
  const chips = new Map<string, HTMLButtonElement>();
  const invert = button('反选', () => toggleRows());
  invert.dataset.action = 'invert';
  filters.append(search, invert, extensions);
  const noMatches = doc.createElement('div');
  noMatches.className = 'no-matches';
  language.label(noMatches, '没有匹配的文件');
  let extension = '';
  let query = '';
  let visible = 0;
  search.oninput = () => {
    search.value = search.value.replace(/[\r\n]+/g, ' ');
    query = search.value.trim().toLowerCase();
    filterRows();
  };

  function suffix(item: PublicRow) {
    const dot = item.name.lastIndexOf('.');
    return dot > 0 && dot < item.name.length - 1 ? item.name.slice(dot).toLowerCase() : '';
  }

  function chip(value: string) {
    if (chips.has(value)) return;
    const node = button(value || '全部', () => {
      extension = value;
      for (const [key, chip] of chips) chip.setAttribute('aria-pressed', String(key === value));
      filterRows();
    });
    node.setAttribute('aria-pressed', String(value === extension));
    chips.set(value, node);
    extensions.append(node);
  }

  function matches({ item }: Row) {
    return (!extension || suffix(item) === extension) &&
      (!query || item.name.toLowerCase().includes(query) || !!item.relativePath?.toLowerCase().includes(query));
  }

  function updateVisibility(row: Row, node: HTMLElement) {
    node.hidden = !matches(row);
    if (node.hidden) return;
    visible++;
    if (!eligible(row)) return;
    eligibleCount++;
    if (row.checked) count++;
  }

  function filterRows() {
    visible = count = eligibleCount = 0;
    for (const [row, view] of rowNodes) updateVisibility(row, view.node);
    list.scrollTop = 0;
    hideFeedback();
    updateBatchControls();
  }

  const scripts = doc.createElement('details');
  scripts.className = 'scripts';
  const summary = doc.createElement('summary');
  language.label(summary, '导出批量脚本');
  const formats = doc.createElement('div');
  formats.className = 'script-formats';
  const saveScript = doc.createElement('input');
  saveScript.type = 'checkbox';
  saveScript.onchange = hideFeedback;
  const saveLabel = doc.createElement('label');
  saveLabel.append(saveScript, '保存为文件');
  language.label(saveLabel.lastChild!, '保存为文件');
  const scriptButtons = (['aria2c', 'bash', 'powershell'] as const).map(format => {
    const label = { aria2c: 'aria2c -i', bash: 'Bash', powershell: 'PowerShell' }[format];
    const node = button(label, () => run(() => exportScript(selected().map(row => row.item.id), format, saveScript.checked)));
    node.dataset.format = format;
    formats.append(node);
    return node;
  });
  formats.append(saveLabel);
  scripts.append(summary, formats);

  const allLabel = doc.createElement('label');
  const all = doc.createElement('input');
  all.type = 'checkbox';
  allLabel.append(all, '全选');
  language.label(allLabel.lastChild!, '全选');
  all.onchange = () => toggleRows(all.checked);
  function toggleRows(checked?: boolean) {
    if (!query && !extension && checked !== undefined) checkIncoming = checked;
    for (const [row, view] of rowNodes) {
      if (view.node.hidden || !eligible(row) || row.checked === checked) continue;
      row.checked = !row.checked;
      view.check!.checked = row.checked;
      view.node.dataset.checked = String(row.checked);
      count += row.checked ? 1 : -1;
    }
    hideFeedback();
    updateBatchControls();
  }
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
  language.bind(progressBar, () => progressBar.setAttribute('aria-label', t('获取直链进度')));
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
  dialog.append(title, mode, resolution, prerequisites, filters, noMatches, list, scripts, batchBar);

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
  type Row = { item: PublicRow; checked: boolean; ambiguous?: boolean; done?: boolean; result?: string; failed?: boolean };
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
    visible = eligibleCount = count = 0;
    chips.clear();
    extensions.replaceChildren();
    chip('');
    needsAuth = false;
    transfers = [];
    copies = [];
  }

  list.addEventListener('change', (event) => {
    const check = event.target;
    if (!(check instanceof HTMLInputElement) || check.type !== 'checkbox') return;
    const node = check.parentElement!;
    const row = rowsById.get(node.dataset.row!);
    if (!row || node.hidden || !eligible(row) || row.checked === check.checked) return;
    row.checked = check.checked;
    count += row.checked ? 1 : -1;
    node.dataset.checked = String(row.checked);
    hideFeedback();
    updateBatchControls();
  });

  function renderProgress() {
    resolution.hidden = !progress;
    if (!progress) return;
    const listing = progress.listingDone === false || progress.totalKnown === false;
    language.bind(progressText, () => {
      if (progress) progressText.textContent = t(paused ? '已暂停' : '已解析') + ' ' + progress.offset +
        (listing ? ' · ' + t('正在列出文件夹…') : ' / ' + progress.total);
    });
    if (listing) progressBar.removeAttribute('value');
    else {
      progressBar.max = progress.total;
      progressBar.value = progress.offset;
    }
    language.label(pause, paused ? '继续解析' : '暂停解析');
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
      const total = previous.listingDone === false || previous.totalKnown === false ? '' : ' / ' + previous.total;
      language.bind(progressText, () => {
        progressText.textContent = language.en ? 'Stopped. Kept ' + previous.offset + total :
          '已停止解析，保留前 ' + previous.offset + total + ' 项';
      });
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
        pauseForRetry(t(reply.error) + (language.en ? ' Click Resume to retry.' : ' 点击“继续解析”重试。'));
        return;
      }
      if (!reply.ok || (!reply.rows?.length && !reply.progress)) {
        stopResolution(true);
        report(reply.ok ? '未收到后续文件。' : reply.error, 'error');
        return;
      }
      const start = batchRows.length;
      batchRows.push(...(reply.rows ?? []).map((item) => ({ item, checked: checkIncoming })));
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
    language.label(status, message);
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
      else status.textContent += ' ' + t('无法打开 LinkSwift 设置。');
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
    return batchRows.filter((row) => row.checked && eligible(row) && matches(row));
  }

  function updateBatchControls() {
    all.checked = count > 0 && count === eligibleCount;
    all.indeterminate = count > 0 && count < eligibleCount;
    all.disabled = invert.disabled = running || !eligibleCount;
    saveScript.disabled = running;
    for (const button of scriptButtons) button.disabled = running || !count;
    noMatches.hidden = !batchRows.length || visible > 0;
    list.hidden = !visible;
    download.disabled = running || !count;
    batchCount.textContent = `${t('已选')} ${count} / ${eligibleCount}`;
    batchCount.hidden = batchRows.length === 0;
    const { target, mode } = plan;
    const [name, label] = target === 'engine' ? ['Go 下载引擎', '批量下载'] :
      target === 'browser' ? ['浏览器', '用浏览器下载所选文件'] :
        target === 'copy' ? ['复制直链', '批量复制直链'] : [rpcNames[target], t('全部推送至') + ' ' + rpcNames[target]];
    modeText.textContent = (mode === 'auto' ? t('自动') + ' · ' : '') + t(name);
    download.textContent = t(label);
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
    mode.hidden = filters.hidden = scripts.hidden = batchBar.hidden = cleanupView;
    const title = t(cleanupView ? '待清理副本' : '批量下载');
    heading.textContent = language.en ? `${title} (${batchRows.length} files)` : `${title}（${batchRows.length} 个文件）`;
    const hadAuth = needsAuth;
    const hadTransfers = transfers.length > 0;
    const hadCopies = copies.length > 0;
    if (!appendFrom) resetRows();
    for (let index = appendFrom; index < batchRows.length; index++) {
      const row = batchRows[index];
      rowsById.set(row.item.id, row);
      chip(suffix(row.item));
      if (row.item.error === 'AUTH_REQUIRED') needsAuth = true;
      if (row.item.error === 'SHARE_SAVE_REQUIRED') transfers.push(row);
      if (row.item.tempSaved) copies.push(row);
    }
    if (extension && !chips.has(extension)) {
      extension = '';
      chips.get('')!.setAttribute('aria-pressed', 'true');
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
      updateVisibility(row, node);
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
      language.bind(check, () => check.setAttribute('aria-label', t('选择') + ' ' + item.name));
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
    const info = doc.createElement('span');
    info.className = 'file-info';
    info.append(label);
    const hash = item.expectedHash ?? (item.sha256 ? { algorithm: 'sha256', value: item.sha256 } : undefined);
    if (item.size != null || hash) {
      const meta = doc.createElement('small');
      if (item.size != null) meta.append(formatBytes(Number(item.size)));
      if (hash) {
        const badge = doc.createElement('span');
        badge.className = 'hash';
        badge.title = hash.value;
        badge.textContent = hashNames[hash.algorithm] + ' ' + hash.value.slice(0, 8) + '…';
        meta.append(' ', badge);
      }
      info.append(meta);
    }
    const result = doc.createElement('span');
    result.className = 'row-result';
    node.append(info, result);
    const actions = doc.createElement('div');
    actions.className = 'actions';
    const buttons: HTMLButtonElement[] = [];
    if (check) {
      const action = cliAction(row, true);
      const cli = button(action.label, action.run);
      cli.dataset.action = 'copy-cli';
      language.bind(cli, () => {
        cli.textContent = t(action.label);
        cli.title = language.en ? 'Copy download command for ' + item.name : '复制 ' + item.name + ' 的下载命令';
      });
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
    if (result.textContent !== t(text)) result.textContent = t(text);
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
    if (done && eligible(row) && matches(row)) {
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
    extension = query = search.value = '';
    saveScript.checked = scripts.open = false;
    cleanupView = items.length > 0 && items.every((item) => item.cleanupOnly);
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
        if (language.en) {
          const errors = reply.selectionErrors.slice(0, 3).map(({ index, field }) =>
            'Item ' + (index + 1) + (field === 'id' ? ' has an invalid ID' : ' has an invalid name'));
          report(reply.selectionErrors.length + ' invalid selections. ' + errors.join('. '), 'error');
          return;
        }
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
      report(item.name + (language.en ? ': ' : '：') + t(adapterErrors[item.error]), 'error', actions);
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

  async function exportScript(rowIds: string[], format: BatchFormat, save: boolean, confirmed = false) {
    const session = dialogSession;
    const parts: string[] = [];
    // Only the current 1,000 rows require fresh links. Publish after every chunk is cleared.
    for (let i = 0; i < rowIds.length; i += 1000) {
      const reply = await send({ type: 'cli.batchExport', rowIds: rowIds.slice(i, i + 1000), format,
        ...(i > 0 && { previousRowIds: rowIds.slice(0, i) }),
        ...(confirmed ? { confirmed: true } : {}) });
      if (!active || session !== dialogSession || !dialog.open) return;
      if (reply.ok && reply.sensitive) {
        report(save ? '脚本包含 Cookie 或访问令牌，下载后会以明文保存。请勿分享。' :
          '脚本包含 Cookie 或访问令牌，可能留在剪贴板和终端历史中。请勿分享。', '', [
          { label: save ? '确认下载脚本' : '确认复制脚本', run: () => run(() => exportScript(rowIds, format, save, true)) },
          { label: '取消', run: hideFeedback },
        ]);
        return;
      }
      if (!reply.ok || !reply.copy) {
        report(reply.ok ? '未收到批量脚本。' : reply.error, 'error');
        return;
      }
      parts.push(reply.copy);
    }
    const script = parts.join('');
    if (save) {
      const ext = { aria2c: 'txt', bash: 'sh', powershell: 'ps1' }[format];
      downloadText(doc, 'linkswift.' + ext, script);
      report('已开始下载。', 'success');
      return;
    }
    const copied = await writeClipboard(shadow, script);
    if (!active || session !== dialogSession || !dialog.open) return;
    if (copied) report('已复制批量脚本。', 'success');
    else {
      report('无法写入剪贴板，请手动复制脚本。', 'error');
      showManualCopy(script, '批量脚本', true);
    }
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
      if (copied) report((language.en ? 'Command copied: ' : '已复制下载命令：') + row.item.name, 'success', actions);
      else {
        report('无法写入剪贴板，请手动复制下载命令。', 'error', actions);
        showManualCopy(reply.copy, '下载命令', true);
      }
    }) };
  }

  function showManualCopy(value: string, label: string, focus: boolean) {
    language.bind(manualCopy, () => manualCopy.setAttribute('aria-label', t(label)));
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

  function fileCount(n: number) {
    return language.en ? n + (n === 1 ? ' file' : ' files') : n + ' 个文件';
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
    const note = !links.requiresHeaders ? '' : language.en ? ' (requires headers or cookies)' : '（下载需要额外请求头或 Cookie）';
    if (copied) {
      const label = automatic ? '已自动复制下载链接' : '已复制下载链接';
      const detail = batch ? fileCount(entries.length) : entries[0].item.name;
      report(t(label) + (language.en ? ': ' : '：') + detail + note + failureNote, failureNote ? 'error' : 'success', actions);
    } else {
      report((language.en ? 'Clipboard unavailable. Click Copy links.' : '无法写入剪贴板，请点击复制直链。') + note, 'error', [copyAction(entries, batch, links, false, failureNote), ...actions]);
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
      note = (language.en ? `, ${failed.size} failed. ` : `，${failed.size} 个失败。 `) + [...new Set(failed.values())].map(t).join(' ');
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
        actions.push({ label: (language.en ? 'Use ' : '确认使用') + t(name), run: () => run(() => execute(entries, false)) });
      }
    }
    if (reply.needsConfirmation && available.length) {
      actions.push({ label: '仍尝试浏览器下载', run: () => run(() =>
        execute(available, batch, { selectionId, browserFailures: failed })) });
    }
    if (copyable.length) actions.push(copyAction(copyable, batch, reply.links, false, note));
    actions.push(openSettingsAction);
    if (!batch) actions.push(cliAction(entries[0], false), ...cleanupAction(entries, false));
    const detail = note ? (language.en ? ' Can copy ' : ' 可复制 ') + fileCount(copyable.length) + note : '';
    return { message: t(reply.error) + detail, actions };
  }

  async function execute(entries: Row[], batch: boolean, options: DownloadOptions = {}) {
    if (!entries.length) return;
    if (entries.some(row => row.ambiguous)) {
      report('请先检查外部下载器队列，避免重复下载。', 'error', [
        { label: '已确认任务不存在，重试', run: () => run(async () => {
          for (const row of entries) delete row.ambiguous;
          await execute(entries, batch, options);
        }) },
        { label: '取消', run: hideFeedback },
      ]);
      return;
    }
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
      const failed = new Map(outcome.failed.map(item => [item.id, item]));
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
        target === 'browser' ? '已交给浏览器下载' : t('已推送至') + ' ' + rpcNames[target];
      for (const row of group) {
        const id = row.item.id;
        const failure = failed.get(id);
        if (repeated.has(id)) {
          duplicates.push(row);
          if (batch) setRowResult(row, '重复任务，已在下载队列中', false);
        } else if (failure) {
          failures.push(row);
          errors.add(failure.error);
          row.ambiguous = failure.ambiguous;
          if (batch && row.ambiguous && row.checked) {
            row.checked = false;
            if (matches(row)) count--;
          }
          if (batch) setRowResult(row, failure.error, false);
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
    const detail = batch ? fileCount(succeeded) : entries[0].item.name;
    let message = t(success) + (language.en ? ': ' : '：') + detail;
    if (duplicates.length) {
      const note = language.en ? `${duplicates.length} already queued` : `${duplicates.length} 个重复任务已在下载队列中`;
      message = batch ? message + (language.en ? ', ' : '，') + note : note;
      actions.push({ label: '确认重复下载', run: () => run(() =>
        execute(duplicates, batch, { selectionId, allowDuplicate: true })) });
    }
    if (failedCount) {
      const reason = [...errors].map(t).join(' ');
      message = batch ? message + (language.en ? `, ${failedCount} failed. ` : `，${failedCount} 个失败。 `) + reason : reason;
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
      message += (language.en ? ' Further batches stopped. ' : ' 后续批次已停止。') + interruption.message;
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
    report(errors.size ? [...errors].map(t).join(' ') : '已转存并获取直链。', errors.size ? 'error' : 'success');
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
    report(errors.size ? [...errors].map(t).join(' ') : '转存副本已移至回收站。', errors.size ? 'error' : 'success',
      batch ? [] : cleanupAction(failed, false));
  }

  function authorizationResult(message: { type?: string; ok?: boolean }, sender: chrome.runtime.MessageSender) {
    if (sender.id !== chrome.runtime.id || sender.tab || message?.type !== 'oauth.result') return;
    if (message.ok) report('授权完成，请重新解析所选文件。', 'success', [{ label: '重新解析', run: () => run(load) }]);
    else report('授权校验失败，请重试。', 'error', [authorize]);
  }
  function applyLocale(value: unknown) {
    const locale = value && typeof value === 'object' && 'locale' in value && value.locale === 'en' ? 'en' : 'zh-CN';
    if (!active || !language.setLocale(locale, root)) return;
    host.lang = locale;
    if (dialog.open) renderBatch();
  }
  let changed = false;
  function onStorageChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
    if (area !== 'local' || !changes[settingsKey]) return;
    changed = true;
    applyLocale(changes[settingsKey].newValue);
  }
  const storage = typeof chrome !== 'undefined' ? chrome.storage : undefined;
  storage?.onChanged?.addListener(onStorageChange);
  void storage?.local?.get(settingsKey).then(data => {
    if (!changed) applyLocale(data[settingsKey]);
  }).catch(() => undefined);
  const runtime = typeof chrome !== 'undefined' ? chrome.runtime : undefined;
  runtime?.onMessage?.addListener(authorizationResult);
  anchor[route.placement](host);
  return () => {
    active = false;
    stopResolution();
    runtime?.onMessage?.removeListener(authorizationResult);
    storage?.onChanged?.removeListener(onStorageChange);
    clearTimeout(feedbackTimer);
    if (dialog.open) dialog.close();
    host.remove();
  };
}
