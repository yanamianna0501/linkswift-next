import { buildBaiduOAuthUrl, readBaiduOAuthCallback } from '../adapters';
import { pageDigest } from '../shared/identity';
import type { Route } from '../shared/routes';
import { profile } from '../shared/routes';
import { cookieDiscovery } from './cookies';
import { Semaphore } from './semaphore';
import { object } from './settings';

// Serialize compare-and-remove with callback writes and nonce consumption.
const access = new Semaphore(1);
const pending = (tab: number) => `linkswift.oauth.pending.${tab}`;
// One slot per store. The session digest in the record is the final, mandatory
// part of the lookup, so switching accounts cannot leave reusable old slots.
const tokenKey = (provider: string, origin: string, storeId: string) =>
  `linkswift.oauth.token.${provider}.${origin}.${storeId}`;

async function sessionDigest(origin: string, storeId: string) {
  // Only login cookies identify the session. BAIDUID can survive account changes.
  const names = profile === 'classroom' ? ['mock_session'] : ['BDUSS', 'BDUSS_BFESS'];
  const values = await Promise.all(names.map(async name => {
    const cookie = await chrome.cookies.get({ url: origin + '/', storeId, name });
    return cookie?.value || null;
  }));
  return values.some(Boolean) ? pageDigest(JSON.stringify(values)) : null;
}

async function activeSession(provider: string, origin: string, storeId: string, consent: boolean) {
  const key = tokenKey(provider, origin, storeId);
  const saved = (await chrome.storage.session.get(key))[key];
  const digest = consent || saved ? await sessionDigest(origin, storeId) : null;
  const record = object(saved);
  if (digest && record.digest === digest && typeof record.token === 'string' && Number(record.expires) > Date.now()) {
    return { key, digest, token: record.token };
  }
  if (saved) await chrome.storage.session.remove(key);
  return { key, digest };
}

export async function cachedOAuth(route: Route, discovery: ReturnType<typeof cookieDiscovery>) {
  if (route.provider !== 'baidu' && route.provider !== 'mockdrive') return;
  try {
    const store = await discovery.store();
    if (!store) return;
    const session = await access.run(() => activeSession(route.provider, route.page.origin, store.id, false));
    return session.token;
  } catch {
    // An unavailable cookie store cannot authenticate a cached session.
    return;
  }
}

type Source = { tab: number; document?: string; windowId?: number };

export async function beginOAuth(route: Route, clientId: string, source: Source) {
  if (route.provider !== 'baidu' && route.provider !== 'mockdrive') return false;
  const store = await cookieDiscovery(chrome.cookies, source.tab).store();
  if (!store) return false;
  const { origin } = route.page;
  const { digest } = await access.run(() => activeSession(route.provider, origin, store.id, true));
  const customId = clientId.trim();
  const state = crypto.randomUUID();
  const redirectUri = profile === 'classroom' ? origin + '/oauth/callback' : 'oob';
  const target = buildBaiduOAuthUrl(state, profile === 'classroom' ? 'linkswift-classroom' : (customId || undefined), redirectUri);
  const url = profile === 'classroom' ? new URL('/oauth/authorize' + target.search, route.page) : target;
  const tab = await chrome.tabs.create({ url: url.href, windowId: source.windowId });
  if (tab.id === undefined) return false;
  await chrome.storage.session.set({
    [pending(tab.id)]: { source, state, redirectUri, expires: Date.now() + 300_000, origin, provider: route.provider,
      storeId: store.id, digest },
  });
  return true;
}

export function completeOAuth(tab: number, url: URL) {
  return access.run(() => consumeCallback(tab, url));
}

async function consumeCallback(tab: number, url: URL) {
  const key = pending(tab);
  const info = object((await chrome.storage.session.get(key))[key]);
  const source = object(info.source);
  let ok = false;
  try {
    await chrome.storage.session.remove(key);
    if (typeof info.state !== 'string' || typeof info.redirectUri !== 'string' ||
      typeof info.origin !== 'string' || (info.provider !== 'baidu' && info.provider !== 'mockdrive') ||
      typeof info.storeId !== 'string' || typeof source.tab !== 'number' ||
      !Number.isFinite(info.expires) || Number(info.expires) < Date.now()) return false;
    const token = readBaiduOAuthCallback(url, info.state, info.redirectUri);
    const store = await cookieDiscovery(chrome.cookies, tab).store();
    if (!store || store.id !== info.storeId || !store.tabIds.includes(source.tab)) return false;
    // Consent can establish a previously absent session. An existing login
    // must survive the round trip unchanged.
    const { key: slot, digest } = await activeSession(info.provider, info.origin, store.id, true);
    if (!digest || (info.digest !== null && info.digest !== digest)) return false;
    const seconds = Number(new URLSearchParams(url.hash.slice(1)).get('expires_in')) || 3600;
    await chrome.storage.session.set({
      [slot]: {
        digest, token, expires: Date.now() + Math.max(1, Math.min(seconds, 86400)) * 1000,
      },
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
