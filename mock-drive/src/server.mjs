import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { FaultCapacityError, FaultScenarios, faultModes, handleFile } from './faults.mjs';
import { fixtureIds, getFixture } from './files.mjs';
import { htmlHeaders, htmlType, redirect, send } from './http.mjs';
import { brandSvg, oauth, sessionCookie } from './oauth.mjs';
import { handleProviderApi, handleReplay, providers } from './providers.mjs';
import { handleRpc, isRpcPath } from './rpc-stubs.mjs';

export { faultModes, fixtureIds, getFixture, providers };

// Charge the full serialized record (including parsed bodies) against each ring.
export class RequestHistory {
  #slots;
  #head = 0;
  #count = 0;
  #bytes = 0;
  #budget;

  constructor(capacity = 2048, budget = 2 * 1024 * 1024) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isSafeInteger(budget) || budget < 1) {
      throw new RangeError('Invalid history limits');
    }
    this.#slots = new Array(capacity);
    this.#budget = budget;
  }

  push(value) {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > this.#budget) return;
    const slots = this.#slots;
    while (this.#count === slots.length || this.#bytes + bytes > this.#budget) {
      this.#bytes -= slots[this.#head].bytes;
      slots[this.#head] = undefined;
      this.#head = (this.#head + 1) % slots.length;
      this.#count--;
    }
    slots[(this.#head + this.#count) % slots.length] = { value, bytes };
    this.#count++;
    this.#bytes += bytes;
  }

  snapshot() {
    return Array.from({ length: this.#count }, (_, i) => this.#slots[(this.#head + i) % this.#slots.length].value);
  }
}

const bindHost = '127.0.0.1';
const uiDocument = (delay) => `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>LinkSwift 模拟网盘</title><link rel="stylesheet" href="/assets/drive.css"><script type="module" src="/assets/drive.mjs"></script></head>
<body><header>
<div class="drive-brand"><span class="brand-badge">${brandSvg}</span>MockDrive</div>
<nav aria-label="网盘导航"></nav>
<button id="fixture-theme" type="button" aria-pressed="false" aria-label="深色模式" title="深色模式">
<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path class="moon" d="M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z"/>
<g class="sun"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/></g>
</svg></button></header>
<main data-delay="${delay}"><p>正在加载文件…</p></main></body></html>`;

function open(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bindHost, () => {
      server.off('error', reject);
      resolve(`http://${bindHost}:${server.address().port}`);
    });
  });
}

function stop(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function cors(request, response, context) {
  const origin = request.headers.origin;
  if (origin && (origin === context.origin || /^chrome-extension:\/\/[a-p]{32}$/.test(origin))) {
    response.setHeader('access-control-allow-origin', origin);
    response.setHeader('access-control-allow-credentials', 'true');
    response.setHeader('vary', 'Origin');
    response.setHeader('access-control-allow-methods', 'GET, HEAD, POST, OPTIONS');
    if (request.headers['access-control-request-headers']) {
      response.setHeader('access-control-allow-headers', request.headers['access-control-request-headers']);
    }
  }
}

function initializeSession(response, provider) {
  if (['mockdrive', 'quark', 'uc'].includes(provider)) {
    response.setHeader('set-cookie', sessionCookie);
  } else if (provider === 'mcloud') {
    response.setHeader('set-cookie', 'authorization=fixture-mcloud; HttpOnly; SameSite=Strict; Path=/');
  }
}

async function route(request, response, context, cross) {
  const origin = cross ? context.crossOrigin : context.origin;
  const url = new URL(request.url, origin);
  if (url.origin !== origin) return send(response, 400, 'Invalid request path');
  cors(request, response, context);
  if (request.method === 'OPTIONS') return send(response, 204);
  const path = url.pathname;
  context.records.requests.push({
    timestamp: Date.now(), cross, method: request.method, path, query: Object.fromEntries(url.searchParams), headers: { ...request.headers },
  });
  if (/^\/files\/[^/]+$/.test(path)) return handleFile(request, response, url, context, cross);
  if (cross) return send(response, 404);
  if (path === '/') return redirect(response, '/ui/mockdrive/home');
  if (request.method === 'GET' && path === '/assets/drive.mjs') {
    return send(response, 200, context.assets.script, 'text/javascript; charset=utf-8');
  }
  if (request.method === 'GET' && path === '/assets/oauth-callback.mjs') {
    return send(response, 200, context.assets.callback, 'text/javascript; charset=utf-8');
  }
  if (request.method === 'GET' && path === '/assets/drive.css') {
    return send(response, 200, context.assets.style, 'text/css; charset=utf-8');
  }

  const nativeAliyun = /^\/drive(?:\/|$)|^\/s\/[^/]+(?:\/|$)/.test(path);
  const uiProvider = nativeAliyun ? 'aliyun' : /^\/ui\/([^/]+)\/(?:home|share)\/?$/.exec(path)?.[1];
  if (uiProvider && providers.includes(uiProvider) && request.method === 'GET') {
    initializeSession(response, uiProvider);
    return send(response, 200, uiDocument(context.mountDelayMs), htmlType, htmlHeaders);
  }
  if (path.startsWith('/oauth/')) return oauth(request, response, url, context);

  const [, apiProvider, action] = /^\/api\/([^/]+)\/(files|resolve)$/.exec(path) ?? [];
  if (apiProvider && providers.includes(apiProvider)) {
    if (action === 'files' && request.method === 'GET' && url.searchParams.has('session')) {
      initializeSession(response, apiProvider);
    }
    return handleProviderApi(request, response, url, context, apiProvider, action);
  }
  const [, replayProvider, replayPath] = /^\/replay\/([^/]+)(\/.*)$/.exec(path) ?? [];
  if (providers.includes(replayProvider)) return handleReplay(request, response, url, context, replayProvider, replayPath);
  if (isRpcPath(path)) return handleRpc(request, response, url, context.records.rpc, context.rpcFaults);
  return send(response, 404, 'Unknown route');
}

function listener(context, cross) {
  return createServer((request, response) => {
    void route(request, response, context, cross).catch((error) => {
      if (response.writableEnded || response.destroyed) return;
      if (response.headersSent) response.destroy();
      else if (error instanceof FaultCapacityError) send(response, 503, 'Fault capacity busy');
      else if (error instanceof RangeError) send(response, 413, 'Fixture request body too large');
      else send(response, 400, 'Invalid fixture request');
    });
  });
}

// Local test control only. Match the provider's actual cursor or file request.
class PaginationGate {
  #gate;

  /** @param {string} provider @param {string} path @param {Record<string, string>} fields */
  hold(provider, path, fields) {
    if (this.#gate) throw new Error('Pagination already held');
    const reached = Promise.withResolvers();
    const released = Promise.withResolvers();
    const gate = { provider, path, fields, reached, released };
    this.#gate = gate;
    return {
      reached: reached.promise,
      release: () => {
        if (this.#gate === gate) this.release();
      },
    };
  }

  async wait(provider, path, body, response) {
    const gate = this.#gate;
    if (response.destroyed || !gate || gate.provider !== provider || gate.path !== path ||
        !Object.entries(gate.fields).every(([key, value]) => body[key] === value)) return;
    gate.reached.resolve();
    const abort = () => {
      if (this.#gate === gate) this.release();
    };
    response.once('close', abort);
    await gate.released.promise;
    response.off('close', abort);
  }

  release() {
    this.#gate?.released.resolve();
    this.#gate = undefined;
  }
}

export async function startMockDrive({
  port = 0, crossPort = 0, mountDelayMs = 100, slowDelayMs = 22, faultLimits = {},
} = {}) {
  for (const number of [port, crossPort]) {
    if (!Number.isInteger(number) || number < 0 || number > 65535) throw new RangeError('Invalid listener port');
  }
  for (const number of [mountDelayMs, slowDelayMs]) {
    if (!Number.isInteger(number) || number < 0 || number > 60_000) throw new RangeError('Invalid fixture delay');
  }
  const [script, style, callback] = await Promise.all([
    readFile(new URL('./ui.mjs', import.meta.url), 'utf8'),
    readFile(new URL('./ui.css', import.meta.url), 'utf8'),
    readFile(new URL('./oauth-callback.mjs', import.meta.url), 'utf8'),
  ]);
  const records = {
    requests: new RequestHistory(), rpc: new RequestHistory(),
    cross: new RequestHistory(), replay: new RequestHistory(), streams: { active: 0, peak: 0 },
  };
  /** @type {{
   * requests: Array<{timestamp: number, cross: boolean, method?: string, path: string, query: Record<string, string>, headers: object}>,
   * rpc: Array<{method?: string, path: string, query: Record<string, string>, headers: object, body: unknown, raw: string, truncated?: boolean}>,
   * cross: Array<{id: string, method?: string, range?: string, cookie?: string, authorization?: string, referer?: string, headers: object}>,
   * replay: Array<{provider: string, path: string, method?: string, headers: object, query: Record<string, string>, body: unknown}>,
   * streams: {active: number, peak: number}
   * }} */
  const history = {
    get requests() { return records.requests.snapshot(); },
    get rpc() { return records.rpc.snapshot(); },
    get cross() { return records.cross.snapshot(); },
    get replay() { return records.replay.snapshot(); },
    streams: records.streams,
  };
  // Extension settings disallow endpoint query strings. Queue per-request outcomes for batch tests.
  /** @type {Array<'ok' | 'reject' | 'malformed' | 'timeout' | 'http'>} */
  const rpcFaults = [];
  const context = {
    records, rpcFaults, pagination: new PaginationGate(), assets: { script, style, callback },
    faults: new FaultScenarios(faultLimits), consents: new Map(), authCodes: new Map(),
    mountDelayMs, slowDelayMs, slow: Object.assign(new EventEmitter(), { permits: Infinity }),
    origin: '', crossOrigin: '', aliyunFiles: new Map(),
  };
  const crossServer = listener(context, true);
  const primaryServer = listener(context, false);
  try {
    context.crossOrigin = await open(crossServer, crossPort);
    context.origin = await open(primaryServer, port);
  } catch (error) {
    await Promise.all([stop(primaryServer), stop(crossServer)]);
    throw error;
  }
  let closing;
  return {
    origin: context.origin,
    crossOrigin: context.crossOrigin,
    records: history,
    holdPagination: context.pagination.hold.bind(context.pagination),
    rpcFaults,
    /** @param {string} [scenario] */
    resetFaults(scenario) {
      context.faults.reset(scenario);
    },
    setSlowPermits(count = Infinity) {
      if (count !== Infinity && (!Number.isSafeInteger(count) || count < 0)) throw new RangeError('Invalid permit count');
      context.slow.permits = count;
      context.slow.emit('release');
    },
    close() {
      context.pagination.release();
      closing ??= Promise.all([stop(primaryServer), stop(crossServer)]).then(() => undefined);
      return closing;
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      'cross-port': { type: 'string' },
      'mount-delay': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write('Usage: node mock-drive/src/server.mjs [--port N] [--cross-port N] [--mount-delay MS]\n');
    return;
  }
  const drive = await startMockDrive({
    port: Number(values.port ?? 0), crossPort: Number(values['cross-port'] ?? 0),
    mountDelayMs: Number(values['mount-delay'] ?? 100),
  });
  process.stdout.write(`MockDrive ${drive.origin}/ui/mockdrive/home\nRedirect companion ${drive.crossOrigin}\n`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void drive.close());
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`MockDrive startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
