import { providers } from '@linkswift/protocol';
import { ui } from '../shared/i18n';
import { megabyte } from '../shared/format';
import { credentialLabels, directoryControl, downloadText, idmDirectoryNotice, providerNames, rpcNames } from '../shared/download-controls';
import type { engineInstallGuide } from '../shared/engine-install';
import type { ReplyData, SettingsDirectoryUpdate, UIMessage } from '../shared/messages';
import { profile } from '../shared/routes';
import { invalidDirectoryPatch, migrateSettings, rpcEndpoint, rpcExporters, validIdmClientId, validProxy, validSpeed } from '../worker/settings';
import type { CredentialMode, DirectoryTarget, DownloadMode, ExternalDownloader, ProviderRoute, SecretUpdate, Settings, SettingsPatch } from '../worker/settings';

const loopbackOrigin = 'http://127.0.0.1/*';
function rpcOrigin(endpoint: string) {
  const { origin, hostname, protocol } = new URL(endpoint);
  return protocol === 'http:' && hostname === '127.0.0.1' ? loopbackOrigin : origin + '/*';
}

const modeLabels: Record<DownloadMode, string> = { auto: '自动', engine: 'Go 下载引擎', browser: '浏览器' };
const externalLabels: Record<ExternalDownloader, string> = { none: '不使用外部下载器', ...rpcNames };
type EngineGuide = ReturnType<typeof engineInstallGuide>;
type Send = (message: UIMessage) => Promise<ReplyData>;
export type SettingsPanel = HTMLElement & { onlinkswiftSettings?: (settings: unknown) => void; onlinkswiftDirectory?: (update: SettingsDirectoryUpdate) => void };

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
  for (const [key, text] of Object.entries(options)) {
    const option = new Option(text, key);
    ui.label(option, text);
    node.add(option);
  }
  node.value = value;
  return labeled(label, node);
}

function labeled<T extends HTMLInputElement | HTMLSelectElement>(text: string, node: T) {
  const wrapper = document.createElement('label');
  const name = document.createElement('span');
  ui.label(name, text);
  wrapper.append(name, node);
  return { node, wrapper };
}

function group(title: string, iconPaths: string[]) {
  const section = document.createElement('section');
  section.className = 'settings-group';
  const heading = document.createElement('h2');
  heading.append(groupIcon(iconPaths), title);
  ui.label(heading.lastChild!, title);
  section.append(heading);
  return section;
}

function note(text: string, callout = false) {
  const node = document.createElement('p');
  node.className = callout ? 'settings-note settings-callout' : 'settings-note';
  ui.label(node, text);
  return node;
}

function optionalPermissions(settings: Settings) {
  const items: chrome.permissions.Permissions[] = [];
  if (settings.notifications.onComplete || settings.notifications.onError) {
    items.push({ permissions: ['notifications'] });
  }
  if (profile === 'live') {
    const defaults = migrateSettings(undefined);
    const origins = new Set<string>();
    const routes = Object.values(settings.providerRoutes);
    for (const target of rpcExporters) {
      const config = settings.rpc[target];
      if (target === settings.externalDownloader || routes.includes(target) ||
          new URL(config.endpoint).href !== new URL(defaults.rpc[target].endpoint).href || config.directory || config.username) {
        origins.add(rpcOrigin(config.endpoint));
      }
    }
    if (settings.debug.enabled) origins.add(loopbackOrigin);
    for (const origin of origins) items.push({ origins: [origin] });
  }
  return items;
}

function importPermissionNotice(getSettings: () => Settings) {
  const status = document.createElement('p');
  status.className = 'settings-note settings-callout';
  status.setAttribute('role', 'status');
  const request = document.createElement('button');
  request.type = 'button';
  ui.label(request, '授予缺少的权限');
  status.hidden = request.hidden = true;
  let revision = 0;

  async function refresh(requested = false) {
    const check = ++revision;
    request.disabled = true;
    const items = optionalPermissions(getSettings());
    const granted = await Promise.all(items.map(async item => {
      try { return await chrome.permissions.contains(item); }
      catch { return false; }
    }));
    if (revision !== check) return;
    const missing = items.filter((_, index) => !granted[index]);
    const newlyMissing = request.hidden && missing.length > 0;
    request.hidden = !missing.length;
    status.hidden = !requested && !missing.length;
    if (!missing.length) {
      ui.label(status, requested ? '所需权限已全部授予。' : '');
      status.dataset.tone = 'success';
      return;
    }

    const permissions = missing.flatMap(item => item.permissions ?? []);
    const origins = missing.flatMap(item => item.origins ?? []);
    status.dataset.tone = 'error';
    ui.bind(status, () => {
      const names = [...permissions.map(() => ui.t('桌面通知')), ...origins.map(origin => origin.slice(0, -2))];
      status.textContent = ui.t(requested ? '仍缺少以下权限，相关功能暂不可用。' : '导入的配置缺少以下权限，相关功能暂不可用。') +
        ' ' + names.join(' · ');
    });
    request.disabled = false;
    if (newlyMissing) request.scrollIntoView?.({ block: 'nearest' });
    request.onclick = async () => {
      if (check !== revision) return;
      request.disabled = true;
      try {
        // The request must start in the click handler, before the first await.
        await chrome.permissions.request({
          ...(permissions.length && { permissions }), ...(origins.length && { origins }),
        });
      } catch { /* Recheck actual grants even if the prompt was dismissed. */ }
      await refresh(check === revision);
    };
  }
  return { status, request, refresh };
}

export async function loadSettings(panel: SettingsPanel, send: Send, guide: EngineGuide, applyPreferences: (settings: Settings) => void) {
  panel.setAttribute('aria-busy', 'true');
  const state = document.createElement('p');
  state.className = 'panel-state';
  state.setAttribute('role', 'status');
  ui.label(state, '正在加载设置…');
  panel.replaceChildren(state);
  let error: string;
  try {
    const result = await send({ type: 'settings' });
    if (result.ok && result.settings) {
      const settings = migrateSettings(result.settings);
      renderSettings(panel, settings, send, state, guide, applyPreferences);
      applyPreferences(settings);
      return;
    }
    error = result.ok ? '未收到设置。' : result.error;
  } catch {
    error = 'LinkSwift 暂不可用。';
  } finally {
    panel.removeAttribute('aria-busy');
  }
  state.dataset.tone = 'error';
  ui.bind(state, () => { state.textContent = ui.t('无法加载设置。') + ui.t(error); });
  const retry = document.createElement('button');
  retry.type = 'button';
  ui.label(retry, '重试');
  retry.onclick = () => void loadSettings(panel, send, guide, applyPreferences);
  panel.append(retry);
}

function renderSettings(panel: SettingsPanel, settings: Settings, send: Send, state: HTMLElement, guide: EngineGuide, applyPreferences: (settings: Settings) => void) {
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
    return directoryControl(document, label, value, settings.recentDirs, async (initialDir) => {
      const reply = await send({ type: 'pick_directory', initialDir, persistTarget: target });
      if (!reply.ok) return reply;
      const next = reply.settings ? migrateSettings({
        ...reply.settings,
        recentDirs: Array.isArray(reply.settings.recentDirs) ? reply.settings.recentDirs : settings.recentDirs,
      }) : settings;
      if (reply.directory?.path) {
        applyPickedDirectory({ type: 'settings.directory', target, path: reply.directory.path, recentDirs: next.recentDirs });
      }
      return { ...reply, settings: next };
    });
  }
  const engine = group('Go 下载引擎', ['M13 2L4 14h7l-1 8 10-12h-7l0-8z']);
  const engineDir = directory('默认下载目录', settings.engine.downloadDir, 'engine');
  ui.bind(engineDir.input, () => { engineDir.input.placeholder = ui.t('留空使用宿主默认目录'); });
  engine.append(guide.status, guide.info, guide.warning, guide.panel, engineDir.wrapper);

  const network = group('引擎性能与网络', ['M3 18h18', 'M5 14v-3M12 14V4M19 14V8']);
  const speed = field('下载限速（MB/s，0 为不限速）', String(settings.engine.maxBytesPerSec / megabyte), 'number');
  speed.node.min = '0';
  speed.node.step = 'any';
  const preset = select('并发预设', { conservative: '保守', balanced: '均衡', aggressive: '激进' }, settings.engine.concurrencyPreset);
  const proxyMode = (url: string) => !url ? 'direct' : url === 'system' ? 'system' : 'custom';
  const customUrl = (url: string) => proxyMode(url) === 'custom' ? url : '';
  const proxy = select('代理模式', { direct: '直连', system: '系统代理', custom: '自定义' }, proxyMode(settings.engine.proxyUrl));
  const proxyUrl = field('代理地址', customUrl(settings.engine.proxyUrl));
  proxyUrl.node.placeholder = 'socks5://127.0.0.1:1080';
  proxyUrl.node.spellcheck = false;
  function showProxy() {
    proxyUrl.wrapper.hidden = proxyUrl.node.disabled = proxy.node.value !== 'custom';
  }
  proxy.node.onchange = showProxy;
  showProxy();
  network.append(speed.wrapper, preset.wrapper, proxy.wrapper, proxyUrl.wrapper);

  const files = group('文件与路由', ['M3 6h7l2 2h9v11H3z']);
  const conflict = select('同名文件处理', { rename: '重命名', skip: '跳过', overwrite: '覆盖' }, settings.conflictPolicy);
  const subdir = select('子目录归档模板', { none: '无', provider: '网盘', date: '日期', provider_date: '网盘 / 日期' }, settings.subdirTemplate);
  const failover = checkbox('外部下载器失败时自动切换到引擎', settings.autoFailoverToEngine);
  const routes = document.createElement('details');
  routes.className = 'engine-guide routes';
  const summary = document.createElement('summary');
  ui.label(summary, '按网盘指定下载方式');
  routes.append(summary);
  const overrides = providers.map(provider => {
    const route = select(providerNames[provider], { default: '跟随默认设置', engine: 'Go 下载引擎', browser: '浏览器', ...rpcNames },
      settings.providerRoutes[provider] ?? 'default');
    route.node.dataset.provider = provider;
    routes.append(route.wrapper);
    return { provider, node: route.node };
  });
  files.append(conflict.wrapper, subdir.wrapper, failover.wrapper, routes);

  const preferences = group('通知与语言', ['M4 17h16l-2-3V9a6 6 0 0 0-12 0v5z', 'M10 20h4']);
  const locale = select('语言', { 'zh-CN': '简体中文', en: 'English' }, settings.locale);
  const notifications = (['onComplete', 'onError'] as const).map(key => {
    const toggle = checkbox(key === 'onComplete' ? '下载完成时通知' : '下载失败时通知', settings.notifications[key]);
    const { node } = toggle;
    node.onchange = async () => {
      if (!node.checked) return;
      node.disabled = save.disabled = true;
      let granted = false;
      try {
        granted = await chrome.permissions.request({ permissions: ['notifications'] });
      } catch { /* Treat a dismissed or unavailable permission prompt as denial. */ }
      node.checked = granted;
      if (granted) report('');
      else report('未获通知权限，已关闭此项。', 'error');
      node.disabled = false;
      save.disabled = controls.disabled || notifications.some(toggle => toggle.node.disabled);
      syncDirty();
    };
    preferences.append(toggle.wrapper);
    return { key, node };
  });
  preferences.append(locale.wrapper);

  let discardedSecrets = 0;
  function bindSecret(key: SecretUpdate['key'], endpoint: HTMLInputElement, secret: HTMLInputElement) {
    let origin: string | undefined;
    function currentOrigin() {
      const url = rpcEndpoint(endpoint.value, key === 'debug' ? undefined : key);
      return url ? new URL(url).origin : undefined;
    }
    function clear() {
      secret.value = '';
      origin = undefined;
      clearInvalid(secret);
    }
    function check(changedElsewhere = false) {
      if (!secret.value || (!changedElsewhere && origin && origin === currentOrigin())) return true;
      clear();
      discardedSecrets++;
      const label = key === 'debug' ? '调试会话密钥' : rpcNames[key];
      ui.bind(feedback, () => {
        feedback.textContent = ui.t(label) + ' · ' + ui.t('连接地址已更改，已清除未保存的密钥。请核对地址后重新输入。');
      });
      feedback.dataset.tone = 'error';
      syncDirty();
      return false;
    }
    secret.oninput = secret.onchange = () => { origin = secret.value ? currentOrigin() : undefined; };
    endpoint.oninput = endpoint.onchange = () => { check(); };
    function update(): SecretUpdate | undefined {
      if (!secret.value || !origin) return;
      const previousOrigin = key === 'debug' ? settings.debug.origin : new URL(settings.rpc[key].endpoint).origin;
      return { key, value: secret.value, origin, ...(previousOrigin !== origin && { previousOrigin }) };
    }
    return { clear, check, update };
  }

  const rpc = group('外部下载器 RPC', ['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z']);
  const rpcTarget = select('RPC 下载器', rpcNames,
    settings.externalDownloader === 'none' ? 'aria2' : settings.externalDownloader);
  rpc.append(rpcTarget.wrapper);
  const drafts = rpcExporters.map((target) => {
    const current = settings.rpc[target];
    const remote = profile === 'live' && (target === 'aria2' || target === 'motrix');
    const endpoint = field('本地 RPC 接口地址', current.endpoint);
    endpoint.node.className = 'technical-value';
    endpoint.node.spellcheck = false;
    const dir = target === 'idm' ? null : directory('下载保存目录', current.directory, `rpc.${target}`);
    const username = field('比特彗星用户名', current.username);
    username.node.spellcheck = false;
    const secret = field(target === 'idm' ? 'IDM Client ID' : '导出器密钥', '', 'password');
    const binding = bindSecret(target, endpoint.node, secret.node);
    const region = document.createElement('div');
    region.className = 'settings-fields';
    region.append(endpoint.wrapper, dir?.wrapper ?? note(idmDirectoryNotice, true), secret.wrapper);
    if (remote) region.append(note('支持远程或局域网 HTTP / HTTPS 地址。'));
    if (target === 'bitcomet') region.append(username.wrapper);
    if (target === 'motrix') {
      region.append(note('Motrix 默认监听 16800 端口，RPC 密钥可在 Motrix 设置中查看；测试连接或推送前请先启动 Motrix。', true));
    }
    const testRow = document.createElement('div');
    testRow.className = 'rpc-test-row';
    const test = document.createElement('button');
    test.type = 'button';
    ui.label(test, '测试连接');
    const connection = document.createElement('p');
    connection.className = 'connection-status';
    connection.setAttribute('role', 'status');
    let revision = 0;
    function invalidateTest() {
      revision++;
      test.disabled = false;
      ui.label(connection, '');
      delete connection.dataset.tone;
    }
    for (const node of [endpoint.node, secret.node, username.node]) {
      node.addEventListener('input', invalidateTest);
      node.addEventListener('change', invalidateTest);
    }
    test.onclick = async () => {
      const url = rpcEndpoint(endpoint.node.value, target);
      if (!url) {
        ui.label(connection, remote ? '请输入有效的 RPC 接口地址。' : '请输入有效的本地 RPC 接口地址。');
        connection.dataset.tone = 'error';
        focusInvalid(endpoint.node, target);
        return;
      }
      if (!binding.check()) return invalidateTest();
      const tested = revision;
      test.disabled = true;
      ui.label(connection, '检测中…');
      connection.dataset.tone = 'loading';
      const credential = binding.update();
      const draft = { endpoint: endpoint.node.value, username: username.node.value,
        ...(credential && { secret: credential.value, origin: credential.origin }) };
      try {
        const allowed = profile !== 'live' || await chrome.permissions.request({ origins: [rpcOrigin(url)] });
        if (tested !== revision) return;
        if (!allowed) {
          ui.label(connection, rpcOrigin(url) === loopbackOrigin ? '请授予本地回环地址（127.0.0.1）访问权限。' :
            '请先在扩展设置中授予该 RPC 地址访问权限。');
          connection.dataset.tone = 'error';
          return;
        }
        if (credential && (credential.value !== secret.node.value || credential.origin !== binding.update()?.origin)) {
          ui.label(connection, '连接地址已更改，请核对地址后重新输入密钥。');
          connection.dataset.tone = 'error';
          return;
        }
        const result = await send({ type: 'rpc.test', target, draft });
        if (tested !== revision) return;
        ui.bind(connection, () => {
          connection.textContent = result.ok ? ui.t('已连接') + (result.connection ? ' · ' + ui.t(result.connection) : '') :
            ui.t('未连接') + ' · ' + ui.t(result.error);
        });
        connection.dataset.tone = result.ok ? 'success' : 'error';
      } catch {
        if (tested !== revision) return;
        ui.bind(connection, () => { connection.textContent = ui.t('未连接') + ' · ' + ui.t('LinkSwift 暂不可用。'); });
        connection.dataset.tone = 'error';
      } finally {
        if (tested === revision) test.disabled = false;
      }
    };
    testRow.append(test, connection);
    region.append(testRow);
    rpc.append(region);
    return { target, region, binding, invalidateTest, endpoint: endpoint.node, dir, username: username.node, secret: secret.node };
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
  const debugBinding = bindSecret('debug', debugOrigin.node, debugKey.node);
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
  ui.bind(baiduId.node, () => { baiduId.node.placeholder = ui.t('留空使用内置默认值'); });
  baiduId.node.spellcheck = false;
  if (profile === 'live') advanced.append(baiduId.wrapper);

  const footer = document.createElement('div');
  footer.className = 'settings-footer';
  const save = document.createElement('button');
  save.className = 'accent-button';
  save.type = 'submit';
  ui.label(save, '保存设置');
  const dirtyBadge = document.createElement('span');
  dirtyBadge.className = 'dirty-badge';
  ui.label(dirtyBadge, '未保存更改');
  dirtyBadge.hidden = true;
  const feedback = document.createElement('p');
  feedback.className = 'save-feedback';
  feedback.setAttribute('role', 'status');
  footer.append(save, dirtyBadge, feedback);
  const backup = group('诊断与配置备份', ['M12 3v12m-4-4 4 4 4-4', 'M4 15v5h16v-5']);
  const permissions = importPermissionNotice(() => settings);
  let imported = false;
  const includeSecrets = checkbox('包含密钥（明文）', false);
  const file = field('导入配置', '', 'file');
  file.node.accept = '.json,application/json';
  file.node.onchange = async () => {
    const source = file.node.files?.[0];
    if (!source) return;
    controls.disabled = save.disabled = true;
    try {
      const data: unknown = JSON.parse(await source.text());
      const result = await send({ type: 'settings.import', data });
      if (!result.ok || !result.settings) {
        report(result.ok ? '无法导入，请检查设置文件。' : result.error, 'error');
        return;
      }
      for (const draft of drafts) draft.binding.clear();
      debugBinding.clear();
      clearInvalid();
      includeSecrets.node.checked = false;
      imported = true;
      syncSettings(result.settings, true);
      if (settings.externalDownloader !== 'none') {
        rpcTarget.node.value = settings.externalDownloader;
        showRpcTarget();
      }
      report('配置已导入。', 'success');
    } catch {
      report('无法导入，请检查设置文件。', 'error');
    } finally {
      file.node.value = '';
      controls.disabled = save.disabled = false;
    }
  };
  function exportButton(type: 'diagnostics.export' | 'settings.export') {
    const button = document.createElement('button');
    const config = type === 'settings.export';
    button.type = 'button';
    ui.label(button, config ? '导出配置' : '导出脱敏诊断包');
    button.onclick = async () => {
      button.disabled = true;
      try {
        const reply = await send(config ? { type, includeSecrets: includeSecrets.node.checked } : { type });
        if (!reply.ok || !reply.json) {
          report(reply.ok ? '导出失败。' : reply.error, 'error');
          return;
        }
        downloadText(document, config ? 'linkswift-settings.json' : 'linkswift-diagnostics.json', reply.json, 'application/json');
        report('已开始下载。', 'success');
      } catch {
        report('导出失败。', 'error');
      } finally {
        button.disabled = false;
      }
    };
    return button;
  }
  backup.append(exportButton('diagnostics.export'), includeSecrets.wrapper, exportButton('settings.export'), file.wrapper,
    permissions.status, permissions.request);
  controls.append(routing, rpc, engine, network, files, preferences, cli, advanced, backup);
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

  function syncSettings(value: unknown, saved = false) {
    const next = migrateSettings(value);
    // Refresh clean fields while preserving this window's drafts.
    function update(node: HTMLInputElement | HTMLSelectElement, before: string, after: string) {
      if (saved || node.value === before) node.value = after;
    }
    update(speed.node, String(settings.engine.maxBytesPerSec / megabyte), String(next.engine.maxBytesPerSec / megabyte));
    update(preset.node, settings.engine.concurrencyPreset, next.engine.concurrencyPreset);
    if (saved || (proxy.node.value === proxyMode(settings.engine.proxyUrl) && proxyUrl.node.value === customUrl(settings.engine.proxyUrl))) {
      proxy.node.value = proxyMode(next.engine.proxyUrl);
      proxyUrl.node.value = customUrl(next.engine.proxyUrl);
      showProxy();
    }
    update(conflict.node, settings.conflictPolicy, next.conflictPolicy);
    update(subdir.node, settings.subdirTemplate, next.subdirTemplate);
    update(locale.node, settings.locale, next.locale);
    if (saved || failover.node.checked === settings.autoFailoverToEngine) failover.node.checked = next.autoFailoverToEngine;
    for (const { key, node } of notifications) {
      if (saved || node.checked === settings.notifications[key]) node.checked = next.notifications[key];
    }
    for (const { provider, node } of overrides) {
      update(node, settings.providerRoutes[provider] ?? 'default', next.providerRoutes[provider] ?? 'default');
    }
    update(mode.node, settings.downloadMode, next.downloadMode);
    update(external.node, settings.externalDownloader, next.externalDownloader);
    update(forward.node, settings.forwardCredentials, next.forwardCredentials);
    update(cliShell.node, settings.cli.shell, next.cli.shell);
    update(cliTool.node, settings.cli.tool, next.cli.tool);
    update(engineDir.input, settings.engine.downloadDir, next.engine.downloadDir);
    if (!saved && settings.debug.origin !== next.debug.origin) debugBinding.check(true);
    update(debugOrigin.node, settings.debug.origin, next.debug.origin);
    update(baiduId.node, settings.baiduClientId, next.baiduClientId);
    if (saved || persistSecrets.node.checked === settings.persistRpcSecrets) persistSecrets.node.checked = next.persistRpcSecrets;
    if (saved || debug.node.checked === settings.debug.enabled) debug.node.checked = next.debug.enabled;
    for (const { target, endpoint, username, dir, binding, invalidateTest } of drafts) {
      const before = settings.rpc[target];
      const after = next.rpc[target];
      if (before.endpoint !== after.endpoint || before.username !== after.username || (saved && binding.update())) invalidateTest();
      if (!saved && new URL(before.endpoint).origin !== new URL(after.endpoint).origin) binding.check(true);
      update(endpoint, before.endpoint, after.endpoint);
      update(username, before.username, after.username);
      if (dir) update(dir.input, before.directory, after.directory);
    }
    settings = next;
    applyPreferences(settings);
    if (imported) void permissions.refresh();
    updateRecent(settings.recentDirs);
    showDebugFields();
    syncDirty();
  }
  panel.onlinkswiftSettings = syncSettings;

  function syncDirty() {
    dirtyBadge.hidden = !Object.keys(changes()).length && !drafts.some(draft => draft.secret.value) &&
      !(debug.node.checked && debugKey.node.value);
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
    ui.label(feedback, text);
    feedback.dataset.tone = tone;
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    if (!save.disabled) void saveSettings();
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
    const bytes = Math.round(speed.node.valueAsNumber * megabyte);
    if (bytes !== settings.engine.maxBytesPerSec) (patch.engine ??= {}).maxBytesPerSec = bytes;
    if (preset.node.value !== settings.engine.concurrencyPreset) {
      (patch.engine ??= {}).concurrencyPreset = preset.node.value as Settings['engine']['concurrencyPreset'];
    }
    const url = proxy.node.value === 'direct' ? '' : proxy.node.value === 'system' ? 'system' : proxyUrl.node.value.trim();
    if (url !== settings.engine.proxyUrl || proxyMode(url) !== proxy.node.value) (patch.engine ??= {}).proxyUrl = url;
    if (conflict.node.value !== settings.conflictPolicy) patch.conflictPolicy = conflict.node.value as Settings['conflictPolicy'];
    if (subdir.node.value !== settings.subdirTemplate) patch.subdirTemplate = subdir.node.value as Settings['subdirTemplate'];
    if (failover.node.checked !== settings.autoFailoverToEngine) patch.autoFailoverToEngine = failover.node.checked;
    if (locale.node.value !== settings.locale) patch.locale = locale.node.value as Settings['locale'];
    for (const { key, node } of notifications) {
      if (node.checked !== settings.notifications[key]) (patch.notifications ??= {})[key] = node.checked;
    }
    for (const { provider, node } of overrides) {
      if (node.value !== (settings.providerRoutes[provider] ?? 'default')) {
        (patch.providerRoutes ??= {})[provider] = node.value as ProviderRoute;
      }
    }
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

  async function saveSettings() {
    clearInvalid();
    const target = external.node.value as ExternalDownloader;
    const idmDraft = drafts.find(({ target }) => target === 'idm')!;
    const idmSecret = idmDraft.secret.value;
    if (idmSecret && !validIdmClientId(idmSecret)) {
      report('请输入有效的 IDM Client ID（仅限字母、数字、下划线和连字符）。', 'error');
      focusInvalid(idmDraft.secret, 'idm');
      return;
    }
    const patch = changes();
    if (!validSpeed(patch.engine?.maxBytesPerSec ?? settings.engine.maxBytesPerSec) || speed.node.valueAsNumber < 0) {
      report('下载限速无效。', 'error');
      focusInvalid(speed.node);
      return;
    }
    const url = proxyUrl.node.value.trim();
    if (proxy.node.value === 'custom' && (!customUrl(url) || !validProxy(url))) {
      report('请输入有效的 HTTP、HTTPS 或 SOCKS5 代理地址。', 'error');
      focusInvalid(proxyUrl.node);
      return;
    }
    const rpcPatch = patch.rpc ?? {};
    for (const draft of drafts) {
      if (!rpcEndpoint(draft.endpoint.value, draft.target)) {
        report(profile === 'live' && ['aria2', 'motrix'].includes(draft.target) ?
          '请输入有效的 RPC 接口地址。' : '请输入有效的本地 RPC 接口地址。', 'error');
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

    const revision = discardedSecrets;
    const secrets: SecretUpdate[] = [];
    const bindings = drafts.map(draft => draft.binding);
    if (debug.node.checked) bindings.push(debugBinding);
    for (const binding of bindings) {
      if (!binding.check()) return;
      const update = binding.update();
      if (update) secrets.push(update);
    }
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    controls.disabled = true;
    save.disabled = true;
    report('正在保存…');
    try {
      if (profile === 'live') {
        const origins = new Set<string>();
        for (const draft of drafts) {
          if (target === draft.target || rpcPatch[draft.target] || draft.secret.value ||
              overrides.some(route => route.node.value === draft.target)) origins.add(rpcOrigin(draft.endpoint.value));
        }
        if (debug.node.checked) origins.add(loopbackOrigin);
        if (origins.size && !await chrome.permissions.request({ origins: [...origins] })) {
          report(origins.size === 1 && origins.has(loopbackOrigin) ? '该连接需要授予本地回环地址（127.0.0.1）访问权限。' :
            '请先在扩展设置中授予该 RPC 地址访问权限。', 'error');
          return;
        }
      }
      // A storage update can invalidate the draft while the prompt is open.
      if (revision !== discardedSecrets) return;
      const result = await send({
        type: 'settings.update', patch, ...(secrets.length ? { secrets } : {}),
      });
      if (!result.ok) {
        report(result.error, 'error');
        if (result.error.includes('IDM Client ID')) focusInvalid(idmDraft.secret, 'idm');
        return;
      }
      syncSettings(result.settings ?? {
        ...settings, ...patch,
        notifications: { ...settings.notifications, ...patch.notifications },
        providerRoutes: { ...settings.providerRoutes, ...patch.providerRoutes },
        engine: { ...settings.engine, ...patch.engine },
        cli: { ...settings.cli, ...patch.cli },
        debug: { ...settings.debug, ...patch.debug },
        rpc: Object.fromEntries(rpcExporters.map(key => [key, { ...settings.rpc[key], ...patch.rpc?.[key] }])) as Settings['rpc'],
      }, true);
      for (const draft of drafts) draft.binding.clear();
      if (debug.node.checked) debugBinding.clear();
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
