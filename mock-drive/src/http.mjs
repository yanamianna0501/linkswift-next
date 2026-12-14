export function send(response, status, body = '', type = 'text/plain; charset=utf-8', headers = {}) {
  response.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(body);
}

export function json(response, status, value, headers) {
  send(response, status, JSON.stringify(value), 'application/json; charset=utf-8', headers);
}

export function redirect(response, destination, status = 302) {
  send(response, status, '', 'text/plain; charset=utf-8', { location: destination });
}

// Retain at most 4 KiB of raw text, never a substring backed by the full payload.
export function bodyPreview(raw) {
  if (Buffer.byteLength(raw) <= 4096) return { raw };
  const prefix = Buffer.allocUnsafe(4096);
  return { raw: prefix.toString('utf8', 0, prefix.write(raw)), truncated: true };
}

export async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 128 * 1024) throw new RangeError('Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function readJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export const htmlType = 'text/html; charset=utf-8';
export const htmlHeaders = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

export function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&#39;');
}
