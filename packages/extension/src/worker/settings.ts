import { isSaveDir } from '@linkswift/protocol';
import { loopback } from '../shared/routes';

export const rpcExporters = ['aria2', 'motrix', 'abdm', 'idm', 'bitcomet'] as const;
export type RpcExporter = typeof rpcExporters[number];
export type ExternalDownloader = 'none' | RpcExporter;
export type DownloadMode = 'auto' | 'engine' | 'browser';
export type CredentialMode = 'minimum' | 'always' | 'never';
export type DirectoryTarget = 'engine' | `rpc.${Exclude<RpcExporter, 'idm'>}`;
export type RpcProfile = { endpoint: string; directory: string; username: string };
export type Settings = {
  version: 2;
  downloadMode: DownloadMode;
  externalDownloader: ExternalDownloader;
  forwardCredentials: CredentialMode;
  persistRpcSecrets: boolean;
  engine: { downloadDir: string };
  recentDirs: string[];
  rpc: Record<RpcExporter, RpcProfile>;
  cli: { shell: 'bash' | 'powershell'; tool: 'curl' | 'aria2c' };
  debug: { enabled: boolean; origin: string };
  baiduClientId: string;
};
export type SettingsPatch = {
  downloadMode?: DownloadMode;
  externalDownloader?: ExternalDownloader;
  forwardCredentials?: CredentialMode;
  persistRpcSecrets?: boolean;
  engine?: Partial<Settings['engine']>;
  rpc?: Partial<Record<RpcExporter, Partial<RpcProfile>>>;
  cli?: Partial<Settings['cli']>;
  debug?: Partial<Settings['debug']>;
  baiduClientId?: string;
};
type Area = {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
};
export const settingsKey = 'linkswift.settings';
const secretKey = (key: string) => `linkswift.secret.${key}`;
const rpcSecretKeys = rpcExporters.map(secretKey);
const defaults: Settings = {
  version: 2,
  downloadMode: 'auto',
  externalDownloader: 'none',
  forwardCredentials: 'minimum',
  persistRpcSecrets: true,
  engine: { downloadDir: '' },
  recentDirs: [],
  rpc: {
    aria2: { endpoint: 'http://127.0.0.1:16800/jsonrpc', directory: '', username: '' },
    motrix: { endpoint: 'http://127.0.0.1:16800/jsonrpc', directory: '', username: '' },
    abdm: { endpoint: 'http://127.0.0.1:15151/start-headless-download', directory: '', username: '' },
    idm: { endpoint: 'http://127.0.0.1:1001', directory: '', username: '' },
    bitcomet: { endpoint: 'http://127.0.0.1:8080/panel/task_add_httpftp_result', directory: '', username: '' },
  },
  cli: { shell: 'bash', tool: 'curl' },
  debug: { enabled: false, origin: 'http://127.0.0.1:17300' },
  baiduClientId: '',
};

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function clean(value: unknown, fallback = '') {
  return typeof value === 'string' && value.length <= 4096 && !/[\r\n\0]/.test(value) ? value : fallback;
}

function localUrl(value: unknown, fallback: string) {
  const url = loopback(clean(value));
  return url && !url.search && !url.hash ? url.toString() : fallback;
}

export function rpcExporter(value: unknown): value is RpcExporter {
  return rpcExporters.some((target) => target === value);
}

export function directoryTarget(value: unknown): value is DirectoryTarget {
  return value === 'engine' || rpcExporters.some((target) => target !== 'idm' && value === 'rpc.' + target);
}

export function validDirectory(value: unknown): value is string {
  return value === '' || isSaveDir(value);
}

export function invalidDirectoryPatch(value: unknown) {
  const patch = object(value);
  const directories = [object(patch.engine).downloadDir, ...rpcExporters.map((key) =>
    object(object(patch.rpc)[key]).directory)];
  return directories.some((dir) => dir !== undefined && !validDirectory(dir));
}

export function validSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && !/[\r\n\0]/.test(value);
}

export function validIdmClientId(value: unknown): value is string {
  return validSecret(value) && /^[A-Za-z0-9_-]+$/u.test(value);
}

export class InvalidIdmClientId extends Error {
  constructor() {
    super('请输入有效的 IDM Client ID（仅限字母、数字、下划线和连字符）。');
  }
}

export type SecretUpdate = { key: RpcExporter | 'debug'; value: string };

export class InvalidRpcEndpoint extends Error {
  constructor() {
    super('请输入有效的本地 RPC 接口地址（http://127.0.0.1）。');
  }
}

export function rpcEndpoint(value: unknown) {
  const address = clean(value);
  if (!/^http:\/\/127\.0\.0\.1(?::\d{1,5})?(?:\/[^\s\\?#]*)?$/i.test(address) ||
      /%(?![\da-f]{2})/i.test(address)) return null;
  const url = loopback(address);
  return url && url.port !== '0' ? url.href : null;
}

export function probeProfile(target: RpcExporter, saved: RpcProfile, value: unknown): RpcProfile | null {
  const draft = object(value);
  const endpoint = rpcEndpoint(draft.endpoint === undefined ? saved.endpoint : draft.endpoint);
  return endpoint ? { ...saved, endpoint, username: clean(draft.username ?? saved.username) } : null;
}

function recentDirectories(dirs: unknown[]) {
  return [...new Set(dirs.filter(isSaveDir))].slice(0, 8);
}

function legacyEndpoint(value: unknown, fallback: string): string {
  const source = object(Array.isArray(value) ? value.find((profile) => object(profile).default === true) : value);
  const oldDomain = clean(source.domain).replace(/^http:\/\/localhost(?=[:/]|$)/, 'http://127.0.0.1');
  if (!oldDomain || !/^\d{1,5}$/.test(String(source.port))) return fallback;
  try {
    const url = new URL(oldDomain);
    url.port = String(source.port);
    url.pathname = clean(source.path, new URL(fallback).pathname);
    return localUrl(url.href, fallback);
  } catch {
    return fallback;
  }
}

export function migrateSettings(value: unknown): Settings {
  const old = object(value);
  const rpc = structuredClone(defaults.rpc);
  for (const key of rpcExporters) {
    const entry = object(object(old.rpc)[key]);
    const legacy = object(old)[`setting_${key}_rpc`];
    rpc[key] = {
      endpoint: rpcEndpoint(entry.endpoint) ?? legacyEndpoint(legacy, rpc[key].endpoint),
      directory: key !== 'idm' && isSaveDir(entry.directory) ? entry.directory : '',
      username: clean(entry.username),
    };
  }
  const cli = object(old.cli);
  const debug = object(old.debug);
  const external = old.externalDownloader ?? (old.version === 1 ? old.exporter : undefined);
  return {
    version: 2,
    downloadMode: old.downloadMode === 'engine' || old.downloadMode === 'browser' ? old.downloadMode : 'auto',
    externalDownloader: rpcExporter(external) ? external : 'none',
    forwardCredentials: old.forwardCredentials === true || old.forwardCredentials === 'always' ? 'always' :
      old.forwardCredentials === 'never' ? 'never' : 'minimum',
    persistRpcSecrets: old.persistRpcSecrets !== false,
    engine: { downloadDir: isSaveDir(object(old.engine).downloadDir) ? object(old.engine).downloadDir as string : '' },
    recentDirs: recentDirectories(Array.isArray(old.recentDirs) ? old.recentDirs : []),
    rpc,
    cli: { shell: cli.shell === 'powershell' ? 'powershell' : 'bash', tool: cli.tool === 'aria2c' ? 'aria2c' : 'curl' },
    debug: { enabled: debug.enabled === true, origin: new URL(localUrl(debug.origin, defaults.debug.origin)).origin },
    baiduClientId: clean(old.baiduClientId).trim(),
  };
}

export class SettingsStore {
  private cached?: Settings;
  revision = 0;

  invalidate() {
    this.cached = undefined;
    this.revision++;
  }

  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly area: Area, private readonly session: Area) {}

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async read() {
    if (this.cached) return this.cached;
    const revision = this.revision;
    const value = migrateSettings((await this.area.get(settingsKey))[settingsKey]);
    if (revision === this.revision) this.cached = value;
    return value;
  }

  get(): Promise<Settings> {
    return this.serialize(() => this.read());
  }

  downloadSettings() {
    return this.serialize(async () => {
      const settings = await this.read();
      const target = settings.externalDownloader;
      const secret = settings.downloadMode === 'auto' && target !== 'none'
        ? await this.readSecret(target, settings.persistRpcSecrets) : undefined;
      return { settings, secret };
    });
  }

  getSecret(key: RpcExporter | 'debug'): Promise<string | undefined> {
    return this.serialize(async () => this.readSecret(key, (await this.read()).persistRpcSecrets));
  }

  private async readSecret(key: RpcExporter | 'debug', persist: boolean) {
    const name = secretKey(key);
    const persistent = key !== 'debug' && persist;
    const saved = (await (persistent ? this.area : this.session).get(name))[name];
    if (typeof saved === 'string') return saved || undefined;
    if (persistent) {
      const legacy = (await this.session.get(name))[name];
      if (typeof legacy === 'string' && legacy) {
        await this.area.set({ [name]: legacy });
        await this.session.remove(name);
        return legacy;
      }
    }
  }

  setDirectory(target: DirectoryTarget, path: string): Promise<Settings> {
    const rpc = rpcExporters.find((key) => target === 'rpc.' + key);
    return this.update(rpc ? { rpc: { [rpc]: { directory: path } } } : { engine: { downloadDir: path } });
  }

  update(value: unknown, updates: SecretUpdate | SecretUpdate[] = []): Promise<Settings> {
    this.invalidate();
    return this.serialize(async () => {
      const current = await this.read();
      const patch = object(value);
      const secrets = Array.isArray(updates) ? updates : [updates];
      const idm = secrets.find(({ key }) => key === 'idm');
      for (const target of rpcExporters) {
        const draft = object(object(patch.rpc)[target]);
        if ('endpoint' in draft && !rpcEndpoint(draft.endpoint)) throw new InvalidRpcEndpoint();
      }
      const engine = object(patch.engine);
      const merged = {
        downloadMode: patch.downloadMode ?? current.downloadMode,
        externalDownloader: patch.externalDownloader ?? current.externalDownloader,
        forwardCredentials: patch.forwardCredentials ?? current.forwardCredentials,
        persistRpcSecrets: patch.persistRpcSecrets ?? current.persistRpcSecrets,
        engine: { ...current.engine, ...engine },
        recentDirs: [
          engine.downloadDir,
          ...rpcExporters.filter((key) => key !== 'idm').map((key) => object(object(patch.rpc)[key]).directory),
          ...current.recentDirs,
        ],
        baiduClientId: patch.baiduClientId ?? current.baiduClientId,
        cli: { ...current.cli, ...object(patch.cli) },
        debug: { ...current.debug, ...object(patch.debug) },
        rpc: Object.fromEntries(rpcExporters.map((key) =>
          [key, { ...current.rpc[key], ...object(object(patch.rpc)[key]) }],
        )),
      };
      const next = migrateSettings(merged);
      if (next.externalDownloader === 'idm' && (patch.externalDownloader !== undefined || idm)) {
        const clientId = idm ? idm.value : await this.readSecret('idm', current.persistRpcSecrets);
        if (!validIdmClientId(clientId)) throw new InvalidIdmClientId();
      }
      const local: Record<string, unknown> = { [settingsKey]: next };
      const session: Record<string, unknown> = {};
      if (current.persistRpcSecrets !== next.persistRpcSecrets) {
        const source = current.persistRpcSecrets ? this.area : this.session;
        const destination = next.persistRpcSecrets ? local : session;
        for (const name of rpcSecretKeys) {
          const stored = (await source.get(name))[name];
          if (typeof stored === 'string' && stored) destination[name] = stored;
        }
      }
      for (const secret of secrets) {
        const name = secretKey(secret.key);
        const destination = secret.key !== 'debug' && next.persistRpcSecrets ? local : session;
        destination[name] = secret.value;
      }
      // Local settings and persistent keys share a single write. Restore staged
      // session keys if the local commit fails.
      const previous: Record<string, unknown> = {};
      const missing: string[] = [];
      for (const name of Object.keys(session)) {
        const value = (await this.session.get(name))[name];
        if (value === undefined) missing.push(name);
        else previous[name] = value;
      }
      if (Object.keys(session).length) await this.session.set(session);
      try {
        await this.area.set(local);
      } catch (error) {
        if (Object.keys(previous).length) await this.session.set(previous);
        if (missing.length) await this.session.remove(missing);
        throw error;
      }
      if (!next.persistRpcSecrets) await this.area.remove(rpcSecretKeys);
      else if (!current.persistRpcSecrets) await this.session.remove(rpcSecretKeys);
      for (const secret of secrets) {
        if (secret.value) continue;
        const destination = secret.key !== 'debug' && next.persistRpcSecrets ? this.area : this.session;
        if (destination === this.area) await this.session.remove(secretKey(secret.key));
        await destination.remove(secretKey(secret.key));
      }
      return next;
    }).finally(() => this.invalidate());
  }
}
