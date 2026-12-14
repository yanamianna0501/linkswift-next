import { isEvent, isReply, isRequest, isSaveDir, MAX_FRAME_BYTES, parseProtocolJson } from '@linkswift/protocol';
import type { Event, Reply, Request } from '@linkswift/protocol';
import type { EngineDisconnectReason, EngineStatus } from '../shared/messages';
import { loopback } from '../shared/routes';

export const nativeHostName = 'org.linkswift.engine';

export interface Transport {
  send(request: Request): Promise<Reply>;
  close(): void;
}

const engineErrors: Record<EngineDisconnectReason, string> = {
  not_found: '尚未注册本地下载引擎（请运行注册脚本写入当前扩展 ID）。',
  forbidden: '当前扩展 ID 未授权访问本地下载引擎（请用下方扩展 ID 重新运行注册脚本）。',
  exited: '已找到注册清单，但无法启动本地下载引擎（macOS 请重新运行 install-host.sh；Windows 请确认 linkswift-host.exe 未被拦截或移动）。',
  timeout: '连接本地下载引擎超时，请稍后重试或检查引擎进程。',
};

function disconnectReason(message = ''): EngineDisconnectReason | undefined {
  if (/not found|not registered/i.test(message)) return 'not_found';
  if (/forbidden/i.test(message)) return 'forbidden';
  if (/exited|failed to start|error when communicating|permission|denied/i.test(message)) return 'exited';
}

function runtimeDisconnectReason() {
  return disconnectReason(typeof chrome === 'undefined' ? undefined : chrome.runtime?.lastError?.message);
}

class NativeHostError extends Error {
  constructor(readonly reason?: EngineDisconnectReason) {
    super(reason === 'timeout' ? 'Native host timed out' : 'Native host disconnected');
  }
}

// v1 identifies successful responses by payload shape, not by an echoed op.
function expected(request: Request) {
  const { id, op } = request;
  const jobId = op === 'submit' ? request.spec.jobId : op === 'pick_directory' ? undefined : request.jobId;
  return (reply: unknown): reply is Reply => {
    if (!isReply(reply, request.op === 'chunks' ? request : undefined) || reply.id !== id) return false;
    if (!reply.ok) return true;
    if (op === 'chunks') return 'chunks' in reply;
    if (op === 'pick_directory') return 'path' in reply;
    return 'snapshot' in reply && reply.snapshot.jobId === jobId;
  };
}

export async function probeEngine(transport: Transport, extensionId: string): Promise<EngineStatus> {
  // A read-only lookup works with existing hosts. NOT_FOUND confirms the host answered.
  const hostName = nativeHostName;
  try {
    const request = { v: 1, id: crypto.randomUUID(), op: 'get', jobId: crypto.randomUUID() } satisfies Request;
    const reply = await transport.send(request);
    if (expected(request)(reply) && (reply.ok || reply.error === 'NOT_FOUND')) return { connected: true, hostName, extensionId };
  } catch (error) {
    // Chrome's disconnect error may include native paths.
    if (error instanceof NativeHostError && error.reason) {
      return { connected: false, hostName, extensionId, reason: error.reason, error: engineErrors[error.reason] };
    }
  }
  return { connected: false, hostName, extensionId, error: '未连接本地下载引擎，请检查安装注册状态或重载扩展后重试。' };
}

export async function pickDirectory(transport: Transport, initialDir: unknown) {
  const reply = await transport.send({
    v: 1, id: crypto.randomUUID(), op: 'pick_directory', title: '选择下载目录',
    ...(isSaveDir(initialDir) ? { initialDir } : {}),
  });
  if (!reply.ok || !('path' in reply) || (!reply.cancelled && !isSaveDir(reply.path))) {
    throw new Error('Native folder picker unavailable');
  }
  return reply.cancelled ? { path: null, cancelled: true } as const : { path: reply.path, cancelled: false } as const;
}

type Pending = {
  matches: ReturnType<typeof expected>;
  op: Request['op'];
  jobId?: string;
  endedAt?: bigint;
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
const timeoutMs = 10_000;
const pickerTimeoutMs = 5 * 60_000;

export class NativeTransport implements Transport {
  private port: chrome.runtime.Port | null = null;
  private pending = new Map<string, Pending>();
  private active = new Map<string, bigint>();
  private idle?: ReturnType<typeof setTimeout>;
  private lastResponse = 0;
  private checking?: chrome.runtime.Port;
  private retryAfter = 0;
  private backoff = 500;

  constructor(
    private readonly connect: () => chrome.runtime.Port,
    private readonly update: (event: Event) => void,
    private readonly disconnected: () => void = () => undefined,
  ) {}

  private releaseIdle() {
    clearTimeout(this.idle);
    if (this.pending.size || this.active.size || !this.port) return;
    this.idle = setTimeout(() => {
      if (this.pending.size || this.active.size) return;
      const port = this.port;
      this.port = null;
      try { port?.disconnect(); } catch { /* Already closed. */ }
    }, 15_000);
  }

  private observe(snapshot: Event['snapshot'], subscribe = false) {
    const { jobId, seq, phase } = snapshot;
    const last = this.active.get(jobId);
    if (last !== undefined && BigInt(seq) < last) return;
    if (['completed', 'failed', 'canceled'].includes(phase)) {
      // Progress can overtake the initial subscription reply on the wire.
      for (const pending of this.pending.values()) {
        if (pending.jobId === jobId && pending.op === 'subscribe') pending.endedAt = BigInt(seq);
      }
      this.active.delete(jobId);
    } else if (subscribe || last !== undefined) this.active.set(jobId, BigInt(seq));
    else return;
    this.releaseIdle();
  }

  private open() {
    if (this.port) return this.port;
    if (Date.now() < this.retryAfter) throw new NativeHostError('timeout');
    let port: chrome.runtime.Port;
    try {
      port = this.connect();
    } catch (error) {
      const reason = runtimeDisconnectReason() ?? disconnectReason(
        error instanceof Error ? error.message : typeof error === 'string' ? error : undefined,
      );
      throw new NativeHostError(reason);
    }
    this.port = port;
    this.lastResponse = Date.now();
    port.onMessage.addListener((value: unknown) => {
      if (this.port !== port) return;
      if (!isEvent(value) && !isReply(value)) return this.close();
      if ('event' in value) {
        this.observe(value.snapshot);
        this.update(value);
      } else {
        const entry = this.pending.get(value.id);
        if (!entry) return;
        if (!entry.matches(value)) return this.close();
        this.lastResponse = Date.now();
        this.backoff = 500;
        if (value.ok && 'snapshot' in value) {
          if (entry.endedAt === undefined || entry.endedAt < BigInt(value.snapshot.seq)) {
            this.observe(value.snapshot, entry.op === 'subscribe');
          }
        } else if (!value.ok && value.error === 'NOT_FOUND' && entry.jobId) this.active.delete(entry.jobId);
        this.pending.delete(value.id);
        clearTimeout(entry.timer);
        entry.resolve(value);
        this.releaseIdle();
      }
    });
    port.onDisconnect.addListener(() => {
      const reason = runtimeDisconnectReason();
      if (this.port !== port) return;
      this.port = null;
      this.rejectPending(reason);
      this.disconnected();
    });
    return port;
  }

  private check(port: chrome.runtime.Port) {
    if (this.checking === port || this.port !== port || [...this.pending.values()].some((p) => p.op === 'pick_directory')) return;
    this.checking = port;
    const started = Date.now();
    void this.request({ v: 1, id: crypto.randomUUID(), op: 'get', jobId: crypto.randomUUID() }, true)
      .catch(() => {
        if (this.port !== port || this.lastResponse >= started || [...this.pending.values()].some((p) => p.op === 'pick_directory')) return;
        this.retryAfter = Date.now() + this.backoff;
        this.backoff = Math.min(30_000, this.backoff * 2);
        this.close();
      }).finally(() => {
        if (this.checking === port) this.checking = undefined;
      });
  }

  send(request: Request) {
    return this.request(request, false);
  }

  private async request(request: Request, health: boolean): Promise<Reply> {
    validateRequest(request);
    const port = this.open();
    clearTimeout(this.idle);
    return new Promise((resolve, reject) => {
      if (this.pending.has(request.id)) return reject(new Error('Duplicate request'));
      const timer = setTimeout(() => {
        this.pending.delete(request.id);
        reject(new NativeHostError('timeout'));
        if (!health && Date.now() - this.lastResponse >= timeoutMs) this.check(port);
        this.releaseIdle();
      }, health ? 2000 : request.op === 'pick_directory' ? pickerTimeoutMs : timeoutMs);
      this.pending.set(request.id, {
        resolve, reject, timer, matches: expected(request), op: request.op,
        jobId: 'jobId' in request ? request.jobId : undefined,
      });
      try {
        port.postMessage(request); // Chrome adds the native framing.
      } catch {
        this.close();
      }
    });
  }

  private rejectPending(reason?: EngineDisconnectReason) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new NativeHostError(reason));
    }
    this.pending.clear();
    this.active.clear();
    clearTimeout(this.idle);
  }

  close() {
    const port = this.port;
    this.port = null;
    try {
      port?.disconnect();
    } catch {
      // The browser may have already closed the port.
    }
    this.rejectPending();
    if (port) this.disconnected();
  }
}

function validateRequest(request: Request) {
  if (!isRequest(request) || new TextEncoder().encode(JSON.stringify(request)).length > MAX_FRAME_BYTES) {
    throw new Error('Invalid IPC request');
  }
}
function parse(text: string): unknown {
  if (text.length > MAX_FRAME_BYTES || new TextEncoder().encode(text).length > MAX_FRAME_BYTES) {
    throw new Error('Invalid IPC response');
  }
  return parseProtocolJson(text);
}

export class DebugTransport implements Transport {
  private readonly origin: string;
  private socket: WebSocket | null = null;
  private subscriptions = new Map<string, Pending>();

  constructor(
    origin: string, private readonly token: string, private readonly update: (event: Event) => void,
    private readonly disconnected: () => void = () => undefined,
  ) {
    const url = loopback(origin);
    if (!url || url.origin !== origin || !/^[\x21-\x7e]{16,512}$/.test(token)) throw new Error('Invalid debug settings');
    this.origin = origin;
  }

  async send(request: Request): Promise<Reply> {
    validateRequest(request);
    if (request.op === 'subscribe') return this.subscribe(request);
    const response = await fetch(this.origin + '/v1/rpc', {
      method: 'POST', credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(request.op === 'pick_directory' ? pickerTimeoutMs : timeoutMs),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify(request),
    });
    if (!response.ok || !response.body) throw new Error('Debug host rejected the request');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let text = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_FRAME_BYTES) throw new Error('Invalid IPC response');
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const reply = parse(text + decoder.decode());
    if (!expected(request)(reply)) throw new Error('Invalid debug reply');
    return reply;
  }

  private open(): WebSocket {
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return this.socket;
    if (this.socket) this.close();
    const socket = new WebSocket(this.origin.replace(/^http:/, 'ws:') + '/v1/events');
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (socket === this.socket) socket.send(JSON.stringify({ type: 'auth', token: this.token }));
    }, { once: true });
    socket.addEventListener('message', (message) => {
      if (socket !== this.socket) return;
      try {
        if (typeof message.data !== 'string') throw new Error('Invalid event');
        const value = parse(message.data);
        if (isEvent(value)) this.update(value);
        else if (isReply(value)) {
          const entry = this.subscriptions.get(value.id);
          if (!entry) return;
          if (!entry.matches(value)) return this.close();
          clearTimeout(entry.timer);
          this.subscriptions.delete(value.id);
          entry.resolve(value);
        } else throw new Error('Invalid event');
      } catch {
        this.close();
      }
    });
    socket.addEventListener('close', () => {
      if (socket === this.socket) this.close();
    }, { once: true });
    return socket;
  }

  private subscribe(request: Request): Promise<Reply> {
    if (this.subscriptions.has(request.id)) return Promise.reject(new Error('Duplicate request'));
    const socket = this.open();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.subscriptions.delete(request.id);
        reject(new Error('Debug host timed out'));
      }, timeoutMs);
      this.subscriptions.set(request.id, { resolve, reject, timer, matches: expected(request), op: request.op });
      const send = () => {
        if (this.subscriptions.has(request.id)) socket.send(JSON.stringify(request));
      };
      if (socket.readyState === WebSocket.OPEN) send();
      else socket.addEventListener('open', send, { once: true });
    });
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    for (const entry of this.subscriptions.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Debug host disconnected'));
    }
    this.subscriptions.clear();
    if (socket) this.disconnected();
  }
}
