import type { DirectLinks, DownloadPlan, PageMessage, PublicRow, ReplyData } from '../shared/messages';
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
    --danger: #c43e37;
    --control-shadow: 0 1px 3px rgba(15, 23, 42, .055);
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
  .primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    padding: 0 11px;
    line-height: 1;
    white-space: nowrap;
    background: var(--tint);
    color: var(--tint-text);
    border-color: var(--tint-border);
  }
  .primary:hover:not(:disabled) { background: var(--tint-hover); }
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
  dialog[open] { display: flex; flex-direction: column; gap: 10px; }
  dialog > :not(ul) { flex-shrink: 0; }
  dialog::backdrop { background: rgba(15, 23, 42, .35); }
  h2 { font-size: 16px; font-weight: 650; margin: 0; }
  header, .actions, .batch-bar, .mode { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  header, .batch-bar { justify-content: space-between; }
  .mode { color: var(--muted); }
  .settings-link { color: var(--tint-text); background: transparent; box-shadow: none; border-color: transparent; }
  [data-action="download-all"] { background: var(--accent); color: var(--accent-ink); border-color: transparent; }
  [data-action="download-all"]:hover:not(:disabled) { background: var(--accent-hover); }
  input[type="checkbox"] { accent-color: var(--accent); }
  .batch-bar label { display: flex; align-items: center; gap: 6px; }
  ul { overflow: auto; min-height: 0; list-style: none; margin: 0; padding: 0; }
  li {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr) auto;
    align-items: start;
    gap: 4px 8px;
    padding: 8px 4px;
    border-bottom: 1px solid var(--divider);
    overflow-wrap: anywhere;
  }
  li > input { margin: 3px 0 0; }
  .file-label { grid-column: 2; font-weight: 600; }
  .file-label small, .row-result { display: block; color: var(--muted); font-weight: 400; font-size: 12px; }
  li > .actions, .row-result { grid-column: 2 / -1; }
  .row-result:empty { display: none; }
  .feedback {
    padding: 9px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    overflow-wrap: anywhere;
  }
  .root > .feedback {
    position: fixed;
    inset: auto 16px 16px auto;
    z-index: 2147483647;
    inline-size: max-content;
    max-inline-size: min(440px, calc(100vw - 32px));
    box-shadow: var(--dialog-shadow);
  }
  .feedback-line { display: flex; align-items: baseline; gap: 8px; justify-content: space-between; }
  .feedback .actions:not(:empty) { margin-block-start: 6px; }
  .feedback textarea { display: block; width: 100%; margin-block-start: 6px; font: inherit; }
  .feedback [aria-label="关闭提示"] { border: 0; background: transparent; box-shadow: none; min-height: 0; padding: 0 3px; }
  .status { margin: 0; }
  [data-tone="success"] { color: var(--success); }
  [data-tone="error"] { color: var(--danger); }
  .status[data-loading]::before {
    content: "";
    display: inline-block;
    width: 11px;
    height: 11px;
    margin-inline-end: 6px;
    border: 2px solid var(--tint-border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin .7s linear infinite;
  }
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
      --danger: #ea7f78;
      --control-shadow: 0 1px 3px rgba(0, 0, 0, .16);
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
  const dismiss = button('×', hideFeedback);
  dismiss.setAttribute('aria-label', '关闭提示');
  feedbackLine.append(status, dismiss);
  const feedbackActions = doc.createElement('div');
  feedbackActions.className = 'actions';
  const manualCopy = doc.createElement('textarea');
  manualCopy.readOnly = true;
  manualCopy.hidden = true;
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
    for (const row of batchRows) if (eligible(row)) row.checked = all.checked;
    hideFeedback();
    renderBatch();
  };
  const list = doc.createElement('ul');
  const batchBar = doc.createElement('div');
  batchBar.className = 'batch-bar';
  const download = button('批量下载', () => run(() => execute(selected(), true)));
  download.dataset.action = 'download-all';
  batchBar.append(allLabel, download);
  dialog.append(title, mode, prerequisites, list, batchBar);
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      hideFeedback();
      root.append(feedback);
    }
  });
  root.append(trigger, feedback, dialog);
  shadow.append(style, root);

  type Action = { label: string; run: () => void };
  type Row = { item: PublicRow; checked: boolean; done?: boolean; result?: string; failed?: boolean };
  let batchRows: Row[] = [];
  let plan: DownloadPlan = { mode: 'auto', target: 'engine' };
  let running = false;
  let feedbackTimer: ReturnType<typeof setTimeout>;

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
    feedback.hidden = true;
    feedbackActions.replaceChildren();
    manualCopy.value = '';
  }

  function report(message: string, tone = '', actions: Action[] = [], loading = false) {
    if (!active) return;
    clearTimeout(feedbackTimer);
    feedback.hidden = false;
    manualCopy.hidden = true;
    manualCopy.value = '';
    status.textContent = message;
    status.dataset.tone = tone;
    status.toggleAttribute('data-loading', loading);
    dismiss.hidden = loading;
    feedbackActions.replaceChildren(...actions.map(({ label, run }) => button(label, run)));
    if (!actions.length && !loading && !dialog.open) feedbackTimer = setTimeout(hideFeedback, 5500);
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
    return !row.item.error && !row.done;
  }

  function selected() {
    return batchRows.filter((row) => row.checked && eligible(row));
  }

  function updateBatchControls() {
    const eligibleCount = batchRows.filter(eligible).length;
    const count = selected().length;
    all.checked = count > 0 && count === eligibleCount;
    all.indeterminate = count > 0 && count < eligibleCount;
    all.disabled = running || !eligibleCount;
    download.disabled = running || !count;
    const { target, mode } = plan;
    const [name, label] = target === 'engine' ? ['Go 下载引擎', '批量下载'] :
      target === 'browser' ? ['浏览器', '用浏览器下载所选文件'] :
        target === 'copy' ? ['复制直链', '批量复制直链'] : [rpcNames[target], '全部推送至 ' + rpcNames[target]];
    modeText.textContent = mode === 'auto' ? '自动 · ' + name : name;
    download.textContent = label;
    for (const control of prerequisites.querySelectorAll('button')) control.disabled = running;
    for (const control of list.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) {
      control.disabled = running || control.hasAttribute('data-done');
    }
  }

  function renderBatch() {
    heading.textContent = `批量下载（${batchRows.length} 个文件）`;
    prerequisites.replaceChildren();
    if (batchRows.some(({ item }) => item.error === 'AUTH_REQUIRED')) {
      prerequisites.append(button(authorize.label, authorize.run));
    }
    const transfers = batchRows.filter(({ item }) => item.error === 'SHARE_SAVE_REQUIRED');
    if (transfers.length) {
      const save = button('全部转存并取链', () => run(() => transfer(transfers, true)));
      save.dataset.action = 'save-all';
      prerequisites.append(save);
    }
    const copies = batchRows.filter(({ item }) => item.tempSaved);
    if (copies.length) {
      const clean = button('清理全部临时转存', () => run(() => cleanup(copies, true)));
      clean.dataset.action = 'clean-all';
      prerequisites.append(clean);
    }
    prerequisites.hidden = !prerequisites.childElementCount;
    list.replaceChildren(...batchRows.map(renderRow));
    updateBatchControls();
  }

  function renderRow(row: Row) {
    const { item } = row;
    const node = doc.createElement('li');
    node.dataset.row = item.id;
    if (!item.error) {
      const check = doc.createElement('input');
      check.type = 'checkbox';
      check.checked = row.checked && !row.done;
      check.toggleAttribute('data-done', !!row.done);
      check.setAttribute('aria-label', '选择 ' + item.name);
      check.onchange = () => {
        row.checked = check.checked;
        hideFeedback();
        updateBatchControls();
      };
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
    node.append(label);

    const rowStatus = doc.createElement('span');
    rowStatus.className = 'row-result';
    rowStatus.textContent = row.result ?? (item.error ? adapterErrors[item.error] :
      item.requiredHeaders?.length ? '需下载请求头' : '');
    if (row.failed || item.error) rowStatus.dataset.tone = 'error';
    node.append(rowStatus);

    const actions = doc.createElement('div');
    actions.className = 'actions';
    if (item.error === 'SHARE_SAVE_REQUIRED' || (item.error && item.tempSaved)) {
      actions.append(button(item.tempSaved ? '重新获取直链' : '转存并取链', () => run(() => transfer([row], true))));
    }
    if (item.tempSaved) actions.append(button('清理临时转存', () => run(() => cleanup([row], true))));
    if (row.failed && !item.error) {
      const copyLink = copyAction([row], false);
      actions.append(button(copyLink.label, copyLink.run));
    }
    if (actions.childElementCount) node.append(actions);
    return node;
  }

  function showBatch(items: PublicRow[], downloadPlan?: DownloadPlan) {
    batchRows = items.map((item) => ({ item, checked: true }));
    plan = downloadPlan ?? plan;
    hideFeedback();
    renderBatch();
    dialog.insertBefore(feedback, list);
    if (!dialog.open) dialog.showModal();
  }

  async function load() {
    hideFeedback();
    if (dialog.open) dialog.close();
    root.append(feedback);
    report('正在解析选中文件…', '', [], true);
    try {
      const reply = await send({ type: 'resolve', files: domSelection(doc) });
      if (!active) return;
      if (!reply.ok) report(reply.error, 'error');
      else await showResolved(reply.rows ?? [], reply.downloadPlan);
    } catch (error) {
      report(friendlyError(error, 'LinkSwift 无法解析所选文件。'), 'error');
    }
  }

  async function showResolved(items: PublicRow[], downloadPlan?: DownloadPlan) {
    if (items.length > 1) {
      showBatch(items, downloadPlan);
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
    await execute([row], false);
  }

  function cleanupAction(entries: Row[], batch: boolean): Action[] {
    const copies = entries.filter(({ item }) => item.tempSaved);
    return copies.length ? [{
      label: batch ? '清理全部临时转存' : '清理临时转存',
      run: () => run(() => cleanup(copies, batch)),
    }] : [];
  }

  function copyAction(entries: Row[], batch: boolean, links?: DirectLinks): Action {
    return { label: batch ? '复制所选直链' : '复制直链', run: () => run(async () => {
      if (!links) {
        const reply = await send({ type: 'copy_direct', rowIds: entries.map(({ item }) => item.id) });
        if (!active) return;
        if (!reply.ok || !reply.links) {
          report(reply.ok ? '直链地址无效。' : reply.error, 'error', [openSettingsAction]);
          return;
        }
        links = reply.links;
      }
      await copy(entries, batch, links);
    }) };
  }

  async function copy(entries: Row[], batch: boolean, links: DirectLinks, automatic = false) {
    const copied = await writeClipboard(shadow, links.copy);
    if (!active) return;
    const actions = batch ? [] : cleanupAction(entries, false);
    const note = links.requiresHeaders ? '（下载需要额外请求头或 Cookie）' : '';
    if (copied) {
      const label = automatic ? '已自动复制下载链接' : '已复制下载链接';
      const detail = batch ? `${entries.length} 个文件` : entries[0].item.name;
      report(`${label}：${detail}${note}`, 'success', actions);
    } else {
      report('无法写入剪贴板，请点击复制直链。' + note, 'error', [copyAction(entries, batch, links), ...actions]);
      if (!automatic) {
        manualCopy.hidden = false;
        manualCopy.value = links.copy;
        manualCopy.focus();
        manualCopy.select();
      }
    }
  }

  async function execute(entries: Row[], batch: boolean, force = false) {
    if (!entries.length) return;
    report('正在处理下载…', '', [], true);
    let reply: ReplyData;
    try {
      reply = await send({ type: 'download', rowIds: entries.map(({ item }) => item.id),
        ...(force ? { forceBrowserDownload: true } : {}) });
    } catch (error) {
      reply = { ok: false, error: friendlyError(error, 'LinkSwift 无法启动下载。') };
    }
    if (!active) return;
    if (!reply.ok || !reply.download) {
      const actions = [copyAction(entries, batch, reply.links), openSettingsAction];
      if (!reply.ok && reply.needsConfirmation) {
        actions.unshift({ label: '仍尝试浏览器下载', run: () => run(() => execute(entries, batch, true)) });
      }
      report(reply.ok ? '未收到下载结果。' : reply.error, 'error',
        [...actions, ...(batch ? [] : cleanupAction(entries, false))]);
      return;
    }

    const outcome = reply.download;
    const { target, mode } = outcome.plan;
    if (batch) {
      plan = outcome.plan;
      updateBatchControls();
    }
    if (outcome.links && (target === 'copy' || (!batch && mode === 'auto' && target === 'engine' && outcome.failed.length))) {
      await copy(entries, batch, outcome.links, true);
      return;
    }

    const failed = new Map(outcome.failed.map(({ id, error }) => [id, error]));
    const failureRows = entries.filter(({ item }) => failed.has(item.id));
    const success = target === 'engine' ? '已加入下载队列' :
      target === 'browser' ? '已交给浏览器下载' : target === 'copy' ? '已复制下载链接' : '已推送至 ' + rpcNames[target];
    if (batch) {
      for (const row of entries) {
        row.failed = failed.has(row.item.id);
        row.done = !row.failed;
        row.result = failed.get(row.item.id) ?? success;
      }
      renderBatch();
    }
    const actions = batch ? [] : cleanupAction(entries, false);
    const detail = batch ? `${entries.length - failureRows.length} 个文件` : entries[0].item.name;
    if (failureRows.length) {
      actions.unshift(copyAction(failureRows, batch, outcome.links));
      if (!batch && target !== 'engine') actions.push({ label: '重试', run: () => run(() => execute(failureRows, batch, force)) });
      actions.push(openSettingsAction);
      const errors = [...new Set(failed.values())].join(' ');
      report(batch ? `${success} ${detail}，${failureRows.length} 个失败。 ${errors}` : errors, 'error', actions);
    } else report(`${success}：${detail}`, 'success', actions);
  }

  async function transfer(entries: Row[], batch: boolean) {
    report('正在转存并获取直链…', '', [], true);
    const errors = new Set<string>();
    for (const row of entries) {
      const reply = await send({ type: 'saveShareToDrive', rowId: row.item.id }).catch(() => null);
      if (!active) return;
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
    report('正在清理临时转存…', '', [], true);
    const failed: Row[] = [];
    const errors = new Set<string>();
    for (const row of entries) {
      const reply = await send({ type: 'cleanup_temp_save', rowId: row.item.id }).catch(() => null);
      if (!active) return;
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

  anchor[route.placement](host);
  return () => {
    active = false;
    clearTimeout(feedbackTimer);
    if (dialog.open) dialog.close();
    host.remove();
  };
}
