import type { CredentialMode, RpcExporter } from '../worker/settings';
import type { ReplyData } from './messages';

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
  title.textContent = label;
  const input = doc.createElement('input');
  input.className = 'technical-value';
  input.value = value;
  input.spellcheck = false;
  field.append(title, input);

  const button = doc.createElement('button');
  button.className = 'directory-picker';
  button.type = 'button';
  button.textContent = '选择目录';
  button.setAttribute('aria-label', `选择目录：${label}`);
  const recent = doc.createElement('select');
  recent.className = 'technical-value';
  recent.setAttribute('aria-label', `${label}的最近目录`);
  const feedback = doc.createElement('span');
  feedback.className = 'directory-feedback';
  feedback.setAttribute('role', 'status');
  wrapper.append(field, button, recent, feedback);

  function setRecent(dirs: string[]) {
    recent.replaceChildren();
    for (const [text, path] of [['最近使用的目录', ''], ...dirs.map((dir) => [dir, dir])]) {
      const option = doc.createElement('option');
      option.value = path;
      option.textContent = text;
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
      feedback.textContent = '';
      delete feedback.dataset.tone;
    }
  });
  recent.onchange = () => {
    if (recent.value) selectPath(recent.value);
    recent.selectedIndex = 0;
  };

  button.onclick = async () => {
    button.disabled = true;
    feedback.textContent = '等待选择目录…';
    delete feedback.dataset.tone;
    const fallback = '请安装并注册 linkswift-host 以打开系统目录选择器，或手动输入绝对路径。';
    try {
      const result = await pick(input.value);
      if (!result.ok) {
        feedback.textContent = result.error;
        feedback.dataset.tone = 'error';
      } else if (!result.directory) {
        feedback.textContent = fallback;
        feedback.dataset.tone = 'error';
      } else {
        feedback.textContent = '';
        delete feedback.dataset.tone;
        if (result.directory.path !== null) selectPath(result.directory.path);
        if (result.settings) setRecent(result.settings.recentDirs);
      }
    } catch {
      feedback.textContent = fallback;
      feedback.dataset.tone = 'error';
    } finally {
      button.disabled = false;
      if (doc.activeElement === doc.body) button.focus();
    }
  };
  return { wrapper, input, feedback, setRecent };
}
