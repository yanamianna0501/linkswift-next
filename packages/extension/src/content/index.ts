import { profile } from '../shared/routes';
import { observeRoutes } from './lifecycle';
import { mountToolbar } from './toolbar';

if (window.top === window) {
  const isOAuth = profile === 'classroom'
    ? location.hostname === '127.0.0.1' && location.pathname === '/oauth/callback'
    : location.origin === 'https://openapi.baidu.com' && location.pathname === '/oauth/2.0/login_success';
  if (isOAuth) {
    void chrome.runtime.sendMessage({ type: 'oauth.complete' }).catch(() => undefined);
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
