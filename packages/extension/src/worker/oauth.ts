import { buildBaiduOAuthUrl, readBaiduOAuthCallback } from '../adapters';
import type { Route } from '../shared/routes';
import { profile } from '../shared/routes';
import { oauthKey } from './provider';
import { object } from './settings';

const pending = (tab: number) => `linkswift.oauth.pending.${tab}`;

export async function beginOAuth(route: Route, clientId: string, source?: { tab: number; document?: string }) {
  if (route.provider !== 'baidu' && route.provider !== 'mockdrive') return false;
  const customId = clientId.trim();
  const state = crypto.randomUUID();
  const redirectUri = profile === 'classroom' ? route.page.origin + '/oauth/callback' : 'oob';
  const target = buildBaiduOAuthUrl(state, profile === 'classroom' ? 'linkswift-classroom' : (customId || undefined), redirectUri);
  const url = profile === 'classroom' ? new URL('/oauth/authorize' + target.search, route.page) : target;
  const tab = await chrome.tabs.create({ url: url.href });
  if (tab.id === undefined) return false;
  await chrome.storage.session.set({
    [pending(tab.id)]: { source, state, redirectUri, expires: Date.now() + 300_000, origin: route.page.origin, provider: route.provider },
  });
  return true;
}

export async function completeOAuth(tab: number, url: URL) {
  const key = pending(tab);
  const info = object((await chrome.storage.session.get(key))[key]);
  const source = object(info.source);
  let ok = false;
  try {
    if (typeof info.state !== 'string' || typeof info.redirectUri !== 'string' ||
      typeof info.origin !== 'string' || (info.provider !== 'baidu' && info.provider !== 'mockdrive') ||
      !Number.isFinite(info.expires) || Number(info.expires) < Date.now()) return false;
    await chrome.storage.session.remove(key);
    const token = readBaiduOAuthCallback(url, info.state, info.redirectUri);
    const seconds = Number(new URLSearchParams(url.hash.slice(1)).get('expires_in')) || 3600;
    await chrome.storage.session.set({
      [oauthKey(info.provider, info.origin)]: { token, expires: Date.now() + Math.max(1, Math.min(seconds, 86400)) * 1000 },
    });
    ok = true;
    return true;
  } catch {
    return false;
  } finally {
    if (typeof source.tab === 'number' && typeof source.document === 'string') {
      void chrome.tabs.sendMessage(source.tab, { type: 'oauth.result', ok }, { documentId: source.document })
        .catch(() => undefined);
    }
  }
}

export function forgetOAuth(tab: number) {
  return chrome.storage.session.remove(pending(tab));
}
