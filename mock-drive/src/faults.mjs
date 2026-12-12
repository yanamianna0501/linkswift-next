import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileBytes, getFixture } from './files.mjs';
import { redirect, send } from './http.mjs';

export const faultModes = Object.freeze([
  'range', 'ignore-range', 'no-head', 'bad-range', 'short-body', 'transient-503',
  'rate-limited', 'expired', 'etag-change', 'hash-mismatch', 'slow', 'redirect-same',
  'redirect-cross',
]);
const validModes = new Set(faultModes);
export const aliyunShareBlocked = 'share-blocked';

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match || size === 0) return null;
  if (match[1] === '') {
    const count = Number(match[2]);
    if (!Number.isSafeInteger(count) || count < 1) return null;
    return [Math.max(0, size - count), size - 1];
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(size - 1, Number(match[2]));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
  return [start, end];
}

function allowed(request, url, origin) {
  const required = url.searchParams.get('requires');
  const headers = request.headers;
  const cookies = (headers.cookie ?? '').split(';').map((value) => value.trim());
  if (required === 'mockdrive') {
    if (headers['user-agent'] !== 'LinkSwift-MockDrive/1.0' || headers.referer !== `${origin}/`) return false;
  }
  if (required === 'quark' && !headers['user-agent']?.includes('QuarkPC/6.9.7.761')) return false;
  if (required === 'uc' && !headers['user-agent']?.includes('uc-cloud-drive/1.8.8')) return false;
  if (required === 'baidu' && headers['user-agent'] !== 'pan.baidu.com') return false;
  if (required === 'aliyun' && headers.referer !== `${origin}/`) return false;
  const auth = url.searchParams.get('auth');
  if ((auth === 'bearer' || auth === 'all') && headers.authorization !== 'Bearer mock_access_token') return false;
  if ((auth === 'cookie' || auth === 'all' || required === 'quark' || required === 'uc') &&
      !cookies.includes('mock_session=classroom')) return false;
  return true;
}

async function* streamBytes(start, end, mode, signal, context) {
  // Gate whole range responses, never the one-byte capability probe. The host
  // commits progress only after receiving an entire range.
  if (mode === 'slow' && end - start > 1) {
    while (context.slow.permits === 0) await once(context.slow, 'release', { signal });
    context.slow.permits--;
  }
  for (const block of fileBytes(start, end, mode === 'hash-mismatch')) {
    if (mode === 'slow' && context.slowDelayMs) await delay(context.slowDelayMs, undefined, { signal });
    yield block;
  }
}

export async function handleFile(request, response, url, context, cross) {
  const id = url.pathname.split('/').at(-1);
  const file = getFixture(id);
  const mode = url.searchParams.get('case') ?? 'range';
  const savedId = url.searchParams.get('saved');
  if (!file || !validModes.has(mode) || (savedId && context.aliyunFiles.get(savedId)?.fixtureId !== id)) {
    return send(response, 404, 'Unknown fixture');
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return send(response, 405, '', undefined, { allow: 'GET, HEAD' });
  }
  const rangeHeader = request.headers.range;
  if (cross) {
    context.records.cross.push({
      id, method: request.method, range: rangeHeader, cookie: request.headers.cookie,
      authorization: request.headers.authorization, referer: request.headers.referer,
      headers: { ...request.headers },
    });
  }
  if (mode === 'no-head' && request.method === 'HEAD') {
    return send(response, 405, '', undefined, { allow: 'GET' });
  }
  if (!cross && !allowed(request, url, context.origin)) return send(response, 403, 'Fixture credentials required');
  if (!cross && (mode === 'redirect-same' || mode === 'redirect-cross') && !url.searchParams.has('target')) {
    const target = new URL(url.pathname + url.search, mode === 'redirect-cross' ? context.crossOrigin : context.origin);
    target.searchParams.set('target', '1');
    return redirect(response, target);
  }
  if (mode === 'expired' && !['fresh', 'renewed'].includes(url.searchParams.get('ticket'))) {
    return send(response, 403, 'Fixture source expired');
  }

  const size = Number(file.size);
  const probe = rangeHeader === 'bytes=0-0';
  const key = `${id}:${mode}`;
  const seen = context.fileAttempts.get(key) ?? 0;
  if (request.method === 'GET' && !probe) {
    context.fileAttempts.set(key, seen + 1);
    if (mode === 'transient-503' && seen === 0) return send(response, 503, 'Simulated outage');
    if (mode === 'rate-limited' && seen === 0) {
      return send(response, 429, 'Simulated rate limit', undefined, { 'retry-after': '1' });
    }
  }
  const canonicalEtag = `"${file.sha256}"`;
  const changed = mode === 'etag-change' && request.method === 'GET' && !probe;
  const etag = changed ? `"${file.sha256}-changed"` : canonicalEtag;
  const acceptsRange = mode !== 'ignore-range';
  const useRange = acceptsRange && rangeHeader && (!request.headers['if-range'] || request.headers['if-range'] === etag);
  const bounds = useRange ? parseRange(rangeHeader, size) : null;
  if (request.headers['if-match'] && !['*', etag].includes(request.headers['if-match'])) {
    return send(response, 412, '', undefined, { etag });
  }
  if (useRange && !bounds) {
    return send(response, 416, '', undefined, { 'content-range': `bytes */${size}`, etag });
  }
  const [start, last] = bounds ?? [0, size - 1];
  const headers = {
    'content-type': 'application/octet-stream',
    'content-length': last + 1 - start,
    'cache-control': 'no-store',
    'accept-ranges': acceptsRange ? 'bytes' : 'none',
    etag,
  };
  if (bounds) {
    const reportedSize = mode === 'bad-range' ? size + 1 : size;
    const reportedStart = mode === 'bad-range' && !probe ? start + 1 : start;
    headers['content-range'] = `bytes ${reportedStart}-${last}/${reportedSize}`;
  }
  if (mode === 'short-body' && !probe) headers.connection = 'close';
  response.writeHead(bounds ? 206 : 200, headers);
  if (request.method === 'HEAD' || size === 0) return response.end();

  const short = mode === 'short-body' && !probe;
  const end = short ? Math.min(last, start + Math.floor((last + 1 - start) / 2)) : last + 1;
  const abort = new AbortController();
  const stop = () => abort.abort();
  response.once('close', stop);
  const stream = Readable.from(streamBytes(start, end, mode, abort.signal, context));
  context.records.streams.active++;
  context.records.streams.peak = Math.max(context.records.streams.peak, context.records.streams.active);
  try {
    await pipeline(stream, response, { signal: abort.signal });
  } catch {
    // Closing the client or deliberately eliding bytes is part of this fixture.
  } finally {
    context.records.streams.active--;
    response.off('close', stop);
  }
}
