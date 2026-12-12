import { detectRoute, loopback, profile, safeUrl } from '../shared/routes';
import type { Profile, Route } from '../shared/routes';

export function contentSender(sender: chrome.runtime.MessageSender, extensionId: string, mode: Profile = profile): Route | null {
  if (sender.id !== extensionId || sender.frameId !== 0 || sender.tab?.id === undefined ||
      (sender.documentLifecycle && sender.documentLifecycle !== 'active') || !sender.url) return null;
  // After pushState the content script can retain its original URL. Use the
  // top-level tab's committed route, but never switch origins with it.
  const route = detectRoute(sender.tab.url ?? sender.url, mode);
  if (!route || safeUrl(sender.url)?.origin !== route.page.origin ||
      (sender.origin && sender.origin !== route.page.origin)) return null;
  return route;
}

export function uiSender(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
  if (sender.id !== extensionId || (sender.frameId !== undefined && sender.frameId !== 0)) return false;
  const url = sender.url?.split(/[?#]/, 1)[0];
  return url === `chrome-extension://${extensionId}/popup.html` || url === `chrome-extension://${extensionId}/sidepanel.html`;
}

export function oauthSender(sender: chrome.runtime.MessageSender, extensionId: string, mode: Profile = profile): URL | null {
  if (sender.id !== extensionId || sender.frameId !== 0 || sender.tab?.id === undefined ||
      (sender.documentLifecycle && sender.documentLifecycle !== 'active') || !sender.url) return null;
  const url = mode === 'classroom' ? loopback(sender.url) : safeUrl(sender.url);
  if (!url || (sender.origin && sender.origin !== url.origin)) return null;
  return (mode === 'classroom' ? url.pathname === '/oauth/callback' :
    url.origin === 'https://openapi.baidu.com' && url.pathname === '/oauth/2.0/login_success') ? url : null;
}
