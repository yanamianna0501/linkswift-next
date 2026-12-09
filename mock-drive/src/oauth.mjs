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

function html(response, body, headers) {
  send(response, 200, '<!doctype html><html lang="en"><meta charset="utf-8">' + body + '</html>',
    htmlType, { ...htmlHeaders, ...headers });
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
    return html(response, `<title>Authorize LinkSwift</title><main><h1>Authorize LinkSwift</h1>
<p>Allow LinkSwift to request download links for your fixture files?</p>
<form action="/oauth/authorize" method="post">
<input type="hidden" name="nonce" value="${nonce}">
<input type="hidden" name="state" value="${escapeHtml(state)}">
<button name="decision" value="allow" type="submit">Allow</button>
<button name="decision" value="deny" type="submit">Deny</button>
</form></main>`);
  }
  if (url.pathname === '/oauth/authorize' && request.method === 'POST') {
    const form = new URLSearchParams(await readBody(request));
    const nonce = form.get('nonce');
    const entry = context.consents.get(nonce);
    const decision = form.get('decision');
    if (!entry || entry.expiresAt <= Date.now() || entry.state !== form.get('state') ||
        !['allow', 'deny'].includes(decision)) {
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
    return html(response, '<title>LinkSwift authorization</title><main><h1>Authorization completed</h1>You can close this page.</main>');
  }
  return send(response, 404);
}
