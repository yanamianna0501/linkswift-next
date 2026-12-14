import { bodyPreview, json, readBody, readJson, send } from './http.mjs';

const aria2 = '/jsonrpc';
const abdm = '/start-headless-download';
const bitcomet = '/panel/task_add_httpftp_result';
const bitcometProbe = '/panel/task_add_httpftp';

export function isRpcPath(path) {
  return path === aria2 || path === '/ping' || path === abdm || path === bitcomet || path === bitcometProbe ||
    path === '/rpc/cli' || /^\/client\/[^/]+$/.test(path);
}

function validAriaParams(method, params) {
  const token = typeof params[0] === 'string';
  if (token && !/^token:[^\r\n\0]+$/u.test(params[0])) return false;
  const args = token ? params.slice(1) : params;
  if (method === 'aria2.getVersion') return args.length === 0;
  const [uris, options] = args;
  if (args.length !== 2 || !Array.isArray(uris) || !uris.length || !uris.every((uri) =>
    typeof uri === 'string' && URL.canParse(uri) && ['http:', 'https:'].includes(new URL(uri).protocol))) return false;
  const text = (value) => typeof value === 'string' && value.length > 0 && !/[\r\n\0]/u.test(value);
  return options && typeof options === 'object' && !Array.isArray(options) && text(options.out) &&
    Array.isArray(options.header) && options.header.every(text) &&
    Object.entries(options).every(([name, value]) => name === 'header' || text(value));
}

export async function handleRpc(request, response, url, records, faults = []) {
  const cli = url.pathname === '/rpc/cli';
  const probe = url.pathname === bitcometProbe;
  const methods = probe ? ['GET'] : cli ? ['GET', 'POST'] : ['POST'];
  if (!methods.includes(request.method)) {
    return send(response, 405, '', undefined, { allow: methods.join(', ') });
  }
  const raw = request.method === 'POST' ? await readBody(request) : '';
  const contentType = request.headers['content-type'] ?? '';
  const body = contentType.includes('application/json') ? readJson(raw) :
    contentType.includes('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : raw;
  const preview = bodyPreview(raw);
  records.push({
    method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
    headers: { ...request.headers }, body: preview.truncated ? null : body, ...preview,
  });
  switch (url.searchParams.get('case') ?? faults.shift()) {
    case 'timeout':
      // Leave the response open so the client's deadline, rather than a server error, fires.
      return;
    case 'malformed':
      return send(response, 200, '{"incomplete":');
    case 'http':
      return send(response, 500, 'Fixture service error');
    case 'reject':
      if (probe) return send(response, 401);
      if (url.pathname === aria2) return json(response, 200, { jsonrpc: '2.0', id: body?.id, error: { code: 1 } });
      if (url.pathname === bitcomet) return send(response, 200, 'Add task failed!');
      return send(response, 200, 'NO');
    default:
      break;
  }
  if (url.pathname === aria2) {
    if (body?.jsonrpc !== '2.0' || !['string', 'number'].includes(typeof body.id) ||
        typeof body.method !== 'string' || !Array.isArray(body.params)) return send(response, 400, 'Invalid RPC request');
    const results = {
      'aria2.getVersion': { version: '1.37.0', enabledFeatures: ['HTTPS'] },
      'aria2.addUri': 'f17e000000000001',
    };
    if (!Object.hasOwn(results, body.method)) {
      return json(response, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32601 } });
    }
    if (!validAriaParams(body.method, body.params)) {
      return json(response, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'Invalid params' } });
    }
    return json(response, 200, { jsonrpc: '2.0', id: body.id, result: results[body.method] });
  }
  if (url.pathname === '/ping') return send(response, 200, 'pong');
  if (url.pathname === abdm) return send(response, 200, 'OK');
  if (probe) return send(response, 200, 'BitComet Web UI');
  if (url.pathname === bitcomet) return send(response, 200, 'Add task successfully!');
  if (cli) return json(response, 200, { ok: true });
  const seq = url.searchParams.get('seq');
  if (!/^[1-9][0-9]*$/.test(seq ?? '') || !raw.startsWith(`MSG#${seq}#13#1#10241:`)) {
    return send(response, 400, 'Invalid local protocol request');
  }
  return send(response, 200, `MSG#${seq}:3;`);
}
