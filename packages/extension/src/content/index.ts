import type { ReplyData } from '../shared/messages';
import { profile } from '../shared/routes';
import { observeRoutes } from './lifecycle';
import { mountToolbar } from './toolbar';

if (window.top === window) {
  const isOAuth = profile === 'classroom'
    ? location.hostname === '127.0.0.1' && location.pathname === '/oauth/callback'
    : location.origin === 'https://openapi.baidu.com' && location.pathname === '/oauth/2.0/login_success';
  if (isOAuth) {
    const showError = (message: string) => {
      const notice = document.createElement('p');
      notice.setAttribute('role', 'alert');
      notice.textContent = 'LinkSwift · ' + message;
      const render = () => {
        const card = profile === 'classroom' && document.querySelector('main.oauth-card');
        if (card) {
          const heading = document.createElement('h1');
          heading.textContent = new URLSearchParams(location.hash.slice(1)).get('error') === 'access_denied'
            ? 'Authorization denied' : 'Authorization failed';
          card.replaceChildren(heading, notice);
        } else (document.body ?? document.documentElement).prepend(notice);
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render, { once: true });
      else render();
    };
    void (async () => {
      try {
        const reply: ReplyData | undefined = await chrome.runtime.sendMessage({ type: 'oauth.complete' });
        if (!reply?.ok) showError(reply?.error || '授权校验失败，请重新授权。');
      } catch {
        showError('无法联系扩展，请返回网盘页面重新授权。');
      }
    })();
  } else {
    let dispose: (() => void) | undefined;
    const start = () => {
      dispose ??= observeRoutes(window, (anchor, route) => mountToolbar(anchor, route, (message) =>
        chrome.runtime.sendMessage(message)));
    };
    window.addEventListener('pageshow', start);
    window.addEventListener('pagehide', () => {
      dispose?.();
      dispose = undefined;
    });
    start();
  }
}
