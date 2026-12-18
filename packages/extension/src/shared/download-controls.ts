import type { Provider } from '@linkswift/protocol';
import { ui } from './i18n';
import type { CredentialMode, RpcExporter } from '../worker/settings';
import type { ReplyData } from './messages';

export const providerNames: Record<Provider, string> = {
  baidu: '百度网盘', aliyun: '阿里云盘', mcloud: '中国移动云盘', tcloud: '天翼云盘', xunlei: '迅雷云盘',
  guangya: '光鸭云盘', quark: '夸克网盘', uc: 'UC 网盘', '123pan': '123 云盘', mockdrive: 'MockDrive',
};

export function downloadText(doc: Document, filename: string, text: string, type = 'text/plain') {
  const anchor = doc.createElement('a');
  anchor.download = filename;
  const url = URL.createObjectURL(new Blob([text], { type }));
  anchor.href = url;
  try {
    anchor.click();
  } finally {
    // Allow the browser to start fetching before releasing the blob.
    const revoke = URL.revokeObjectURL.bind(URL);
    setTimeout(() => revoke(url), 1000);
  }
}

export const rpcNames: Record<RpcExporter, string> = {
  aria2: 'Aria2', motrix: 'Motrix', abdm: 'ABDM', idm: 'IDM', bitcomet: 'BitComet',
};
export const credentialLabels: Record<CredentialMode, string> = {
  minimum: '仅发送网盘要求的请求头',
  always: '转发全部源请求头与作用域 Cookie',
  never: '关闭自动转发',
};
export const idmDirectoryNotice = 'IDM 本地 RPC 忽略目录覆盖，使用 IDM 的默认保存设置。';

export function directoryControl(
  doc: Document, label: string, value: string, recentDirs: string[],
  pick: (initialDir: string) => Promise<ReplyData>,
) {
  const wrapper = doc.createElement('div');
  wrapper.className = 'directory-control';
  const field = doc.createElement('label');
  const title = doc.createElement('span');
  ui.label(title, label);
  const input = doc.createElement('input');
  input.className = 'technical-value';
  input.value = value;
  input.spellcheck = false;
  field.append(title, input);

  const button = doc.createElement('button');
  button.className = 'directory-picker';
  button.type = 'button';
  ui.bind(button, () => {
    button.textContent = ui.t('选择目录');
    button.setAttribute('aria-label', ui.en ? 'Choose ' + ui.t(label) : `选择目录：${label}`);
  });
  const recent = doc.createElement('select');
  recent.className = 'technical-value';
  ui.bind(recent, () => recent.setAttribute('aria-label', ui.en ? 'Recent folders for ' + ui.t(label) : `${label}的最近目录`));
  const feedback = doc.createElement('span');
  feedback.className = 'directory-feedback';
  feedback.setAttribute('role', 'status');
  wrapper.append(field, button, recent, feedback);

  function setRecent(value: unknown) {
    const dirs = Array.isArray(value) ? value.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0) : [];
    recent.replaceChildren();
    for (const [text, path] of [['最近使用的目录', ''], ...dirs.map((dir) => [dir, dir])]) {
      const option = doc.createElement('option');
      option.value = path;
      if (path) option.textContent = text;
      else ui.label(option, text);
      recent.append(option);
    }
    recent.hidden = dirs.length === 0;
  }
  setRecent(recentDirs);

  function selectPath(path: string) {
    input.value = path;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.addEventListener('input', () => {
    if (feedback.textContent) {
      ui.label(feedback, '');
      delete feedback.dataset.tone;
    }
  });
  recent.onchange = () => {
    if (recent.value) selectPath(recent.value);
    recent.selectedIndex = 0;
  };

  button.onclick = async () => {
    button.disabled = true;
    ui.label(feedback, '等待选择目录…');
    delete feedback.dataset.tone;
    const fallback = '请安装并注册 linkswift-host 以打开系统目录选择器，或手动输入绝对路径。';
    try {
      const result = await pick(input.value);
      if (!result.ok) {
        ui.label(feedback, result.error);
        feedback.dataset.tone = 'error';
      } else if (!result.directory) {
        ui.label(feedback, fallback);
        feedback.dataset.tone = 'error';
      } else {
        ui.label(feedback, '');
        delete feedback.dataset.tone;
        if (result.directory.path !== null) selectPath(result.directory.path);
        if (result.settings) setRecent(result.settings.recentDirs);
      }
    } catch {
      ui.label(feedback, fallback);
      feedback.dataset.tone = 'error';
    } finally {
      button.disabled = false;
      if (doc.activeElement === doc.body) button.focus();
    }
  };
  return { wrapper, input, feedback, setRecent };
}
