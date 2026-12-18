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

export class FaultCapacityError extends Error {}

// ?scenario= isolates a run, ?job= distinguishes simultaneous transfers of
// the same file. An origin cooldown applies to every file in that scenario.
export class FaultScenarios {
  #runs = new Map();
  #maxRuns;
  #maxEntries;
  #idleMs;
  #now;

  constructor({ maxRuns = 128, maxEntries = 256, idleMs = 10 * 60_000, now = Date.now } = {}) {
    if (![maxRuns, maxEntries, idleMs].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError('Invalid fault scenario limits');
    }
    this.#maxRuns = maxRuns;
    this.#maxEntries = maxEntries;
    this.#idleMs = idleMs;
    this.#now = now;
  }

  reset(scenario) {
    if (scenario === undefined) this.#runs.clear();
    else this.#runs.delete(scenario);
  }

  // Map order tracks recency. Expire lazily, skipping open responses and
  // Retry-After windows. Apply the same policy to each per-run collection.
  #entry(map, key, held, create) {
    const now = this.#now();
    const limit = map === this.#runs ? this.#maxRuns : this.#maxEntries;
    let oldest;
    for (const [id, entry] of map) {
      if (entry.active || entry.deadline > now) continue;
      if (now - Math.max(entry.last, entry.deadline) >= this.#idleMs) map.delete(id);
      else oldest ??= id;
    }
    let entry = map.get(key);
    if (!entry) {
      if (!create) return;
      if (map.size >= limit) {
        if (oldest === undefined) throw new FaultCapacityError('All fault slots are active');
        map.delete(oldest);
      }
      entry = { active: 0, deadline: 0, ...create() };
    }
    map.delete(key);
    map.set(key, entry);
    entry.last = now;
    if (held) {
      entry.active++;
      held.push({ map, key, entry });
    }
    return entry;
  }

  #run(scenario, response) {
    const held = [];
    // ServerResponse emits close on both successful completion and abort.
    response?.once('close', () => {
      const now = this.#now();
      for (const { map, key, entry } of held) {
        entry.active--;
        entry.last = now;
        // A reset during transfer may already have replaced this entry.
        if (!entry.active && map.get(key) === entry) {
          map.delete(key);
          map.set(key, entry);
        }
      }
    });
    const pins = response && !response.destroyed ? held : undefined;
    const run = this.#entry(this.#runs, scenario, pins, () => ({
      jobs: new Map(), origins: new Map(), changed: new Map(), resolved: new Map(),
    }));
    return { run, pins };
  }

  // One resolver response can contain many files. Share a single close listener.
  renewals(scenario, response) {
    const { run, pins } = this.#run(scenario, response);
    return key => {
      const ticket = this.#entry(run.resolved, key, pins, () => ({ issued: false }));
      const renewed = ticket.issued;
      ticket.issued = true;
      return renewed;
    };
  }

  request(url, request, mode, response) {
    const params = url.searchParams;
    const { run, pins } = this.#run(params.get('scenario') ?? '', response);
    const resource = url.origin + url.pathname;
    const key = JSON.stringify([resource, mode, params.get('job') ?? '']);
    const now = this.#now();
    const origin = this.#entry(run.origins, url.origin, pins, null);
    if (origin?.deadline > now) return { retryAfter: Math.ceil((origin.deadline - now) / 1000) };

    const get = request.method === 'GET';
    const job = this.#entry(run.jobs, key, pins, get ? () => ({ phase: 'initial' }) : null);
    if (job?.deadline > now) return { retryAfter: Math.ceil((job.deadline - now) / 1000) };
    const probe = get && job.phase === 'initial' && request.headers['if-range'] === undefined &&
      /^bytes=0-0$/i.test(request.headers.range ?? '');
    if (get && job.phase !== 'transfer') {
      if (!probe && mode === 'rate-limited') {
        // An expired origin deadline marks a spent fault.
        const shared = params.get('scope') === 'origin';
        if (!shared || !origin) {
          const scope = shared ? this.#entry(run.origins, url.origin, pins, () => ({})) : job;
          run.deadline = scope.deadline = now + 1000;
          job.phase = 'transfer';
          return { retryAfter: 1 };
        }
      }
      job.phase = probe ? 'probed' : 'transfer';
      if (!probe && mode === 'transient-503') return { outage: true };
    }
    const changed = mode === 'etag-change' &&
      Boolean(this.#entry(run.changed, resource, pins, get && !probe ? () => ({}) : null));
    return { probe, changed };
  }
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header ?? '');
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

async function* streamBytes(start, end, mode, signal, context, changed, probe) {
  // A permit releases one transfer, including a one-byte file.
  if (mode === 'slow' && !probe) {
    while (context.slow.permits === 0) await once(context.slow, 'release', { signal });
    context.slow.permits--;
  }
  for (const block of fileBytes(start, end, changed || mode === 'hash-mismatch')) {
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

  // A persistent outage at a selected stage lets tests distinguish a mirror
  // handoff from an ordinary retry of the same URL.
  const stage = request.headers['if-range'] === undefined && rangeHeader === 'bytes=0-0' ? 'probe' : 'transfer';
  if (url.searchParams.get('outage') === stage) return send(response, 503, 'Fixture offline');

  const size = Number(file.size);
  const { probe, changed, retryAfter, outage } = context.faults.request(url, request, mode, response);
  if (outage) return send(response, 503, 'Simulated outage');
  if (retryAfter) return send(response, 429, 'Simulated rate limit', undefined, { 'retry-after': String(retryAfter) });
  const etag = changed ? `"${file.sha256}-changed"` : `"${file.sha256}"`;
  const acceptsRange = mode !== 'ignore-range';
  const useRange = request.method === 'GET' && acceptsRange && /^bytes=/i.test(rangeHeader ?? '') &&
    (!request.headers['if-range'] || request.headers['if-range'] === etag);
  const bounds = useRange ? parseRange(rangeHeader, size) : null;
  const match = request.headers['if-match'];
  if (match !== undefined && match.trim() !== '*' && !match.split(',').some(tag => tag.trim() === etag)) {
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
  const stream = Readable.from(streamBytes(start, end, mode, abort.signal, context, changed, probe));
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
