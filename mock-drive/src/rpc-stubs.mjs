import { json, readBody, readJson, send } from './http.mjs';

const aria2 = '/jsonrpc';
const abdm = '/start-headless-download';
const bitcomet = '/panel/task_add_httpftp_result';

export function isRpcPath(path) {
  return path === aria2 || path === '/ping' || path === abdm || path === bitcomet ||
    path === '/rpc/cli' || /^\/client\/[^/]+$/.test(path);
}

export async function handleRpc(request, response, url, records) {
  const cli = url.pathname === '/rpc/cli';
  if (request.method !== 'POST' && !(cli && request.method === 'GET')) {
    return send(response, 405, '', undefined, { allow: cli ? 'GET, POST' : 'POST' });
  }
  const raw = request.method === 'POST' ? await readBody(request) : '';
  const contentType = request.headers['content-type'] ?? '';
  const body = contentType.includes('application/json') ? readJson(raw) :
    contentType.includes('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : raw;
  records.push({
    method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
    headers: { ...request.headers }, body, raw,
  });
  switch (url.searchParams.get('case')) {
    case 'timeout':
      // Leave the response open so the client's deadline, rather than a server error, fires.
      return;
    case 'malformed':
      return send(response, 200, '{"incomplete":');
    case 'http':
      return send(response, 500, 'Fixture service error');
    case 'reject':
      if (url.pathname === aria2) return json(response, 200, { jsonrpc: '2.0', id: body?.id, error: { code: 1 } });
      if (url.pathname === bitcomet) return send(response, 200, 'Add task failed!');
      return send(response, 200, 'NO');
    default:
      break;
  }
  if (url.pathname === aria2) {
    if (body?.jsonrpc !== '2.0' || !Array.isArray(body.params)) return send(response, 400, 'Invalid RPC request');
    const results = {
      'aria2.getVersion': { version: '1.37.0', enabledFeatures: ['HTTPS'] },
      'aria2.addUri': 'f17e000000000001',
    };
    if (!Object.hasOwn(results, body.method)) {
      return json(response, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32601 } });
    }
    return json(response, 200, { jsonrpc: '2.0', id: body.id, result: results[body.method] });
  }
  if (url.pathname === '/ping') return send(response, 200, 'pong');
  if (url.pathname === abdm) return send(response, 200, 'OK');
  if (url.pathname === bitcomet) return send(response, 200, 'Add task successfully!');
  if (cli) return json(response, 200, { ok: true });
  const seq = url.searchParams.get('seq');
  if (!/^[1-9][0-9]*$/.test(seq ?? '') || !raw.startsWith(`MSG#${seq}#13#1#10241:`)) {
    return send(response, 400, 'Invalid local protocol request');
  }
  return send(response, 200, `MSG#${seq}:3;`);
}
