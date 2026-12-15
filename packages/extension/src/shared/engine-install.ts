import { ui } from './i18n';
import type { ReplyData } from './messages';

type Platform = 'mac' | 'windows' | 'linux';

function detectPlatform(doc: Document): Platform {
  const navigator = doc.defaultView?.navigator as
    (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  const platform = navigator?.userAgentData?.platform || navigator?.platform || navigator?.userAgent || '';
  if (/mac|darwin/i.test(platform)) return 'mac';
  if (/win/i.test(platform)) return 'windows';
  return 'linux';
}

function validExtensionId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-p]{32}$/.test(value) && value.length === 32;
}

export function installCommands(extensionId: unknown, platform: Platform = 'linux') {
  const id = validExtensionId(extensionId) ? extensionId : '<扩展ID>';
  const windows = [
    ['Windows 命令提示符', 'install-host.bat ' + id],
    ['Windows PowerShell', String.raw`powershell -NoProfile -ExecutionPolicy Bypass -File .\engine\scripts\install-host.ps1 -ExtensionId ${id}`],
  ] as const;
  const shell = ['macOS / Linux', './engine/scripts/install-host.sh ' + id] as const;
  return platform === 'windows' ? [...windows, shell] : [shell, ...windows];
}

export function engineInstallGuide(doc: Document, probe: () => Promise<ReplyData>) {
  const platform = detectPlatform(doc);
  const status = doc.createElement('span');
  status.className = 'engine-status connection-status';
  status.setAttribute('role', 'status');
  ui.label(status, '下载引擎待检测');

  const panel = doc.createElement('details');
  panel.className = 'engine-guide';
  const summary = doc.createElement('summary');
  ui.label(summary, '安装下载引擎');
  const instructions = doc.createElement('ol');
  const prepare = doc.createElement('li');
  const register = doc.createElement('li');
  if (platform === 'windows') {
    const releases = doc.createElement('a');
    releases.href = 'https://github.com/yanamianna0501/linkswift-next/releases';
    releases.target = '_blank';
    releases.rel = 'noopener noreferrer';
    ui.label(releases, 'Windows x64 预编译发布包');
    const before = doc.createTextNode('');
    const after = doc.createTextNode('');
    prepare.append(before, releases, after);
    ui.label(before, '解压 ');
    ui.label(after, '（dist-windows-bundle.zip）。包内含下载引擎，无需安装 Go。在浏览器的扩展管理页启用开发者模式，加载包内的 extension 文件夹。');
    ui.label(register, '在解压目录运行下方的 Windows 命令，或双击 install-host.bat 后粘贴扩展 ID。');
  } else {
    ui.label(prepare, '在仓库根目录运行 npm run build:engine，编译当前平台的下载引擎。');
    ui.label(register, '在仓库根目录运行下方的 install-host.sh 命令，使用当前扩展 ID 注册引擎。');
  }
  const verify = doc.createElement('li');
  ui.label(verify, '注册完成后，点击下方按钮重新检测连接。');
  instructions.append(prepare, register, verify);

  const extensionId = typeof chrome === 'undefined' ? undefined : chrome.runtime?.id;
  const hasId = validExtensionId(extensionId);
  const idInfo = doc.createElement('p');
  ui.bind(idInfo, () => { idInfo.textContent = hasId ? ui.t('扩展 ID') + '　' + extensionId : ui.t(
    '请在浏览器的扩展管理页查看扩展 ID，并替换命令里的 <扩展ID>。'); });
  const commands = doc.createElement('div');
  commands.className = 'engine-commands';
  const copyState = doc.createElement('span');
  copyState.className = 'engine-copy-state';
  copyState.setAttribute('role', 'status');

  for (const [label, command] of installCommands(extensionId, platform)) {
    const row = doc.createElement('div');
    const name = doc.createElement('strong');
    ui.label(name, label);
    const code = doc.createElement('code');
    ui.bind(code, () => { code.textContent = ui.en ? command.replace('<扩展ID>', '<extension-id>') : command; });
    const copy = doc.createElement('button');
    copy.type = 'button';
    copy.disabled = !hasId;
    ui.bind(copy, () => {
      copy.textContent = ui.t('复制');
      copy.setAttribute('aria-label', ui.en ? 'Copy ' + ui.t(label) + ' command' : '复制 ' + label + ' 命令');
    });
    copy.onclick = async () => {
      try {
        await doc.defaultView!.navigator.clipboard.writeText(command);
        copyState.dataset.tone = 'success';
        ui.label(copyState, '已复制命令。');
      } catch {
        const selection = doc.getSelection?.();
        if (selection && doc.createRange) {
          const range = doc.createRange();
          range.selectNodeContents(code);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        copyState.dataset.tone = 'error';
        ui.label(copyState, '无法访问剪贴板，已选中上方命令，请手动复制。');
      }
    };
    row.append(name, code, copy);
    commands.append(row);
  }

  const actions = doc.createElement('div');
  actions.className = 'engine-actions';
  const recheck = doc.createElement('button');
  recheck.type = 'button';
  ui.label(recheck, '重新检测连接');
  recheck.onclick = () => void check();
  actions.append(recheck, copyState);
  panel.append(summary, instructions, idInfo, commands, actions);

  const info = doc.createElement('div');
  info.className = 'settings-note engine-info';
  const warning = doc.createElement('div');
  warning.className = 'engine-warning';
  warning.setAttribute('role', 'alert');
  warning.hidden = info.hidden = true;
  ui.label(warning, '引擎版本与扩展不匹配，请升级到配套版本。');

  function showStatus(connected: boolean, detail?: string) {
    ui.bind(status, () => {
      status.textContent = connected ? ui.t('下载引擎已连接') : ui.t('下载引擎未连接') + (detail ? ' · ' + ui.t(detail) : '');
    });
    status.dataset.tone = connected ? 'success' : 'error';
  }

  async function check() {
    if (recheck.disabled) return;
    recheck.disabled = true;
    warning.hidden = info.hidden = true;
    ui.label(status, '正在检测下载引擎…');
    status.dataset.tone = 'loading';
    try {
      const result = await probe();
      const engine = result.ok ? result.engine : undefined;
      warning.hidden = !engine?.versionMismatch;
      const data = engine?.engineInfo;
      if (data) {
        info.hidden = false;
        ui.bind(info, () => {
          info.textContent = [data.engineVersion, data.platform + '/' + data.arch,
            ui.t('功能') + ' · ' + data.capabilities.join(', ')].join(' · ');
        });
      }
      showStatus(result.ok && result.engine?.connected === true, result.ok ? result.engine?.error : result.error);
    } catch (error) {
      showStatus(false);
      if (error instanceof Error && /context invalidated/i.test(error.message)) {
        ui.label(status, '扩展已更新或重载，请刷新当前页面后再试。');
      }
    } finally {
      recheck.disabled = false;
    }
  }

  return { status, info, warning, panel, check };
}
