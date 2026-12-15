import { credentialLabels, directoryControl, idmDirectoryNotice, rpcNames } from '../shared/download-controls';
import type { engineInstallGuide } from '../shared/engine-install';
import type { ReplyData, SettingsDirectoryUpdate, UIMessage } from '../shared/messages';
import { profile } from '../shared/routes';
import { invalidDirectoryPatch, rpcEndpoint, rpcExporter, rpcExporters, validIdmClientId } from '../worker/settings';
import type { CredentialMode, DirectoryTarget, DownloadMode, ExternalDownloader, SecretUpdate, Settings, SettingsPatch } from '../worker/settings';

const modeLabels: Record<DownloadMode, string> = { auto: '自动', engine: 'Go 下载引擎', browser: '浏览器' };
const externalLabels: Record<ExternalDownloader, string> = { none: '不使用外部下载器', ...rpcNames };
type EngineGuide = ReturnType<typeof engineInstallGuide>;
type Send = (message: UIMessage) => Promise<ReplyData>;
export type SettingsPanel = HTMLElement & { onlinkswiftSettings?: (settings: Settings) => void; onlinkswiftDirectory?: (update: SettingsDirectoryUpdate) => void };

const svgNamespace = 'http://www.w3.org/2000/svg';
function groupIcon(paths: string[]) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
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

function field(label: string, value: string, type = 'text') {
  const node = document.createElement('input');
  node.type = type;
  node.value = value;
  if (type === 'password') node.autocomplete = 'new-password';
  return labeled(label, node);
}

function checkbox(label: string, checked: boolean) {
  const control = field(label, '', 'checkbox');
  control.node.checked = checked;
  control.wrapper.className = 'check';
  return control;
}

function select(label: string, options: Record<string, string>, value: string) {
  const node = document.createElement('select');
  for (const [key, text] of Object.entries(options)) node.add(new Option(text, key));
  node.value = value;
  return labeled(label, node);
}

function labeled<T extends HTMLInputElement | HTMLSelectElement>(text: string, node: T) {
  const wrapper = document.createElement('label');
  const name = document.createElement('span');
  name.textContent = text;
  wrapper.append(name, node);
  return { node, wrapper };
}

function group(title: string, iconPaths: string[]) {
  const section = document.createElement('section');
  section.className = 'settings-group';
  const heading = document.createElement('h2');
  heading.append(groupIcon(iconPaths), title);
  section.append(heading);
  return section;
}

function note(text: string, callout = false) {
  const node = document.createElement('p');
  node.className = callout ? 'settings-note settings-callout' : 'settings-note';
  node.textContent = text;
  return node;
}

export async function loadSettings(panel: SettingsPanel, send: Send, guide: EngineGuide) {
  panel.setAttribute('aria-busy', 'true');
  const state = document.createElement('p');
  state.className = 'panel-state';
  state.setAttribute('role', 'status');
  state.textContent = '正在加载设置…';
  panel.replaceChildren(state);
  let error: string;
  try {
    const result = await send({ type: 'settings' });
    if (result.ok && result.settings) {
      renderSettings(panel, result.settings, send, state, guide);
      return;
    }
    error = result.ok ? '未收到设置。' : result.error;
  } catch {
    error = 'LinkSwift 暂不可用。';
  } finally {
    panel.removeAttribute('aria-busy');
  }
  state.dataset.tone = 'error';
  state.textContent = '无法加载设置。' + error;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = '重试';
  retry.onclick = () => void loadSettings(panel, send, guide);
  panel.append(retry);
}

function renderSettings(panel: SettingsPanel, initial: Settings, send: Send, state: HTMLElement, guide: EngineGuide) {
  let settings = structuredClone(initial);
  const form = document.createElement('form');
  const scroll = document.createElement('div');
  scroll.className = 'settings-scroll';
  const controls = document.createElement('fieldset');
  const routing = group('下载方式', ['M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2', 'M7 11l5 5 5-5', 'M12 4v12']);
  const mode = select('下载模式', modeLabels, settings.downloadMode);
  const external = select('自动模式的外部下载器', externalLabels, settings.externalDownloader);
  routing.append(mode.wrapper, external.wrapper,
    note('自动模式优先使用已配置的外部下载器。未配置时使用已连接的 Go 引擎，或复制直链。含访问令牌的直链需先确认。', true));

  function directory(label: string, value: string, target: DirectoryTarget) {
    const control = directoryControl(document, label, value, settings.recentDirs, async (initialDir) => {
      const reply = await send({ type: 'pick_directory', initialDir, persistTarget: target });
      if (reply.ok && reply.directory?.path) {
        applyPickedDirectory({ type: 'settings.directory', target, path: reply.directory.path,
          recentDirs: reply.settings?.recentDirs ?? settings.recentDirs });
      }
      return reply;
    });
    return control;
  }
  const engine = group('Go 下载引擎', ['M13 2L4 14h7l-1 8 10-12h-7l0-8z']);
  const engineDir = directory('默认下载目录', settings.engine.downloadDir, 'engine');
  engineDir.input.placeholder = '留空使用宿主默认目录';
  engine.append(guide.status, guide.panel, engineDir.wrapper);

  const rpc = group('外部下载器 RPC', ['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z']);
  const rpcTarget = select('RPC 下载器', rpcNames,
    settings.externalDownloader === 'none' ? 'aria2' : settings.externalDownloader);
  rpc.append(rpcTarget.wrapper);
  const drafts = rpcExporters.map((target) => {
    const current = settings.rpc[target];
    const endpoint = field('本地 RPC 接口地址', current.endpoint);
    endpoint.node.className = 'technical-value';
    endpoint.node.spellcheck = false;
    const dir = target === 'idm' ? null : directory('下载保存目录', current.directory, `rpc.${target}`);
    const username = field('比特彗星用户名', current.username);
    username.node.spellcheck = false;
    const secret = field(target === 'idm' ? 'IDM Client ID' : '导出器密钥', '', 'password');
    const region = document.createElement('div');
    region.className = 'settings-fields';
    region.append(endpoint.wrapper, dir?.wrapper ?? note(idmDirectoryNotice, true), secret.wrapper);
    if (target === 'bitcomet') region.append(username.wrapper);
    if (target === 'motrix') {
      region.append(note('Motrix 默认监听 16800 端口，RPC 密钥可在 Motrix 设置中查看；测试连接或推送前请先启动 Motrix。', true));
    }
    const testRow = document.createElement('div');
    testRow.className = 'rpc-test-row';
    const test = document.createElement('button');
    test.type = 'button';
    test.textContent = '测试连接';
    const connection = document.createElement('p');
    connection.className = 'connection-status';
    connection.setAttribute('role', 'status');
    test.onclick = async () => {
      if (!rpcEndpoint(endpoint.node.value)) {
        connection.textContent = '请输入有效的本地 RPC 接口地址。';
        connection.dataset.tone = 'error';
        focusInvalid(endpoint.node, target);
        return;
      }
      test.disabled = true;
      connection.textContent = '检测中…';
      connection.dataset.tone = 'loading';
      try {
        if (profile === 'live' && !await chrome.permissions.request({ origins: ['http://127.0.0.1/*'] })) {
          connection.textContent = '请授予本地回环地址（127.0.0.1）访问权限。';
          connection.dataset.tone = 'error';
          return;
        }
        const result = await send({ type: 'rpc.test', target, draft: {
          endpoint: endpoint.node.value, username: username.node.value,
          ...(secret.node.value ? { secret: secret.node.value } : {}),
        } });
        connection.textContent = result.ok ? `已连接${result.connection ? ' · ' + result.connection : ''}` :
          '未连接 · ' + result.error;
        connection.dataset.tone = result.ok ? 'success' : 'error';
      } catch {
        connection.textContent = '未连接 · LinkSwift 暂不可用。';
        connection.dataset.tone = 'error';
      } finally {
        test.disabled = false;
      }
    };
    testRow.append(test, connection);
    region.append(testRow);
    rpc.append(region);
    return { target, region, endpoint: endpoint.node, dir, username: username.node, secret: secret.node };
  });
  const persistSecrets = checkbox('本地持久化保存 RPC 密钥', settings.persistRpcSecrets);
  rpc.append(persistSecrets.wrapper, note('开启时密钥保存在此浏览器的本地扩展存储中。关闭时只保存在当前浏览器会话，并清除本地副本。'));

  function updateRecent(dirs: string[]) {
    for (const control of [engineDir, ...drafts.map(({ dir }) => dir)]) control?.setRecent(dirs);
  }
  function applyPickedDirectory({ target, path, recentDirs }: SettingsDirectoryUpdate) {
    settings.recentDirs = recentDirs;
    updateRecent(recentDirs);
    if (target === 'engine') {
      settings.engine.downloadDir = engineDir.input.value = path;
      clearInvalid(engineDir.input);
      syncDirty();
      return;
    }
    const draft = drafts.find((item) => target === 'rpc.' + item.target);
    if (draft?.dir) {
      settings.rpc[draft.target].directory = draft.dir.input.value = path;
      clearInvalid(draft.dir.input);
      syncDirty();
    }
  }
  panel.onlinkswiftDirectory = (update) => {
    const { target, path, recentDirs } = update;
    const next = structuredClone(settings);
    next.recentDirs = recentDirs;
    if (target === 'engine') next.engine.downloadDir = path;
    else {
      const rpc = rpcExporters.find((key) => target === 'rpc.' + key);
      if (rpc) next.rpc[rpc].directory = path;
    }
    syncSettings(next);
  };
  function showRpcTarget() {
    for (const { target, region } of drafts) region.hidden = rpcTarget.node.value !== target;
  }
  rpcTarget.node.onchange = showRpcTarget;
  external.node.onchange = () => {
    if (external.node.value !== 'none') {
      rpcTarget.node.value = external.node.value;
      showRpcTarget();
    }
    syncDirty();
  };
  showRpcTarget();

  const cli = group('命令行导出', ['M4 17l6-6-6-6', 'M12 19h8']);
  const cliShell = select('终端类型', { bash: 'Bash', powershell: 'PowerShell' }, settings.cli.shell);
  const cliTool = select('生成命令', { curl: 'curl', aria2c: 'aria2c' }, settings.cli.tool);
  cli.append(cliShell.wrapper, cliTool.wrapper);

  const advanced = group('高级与调试', ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z']);
  const forward = select('导出请求头与凭据', credentialLabels, settings.forwardCredentials);
  const debug = checkbox('启用本地回环调试通道', settings.debug.enabled);
  const debugOrigin = field('调试服务地址', settings.debug.origin, 'url');
  debugOrigin.node.spellcheck = false;
  const debugKey = field('调试会话密钥', '', 'password');
  const debugFields = document.createElement('div');
  debugFields.className = 'settings-fields';
  debugFields.append(debugOrigin.wrapper, debugKey.wrapper);
  function showDebugFields() {
    debugFields.hidden = !debug.node.checked;
    debugOrigin.node.disabled = debugKey.node.disabled = !debug.node.checked;
  }
  debug.node.onchange = () => {
    showDebugFields();
    syncDirty();
  };
  showDebugFields();
  advanced.append(forward.wrapper, debug.wrapper, debugFields);
  const baiduId = field('自定义百度网盘 Client ID（可选）', settings.baiduClientId);
  baiduId.node.placeholder = '留空使用内置默认值';
  baiduId.node.spellcheck = false;
  if (profile === 'live') advanced.append(baiduId.wrapper);

  const footer = document.createElement('div');
  footer.className = 'settings-footer';
  const save = document.createElement('button');
  save.className = 'accent-button';
  save.type = 'submit';
  save.textContent = '保存设置';
  const dirtyBadge = document.createElement('span');
  dirtyBadge.className = 'dirty-badge';
  dirtyBadge.textContent = '未保存更改';
  dirtyBadge.hidden = true;
  const feedback = document.createElement('p');
  feedback.className = 'save-feedback';
  feedback.setAttribute('role', 'status');
  footer.append(save, dirtyBadge, feedback);
  controls.append(routing, rpc, engine, cli, advanced);
  scroll.append(controls);
  form.append(scroll, footer);
  state.replaceWith(form);

  function clearInvalid(inputNode?: HTMLInputElement) {
    if (inputNode) {
      inputNode.removeAttribute('aria-invalid');
      return;
    }
    for (const node of form.querySelectorAll('[aria-invalid="true"]')) node.removeAttribute('aria-invalid');
  }

  function focusInvalid(inputNode: HTMLInputElement, targetRpc?: string) {
    if (targetRpc && rpcTarget.node.value !== targetRpc) {
      rpcTarget.node.value = targetRpc;
      showRpcTarget();
    }
    inputNode.setAttribute('aria-invalid', 'true');
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    inputNode.focus({ preventScroll: true });
    inputNode.scrollIntoView?.({ block: 'center', behavior: reducedMotion ? 'instant' : 'smooth' });
  }

  function syncSettings(next: Settings, saved = false) {
    // Refresh clean fields while preserving this window's drafts.
    function update(node: HTMLInputElement | HTMLSelectElement, before: string, after: string) {
      if (saved || node.value === before) node.value = after;
    }
    update(mode.node, settings.downloadMode, next.downloadMode);
    update(external.node, settings.externalDownloader, next.externalDownloader);
    update(forward.node, settings.forwardCredentials, next.forwardCredentials);
    update(cliShell.node, settings.cli.shell, next.cli.shell);
    update(cliTool.node, settings.cli.tool, next.cli.tool);
    update(engineDir.input, settings.engine.downloadDir, next.engine.downloadDir);
    update(debugOrigin.node, settings.debug.origin, next.debug.origin);
    update(baiduId.node, settings.baiduClientId, next.baiduClientId);
    if (saved || persistSecrets.node.checked === settings.persistRpcSecrets) persistSecrets.node.checked = next.persistRpcSecrets;
    if (saved || debug.node.checked === settings.debug.enabled) debug.node.checked = next.debug.enabled;
    for (const { target, endpoint, username, dir } of drafts) {
      const before = settings.rpc[target];
      const after = next.rpc[target];
      update(endpoint, before.endpoint, after.endpoint);
      update(username, before.username, after.username);
      if (dir) update(dir.input, before.directory, after.directory);
    }
    settings = structuredClone(next);
    updateRecent(settings.recentDirs);
    showDebugFields();
    syncDirty();
  }
  panel.onlinkswiftSettings = syncSettings;

  function syncDirty() {
    dirtyBadge.hidden = !Object.keys(changes()).length && !secretUpdates().length;
  }

  form.addEventListener('input', (event) => {
    if (event.target instanceof HTMLInputElement) clearInvalid(event.target);
    syncDirty();
  });
  form.addEventListener('change', (event) => {
    if (event.target === rpcTarget.node) return;
    syncDirty();
  });

  function report(text: string, tone = '') {
    feedback.textContent = text;
    feedback.dataset.tone = tone;
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    if (!controls.disabled) void saveSettings();
  };

  function changes() {
    const patch: SettingsPatch = {};
    if (mode.node.value !== settings.downloadMode) patch.downloadMode = mode.node.value as DownloadMode;
    if (external.node.value !== settings.externalDownloader) patch.externalDownloader = external.node.value as ExternalDownloader;
    if (forward.node.value !== settings.forwardCredentials) patch.forwardCredentials = forward.node.value as CredentialMode;
    if (persistSecrets.node.checked !== settings.persistRpcSecrets) patch.persistRpcSecrets = persistSecrets.node.checked;
    if (cliShell.node.value !== settings.cli.shell) patch.cli = { shell: cliShell.node.value as Settings['cli']['shell'] };
    if (cliTool.node.value !== settings.cli.tool) (patch.cli ??= {}).tool = cliTool.node.value as Settings['cli']['tool'];
    if (debug.node.checked !== settings.debug.enabled) patch.debug = { enabled: debug.node.checked };
    if (debug.node.checked && debugOrigin.node.value !== settings.debug.origin) (patch.debug ??= {}).origin = debugOrigin.node.value;
    if (engineDir.input.value !== settings.engine.downloadDir) patch.engine = { downloadDir: engineDir.input.value };
    if (profile === 'live' && baiduId.node.value.trim() !== settings.baiduClientId) patch.baiduClientId = baiduId.node.value.trim();
    const rpcPatch: NonNullable<SettingsPatch['rpc']> = {};
    for (const draft of drafts) {
      const { target, endpoint, dir, username } = draft;
      const current = settings.rpc[target];
      const changed = {
        ...(dir && dir.input.value !== current.directory ? { directory: dir.input.value } : {}),
        ...(endpoint.value !== current.endpoint ? { endpoint: endpoint.value } : {}),
        ...(username.value !== current.username ? { username: username.value } : {}),
      };
      if (Object.keys(changed).length) rpcPatch[target] = changed;
    }
    if (Object.keys(rpcPatch).length) patch.rpc = rpcPatch;
    return patch;
  }

  function secretUpdates() {
    const secrets: SecretUpdate[] = drafts.filter(({ secret }) => secret.value)
      .map(({ target, secret }) => ({ key: target, value: secret.value }));
    if (debug.node.checked && debugKey.node.value) secrets.push({ key: 'debug', value: debugKey.node.value });
    return secrets;
  }

  async function saveSettings() {
    clearInvalid();
    const target = external.node.value as ExternalDownloader;
    const idmDraft = drafts.find(({ target }) => target === 'idm')!;
    const idmSecret = target === 'idm' && idmDraft.secret.value ? idmDraft.secret.value : undefined;
    if (idmSecret !== undefined && !validIdmClientId(idmSecret)) {
      report('请输入有效的 IDM Client ID（仅限字母、数字、下划线和连字符）。', 'error');
      focusInvalid(idmDraft.secret, 'idm');
      return;
    }
    const patch = changes();
    const rpcPatch = patch.rpc ?? {};
    for (const draft of drafts) {
      if (!rpcEndpoint(draft.endpoint.value)) {
        report('请输入有效的本地 RPC 接口地址。', 'error');
        focusInvalid(draft.endpoint, draft.target);
        return;
      }
    }
    if (invalidDirectoryPatch(patch)) {
      report('请输入有效的绝对下载目录。', 'error');
      if (patch.engine && invalidDirectoryPatch({ engine: patch.engine })) {
        focusInvalid(engineDir.input);
      } else {
        for (const draft of drafts) {
          const changed = rpcPatch[draft.target];
          if (changed?.directory !== undefined && draft.dir && invalidDirectoryPatch({ rpc: { [draft.target]: changed } })) {
            focusInvalid(draft.dir.input, draft.target);
            break;
          }
        }
      }
      return;
    }

    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    controls.disabled = true;
    save.disabled = true;
    report('正在保存…');
    const secrets = secretUpdates();
    try {
      if (profile === 'live' && (rpcExporter(target) || debug.node.checked || patch.rpc || drafts.some(({ secret }) => secret.value))) {
        const granted = await chrome.permissions.request({ origins: ['http://127.0.0.1/*'] });
        if (!granted) {
          report('该连接需要授予本地回环地址（127.0.0.1）访问权限。', 'error');
          return;
        }
      }
      const result = await send({
        type: 'settings.update', patch, ...(secrets.length ? { secrets } : {}),
      });
      if (!result.ok) {
        report(result.error, 'error');
        if (result.error.includes('IDM Client ID')) focusInvalid(idmDraft.secret, 'idm');
        return;
      }
      if (result.settings) {
        syncSettings(result.settings, true);
      } else {
        settings = {
          ...settings,
          downloadMode: patch.downloadMode ?? settings.downloadMode,
          externalDownloader: patch.externalDownloader ?? settings.externalDownloader,
          forwardCredentials: patch.forwardCredentials ?? settings.forwardCredentials,
          persistRpcSecrets: patch.persistRpcSecrets ?? settings.persistRpcSecrets,
          cli: { ...settings.cli, ...patch.cli },
          debug: patch.debug ? { ...settings.debug, ...patch.debug } : settings.debug,
          engine: patch.engine ? { ...settings.engine, ...patch.engine } : settings.engine,
          baiduClientId: patch.baiduClientId ?? settings.baiduClientId,
          rpc: Object.fromEntries(rpcExporters.map((key) => [
            key, { ...settings.rpc[key], ...patch.rpc?.[key] },
          ])) as Settings['rpc'],
        };
      }
      for (const draft of drafts) draft.secret.value = '';
      if (debug.node.checked) debugKey.node.value = '';
      syncDirty();
      report('设置已保存。', 'success');
    } catch {
      report('无法保存设置。', 'error');
    } finally {
      controls.disabled = false;
      save.disabled = false;
      if (active?.isConnected && document.activeElement === document.body) active.focus();
    }
  }
}
