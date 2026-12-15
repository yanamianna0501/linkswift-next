import { randomUUID } from 'node:crypto';
import { escapeHtml, htmlHeaders, htmlType, json, readBody, readJson, send } from './http.mjs';

export const sessionCookie = 'mock_session=classroom; HttpOnly; SameSite=Strict; Path=/';
export const fixtureToken = 'mock_access_token';
const tokenResponse = { access_token: fixtureToken, token_type: 'Bearer', expires_in: 3600 };
const lifetime = 5 * 60_000;

function remember(entries, record) {
  const now = Date.now();
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
  const nonce = randomUUID();
  entries.set(nonce, { ...record, expiresAt: now + lifetime });
  return nonce;
}

function getRedirect(uri, origin) {
  let url;
  try {
    url = new URL(uri || '/oauth/callback', origin);
  } catch {
    return null;
  }
  const extensionCallback = url.protocol === 'https:' && !url.port &&
    /^[a-p]{32}\.chromiumapp\.org$/.test(url.hostname);
  if (url.username || url.password || url.hash || !(url.origin === origin || extensionCallback)) return null;
  return url;
}

function html(response, title, body, headers) {
  send(
    response,
    200,
    `<!doctype html><html lang="en" class="oauth-root"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/assets/drive.css"></head><body class="oauth-page">${body}</body></html>`,
    htmlType,
    { ...htmlHeaders, ...headers },
  );
}

export const brandSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M5 13.6C2.6 13.6 .8 11.8 .8 9.45C.8 7.21 2.56 5.38 4.8 5.3C5.72 3.13 7.75 1.75 10.24 1.75C13.04 1.75 15.32 3.58 15.96 6.05C17.86 6.43 19.2 7.92 19.2 9.82C19.2 11.94 17.48 13.6 15.36 13.6H13.08L14.66 11.4H15.36A1.65 1.65 0 0 0 15.36 8.15H14.15L14 7.15A3.8 3.8 0 0 0 6.6 6.74L6.38 7.5H5A1.95 1.95 0 1 0 5 11.4C8.7 11.4 9.35 7.53 12 6L10.67 10.32H13.42L7.4 18.6L8.91 12.65Q7.15 13.6 5 13.6Z"/></svg>';

function oauthBrand(tone = '') {
  const path = tone === 'success' ? 'M20 6 9 17l-5-5' : 'M18 6 6 18M6 6l12 12';
  const status = tone ? `<span class="oauth-result" data-tone="${tone}">
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>
</span>` : '';
  return `<div class="oauth-brand"><span class="brand-badge">${brandSvg}${status}</span><span>LinkSwift · Local OAuth</span></div>`;
}

export async function oauth(request, response, url, context) {
  if (url.pathname === '/oauth/authorize' && request.method === 'GET') {
    const state = url.searchParams.get('state');
    const callback = getRedirect(url.searchParams.get('redirect_uri'), context.origin);
    const type = url.searchParams.get('response_type') ?? 'code';
    if (!state || state.length > 256 || !callback || !['code', 'token'].includes(type)) {
      return json(response, 400, { error: 'invalid_request' });
    }
    const nonce = remember(context.consents, { state, callback: callback.href, type });
    return html(response, 'Authorize LinkSwift', `<main class="oauth-card">
${oauthBrand()}
<h1>Authorize LinkSwift</h1>
<p>Allow LinkSwift to request download links for your fixture files?</p>
<ul class="oauth-scope">
<li>Resolve direct download URLs for selected items</li>
<li>Store a session-scoped access token in this browser</li>
</ul>
<form class="oauth-actions" action="/oauth/authorize" method="post">
<input type="hidden" name="nonce" value="${nonce}">
<input type="hidden" name="state" value="${escapeHtml(state)}">
<button class="oauth-allow" name="decision" value="allow" type="submit">Allow</button>
<button name="decision" value="deny" type="submit">Deny</button>
</form></main>`);
  }
  if (url.pathname === '/oauth/authorize' && request.method === 'POST') {
    const form = new URLSearchParams(await readBody(request));
    const nonce = form.get('nonce');
    const entry = context.consents.get(nonce);
    const decision = form.get('decision');
    if (!entry || entry.expiresAt <= Date.now() || entry.state !== form.get('state') ||
        (decision !== 'allow' && decision !== 'deny')) {
      return json(response, 400, { error: 'invalid_state' });
    }
    context.consents.delete(nonce);
    const callback = new URL(entry.callback);
    const params = entry.type === 'token' ? new URLSearchParams() : callback.searchParams;
    params.set('state', entry.state);
    if (decision === 'deny') {
      params.set('error', 'access_denied');
    } else if (entry.type === 'token') {
      for (const [key, value] of Object.entries(tokenResponse)) params.set(key, String(value));
    } else {
      params.set('code', remember(context.authCodes, { state: entry.state, callback: entry.callback }));
    }
    if (entry.type === 'token') callback.hash = params.toString();
    return send(response, 303, '', undefined, {
      location: callback.href,
      ...(decision === 'allow' ? { 'set-cookie': sessionCookie } : {}),
    });
  }
  if (url.pathname === '/oauth/token' && request.method === 'POST') {
    const body = await readBody(request);
    const form = request.headers['content-type']?.includes('application/json')
      ? readJson(body)
      : Object.fromEntries(new URLSearchParams(body));
    const entry = context.authCodes.get(form?.code);
    const callback = form?.redirect_uri ? getRedirect(form.redirect_uri, context.origin) : null;
    if (!entry || entry.expiresAt <= Date.now() || entry.state !== form?.state ||
        (form?.redirect_uri && callback?.href !== entry.callback)) {
      return json(response, 400, { error: 'invalid_grant' });
    }
    context.authCodes.delete(form.code);
    return json(response, 200, tokenResponse, { 'set-cookie': sessionCookie });
  }
  if (url.pathname === '/oauth/callback' && request.method === 'GET') {
    // Implicit grants return the result in the fragment, which never reaches the server.
    return html(response, 'LinkSwift authorization', `
<template id="denied"><main class="oauth-card">
${oauthBrand('error')}
<h1>Authorization denied</h1>
<p>Access was not granted. You can close this page or return to the drive tab to try again.</p>
</main></template>
<template id="completed"><main class="oauth-card">
${oauthBrand('success')}
<h1>Authorization completed</h1>
<p>You can close this page and return to LinkSwift to resolve your files.</p>
</main></template>
<script type="module" src="/assets/oauth-callback.mjs"></script>`);
  }
  return send(response, 404);
}
