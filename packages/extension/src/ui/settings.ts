import { credentialLabels, directoryControl, idmDirectoryNotice, rpcNames } from '../shared/download-controls';
import type { engineInstallGuide } from '../shared/engine-install';
import type { ReplyData, SettingsDirectoryUpdate, UIMessage } from '../shared/messages';
import { profile } from '../shared/routes';
import { invalidDirectoryPatch, rpcExporter, rpcExporters, validIdmClientId } from '../worker/settings';
import type { CredentialMode, DirectoryTarget, DownloadMode, ExternalDownloader, Settings, SettingsPatch } from '../worker/settings';

const modeLabels: Record<DownloadMode, string> = { auto: '自动', engine: 'Go 下载引擎', browser: '浏览器' };
const externalLabels: Record<ExternalDownloader, string> = { none: '不使用外部下载器', ...rpcNames };
type EngineGuide = ReturnType<typeof engineInstallGuide>;
type Send = (message: UIMessage) => Promise<ReplyData>;
export type SettingsPanel = HTMLElement & { onlinkswiftDirectory?: (update: SettingsDirectoryUpdate) => void };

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

function group(title: string) {
  const section = document.createElement('section');
  section.className = 'settings-group';
  const heading = document.createElement('h2');
  heading.textContent = title;
  section.append(heading);
  return section;
}

function note(text: string) {
  const node = document.createElement('p');
  node.className = 'settings-note';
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
  let settings = initial;
  const form = document.createElement('form');
  const controls = document.createElement('fieldset');
  const routing = group('下载方式');
  const mode = select('下载模式', modeLabels, settings.downloadMode);
  const external = select('自动模式的外部下载器', externalLabels, settings.externalDownloader);
  routing.append(mode.wrapper, external.wrapper,
    note('自动模式优先使用已配置的外部下载器。未配置外部下载器时，使用已连接的 Go 引擎，或复制直链。'));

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
  const engine = group('Go 下载引擎');
  const engineDir = directory('默认下载目录', settings.engine.downloadDir, 'engine');
  engineDir.input.placeholder = '留空使用宿主默认目录';
  engine.append(guide.status, guide.panel, engineDir.wrapper);

  const rpc = group('外部下载器 RPC');
  const rpcTarget = select('RPC 下载器', rpcNames,
    settings.externalDownloader === 'none' ? 'aria2' : settings.externalDownloader);
  rpc.append(rpcTarget.wrapper);
  const drafts = rpcExporters.map((target) => {
    const current = settings.rpc[target];
    const endpoint = field('本地 RPC 接口地址', current.endpoint);
    const dir = target === 'idm' ? null : directory('下载保存目录', current.directory, `rpc.${target}`);
    const username = field('比特彗星用户名', current.username);
    const secret = field(target === 'idm' ? 'IDM Client ID' : '导出器密钥', '', 'password');
    const region = document.createElement('div');
    region.className = 'settings-fields';
    region.append(endpoint.wrapper, dir?.wrapper ?? note(idmDirectoryNotice), secret.wrapper);
    if (target === 'bitcomet') region.append(username.wrapper);
    if (target === 'motrix') {
      region.append(note('Motrix 默认监听 16800 端口，RPC 密钥可在 Motrix 设置中查看；测试连接或推送前请先启动 Motrix。'));
    }
    const test = document.createElement('button');
    test.type = 'button';
    test.textContent = '测试连接';
    const connection = note('');
    connection.setAttribute('role', 'status');
    test.onclick = async () => {
      test.disabled = true;
      connection.textContent = '检测中…';
      try {
        if (profile === 'live' && !await chrome.permissions.request({ origins: ['http://127.0.0.1/*'] })) {
          connection.textContent = '请授予本地回环地址（127.0.0.1）访问权限。';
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
    region.append(test, connection);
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
      return;
    }
    const draft = drafts.find((item) => target === 'rpc.' + item.target);
    if (draft?.dir) settings.rpc[draft.target].directory = draft.dir.input.value = path;
  }
  panel.onlinkswiftDirectory = applyPickedDirectory;
  function showRpcTarget() {
    for (const { target, region } of drafts) region.hidden = rpcTarget.node.value !== target;
  }
  rpcTarget.node.onchange = showRpcTarget;
  external.node.onchange = () => {
    if (external.node.value === 'none') return;
    rpcTarget.node.value = external.node.value;
    showRpcTarget();
  };
  showRpcTarget();

  const cli = group('命令行导出');
  const cliShell = select('终端类型', { bash: 'Bash', powershell: 'PowerShell' }, settings.cli.shell);
  const cliTool = select('生成命令', { curl: 'curl', aria2c: 'aria2c' }, settings.cli.tool);
  cli.append(cliShell.wrapper, cliTool.wrapper);

  const advanced = group('高级与调试');
  const forward = select('导出请求头与凭据', credentialLabels, settings.forwardCredentials);
  const debug = checkbox('启用本地回环调试通道', settings.debug.enabled);
  const debugOrigin = field('调试服务地址', settings.debug.origin, 'url');
  const debugKey = field('调试会话密钥', '', 'password');
  const debugFields = document.createElement('div');
  debugFields.className = 'settings-fields';
  debugFields.append(debugOrigin.wrapper, debugKey.wrapper);
  function showDebugFields() {
    debugFields.hidden = !debug.node.checked;
    debugOrigin.node.disabled = debugKey.node.disabled = !debug.node.checked;
  }
  debug.node.onchange = showDebugFields;
  showDebugFields();
  advanced.append(forward.wrapper, debug.wrapper, debugFields);
  const baiduId = field('自定义百度网盘 Client ID（可选）', settings.baiduClientId);
  baiduId.node.placeholder = '留空使用内置默认值';
  if (profile === 'live') advanced.append(baiduId.wrapper);

  const footer = document.createElement('div');
  footer.className = 'settings-footer';
  const save = document.createElement('button');
  save.className = 'accent-button';
  save.type = 'submit';
  save.textContent = '保存设置';
  const feedback = document.createElement('p');
  feedback.className = 'save-feedback';
  feedback.setAttribute('role', 'status');
  footer.append(save, feedback);
  controls.append(routing, rpc, engine, cli, advanced, footer);
  form.append(controls);
  state.replaceWith(form);

  function report(text: string, tone = '') {
    feedback.textContent = text;
    feedback.dataset.tone = tone;
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    if (!controls.disabled) void saveSettings();
  };

  async function saveSettings() {
    const target = external.node.value as ExternalDownloader;
    const idmDraft = drafts.find(({ target }) => target === 'idm')!;
    const idmSecret = target === 'idm' && idmDraft.secret.value ? idmDraft.secret.value : undefined;
    if (idmSecret !== undefined && !validIdmClientId(idmSecret)) {
      report('请输入有效的 IDM Client ID（仅限字母、数字、下划线和连字符）。', 'error');
      return;
    }
    const patch: SettingsPatch = {
      downloadMode: mode.node.value as DownloadMode,
      externalDownloader: target,
      forwardCredentials: forward.node.value as CredentialMode,
      persistRpcSecrets: persistSecrets.node.checked,
      cli: {
        shell: cliShell.node.value === 'powershell' ? 'powershell' : 'bash',
        tool: cliTool.node.value === 'aria2c' ? 'aria2c' : 'curl',
      },
      debug: debug.node.checked ? { enabled: true, origin: debugOrigin.node.value } : { enabled: false },
    };
    if (engineDir.input.value !== settings.engine.downloadDir) patch.engine = { downloadDir: engineDir.input.value };
    if (profile === 'live') patch.baiduClientId = baiduId.node.value.trim();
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
    if (invalidDirectoryPatch(patch)) {
      report('请输入有效的绝对下载目录。', 'error');
      return;
    }

    controls.disabled = true;
    report('正在保存…');
    const debugKeyValue = debug.node.checked ? debugKey.node.value : '';
    let saveError = '无法保存设置。';
    try {
      if (profile === 'live' && (rpcExporter(target) || debug.node.checked || patch.rpc || drafts.some(({ secret }) => secret.value))) {
        const granted = await chrome.permissions.request({ origins: ['http://127.0.0.1/*'] });
        if (!granted) {
          report('该连接需要授予本地回环地址（127.0.0.1）访问权限。', 'error');
          return;
        }
      }
      const result = await send({
        type: 'settings.update', patch, ...(idmSecret ? { secret: { key: 'idm', value: idmSecret } } : {}),
      });
      if (!result.ok) {
        report(result.error, 'error');
        return;
      }
      if (result.settings) settings = result.settings;
      if (idmSecret) idmDraft.secret.value = '';
      for (const draft of drafts) {
        if (!draft.secret.value) continue;
        saveError = rpcNames[draft.target] + ' 密钥保存失败。';
        const saved = await send({
          type: 'settings.update', patch: {}, secret: { key: draft.target, value: draft.secret.value },
        });
        if (!saved.ok) {
          report(saveError + saved.error, 'error');
          return;
        }
        draft.secret.value = '';
      }
      if (debugKeyValue) {
        saveError = '调试会话密钥保存失败。';
        const saved = await send({ type: 'settings.update', patch: {}, secret: { key: 'debug', value: debugKeyValue } });
        if (!saved.ok) {
          report(saveError + saved.error, 'error');
          return;
        }
        debugKey.node.value = '';
      }
      if (result.settings) {
        for (const { target, endpoint, dir, username } of drafts) {
          endpoint.value = settings.rpc[target].endpoint;
          if (dir) dir.input.value = settings.rpc[target].directory;
          username.value = settings.rpc[target].username;
        }
        engineDir.input.value = settings.engine.downloadDir;
        updateRecent(settings.recentDirs);
        debugOrigin.node.value = settings.debug.origin;
        baiduId.node.value = settings.baiduClientId;
      }
      report('设置已保存。', 'success');
    } catch {
      report(saveError, 'error');
    } finally {
      controls.disabled = false;
    }
  }
}
