import { isProxyUrl, isSaveDir, providers } from '@linkswift/protocol';
import type { ConcurrencyPreset, ConflictPolicy, Provider } from '@linkswift/protocol';
import { loopback, profile, rpcAddress } from '../shared/routes';

export const rpcExporters = ['aria2', 'motrix', 'abdm', 'idm', 'bitcomet'] as const;
export type RpcExporter = typeof rpcExporters[number];
export type ExternalDownloader = 'none' | RpcExporter;
export type DownloadMode = 'auto' | 'engine' | 'browser';
export type CredentialMode = 'minimum' | 'always' | 'never';
export type DirectoryTarget = 'engine' | `rpc.${Exclude<RpcExporter, 'idm'>}`;
export type RpcProfile = { endpoint: string; directory: string; username: string };
export type ProviderRoute = 'default' | 'engine' | 'browser' | RpcExporter;
export type SubdirTemplate = 'none' | 'provider' | 'date' | 'provider_date';
export type Settings = {
  version: 2;
  downloadMode: DownloadMode;
  externalDownloader: ExternalDownloader;
  forwardCredentials: CredentialMode;
  persistRpcSecrets: boolean;
  engine: { downloadDir: string; maxBytesPerSec: number; concurrencyPreset: ConcurrencyPreset; proxyUrl: string };
  conflictPolicy: ConflictPolicy;
  subdirTemplate: SubdirTemplate;
  autoFailoverToEngine: boolean;
  providerRoutes: Partial<Record<Provider, ProviderRoute>>;
  notifications: { onComplete: boolean; onError: boolean };
  locale: 'zh-CN' | 'en';
  recentDirs: string[];
  rpc: Record<RpcExporter, RpcProfile>;
  cli: { shell: 'bash' | 'powershell'; tool: 'curl' | 'aria2c' };
  debug: { enabled: boolean; origin: string };
  baiduClientId: string;
};
export type SettingsPatch = Partial<Omit<Settings,
  'version' | 'recentDirs' | 'engine' | 'rpc' | 'cli' | 'debug' | 'notifications'>> & {
  notifications?: Partial<Settings['notifications']>;
  engine?: Partial<Settings['engine']>;
  rpc?: Partial<Record<RpcExporter, Partial<RpcProfile>>>;
  cli?: Partial<Settings['cli']>;
  debug?: Partial<Settings['debug']>;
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
  engine: { downloadDir: '', maxBytesPerSec: 0, concurrencyPreset: 'balanced', proxyUrl: '' },
  conflictPolicy: 'rename',
  subdirTemplate: 'none',
  autoFailoverToEngine: false,
  providerRoutes: {},
  notifications: { onComplete: false, onError: false },
  locale: 'zh-CN',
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

type Secret = { key: RpcExporter | 'debug'; value: string };
export type SecretUpdate = Secret & { origin: string; previousOrigin?: string };

export class InvalidSecretOrigin extends Error {
  constructor() {
    super('连接地址已更改，请核对地址后重新输入密钥。');
  }
}

function secretOrigin(settings: Settings, key: Secret['key']) {
  return key === 'debug' ? settings.debug.origin : new URL(settings.rpc[key].endpoint).origin;
}

export class InvalidRpcEndpoint extends Error {
  constructor() {
    super('请输入有效的 RPC 接口地址。');
  }
}

export function rpcEndpoint(value: unknown, target?: RpcExporter) {
  const remote = profile === 'live' && (target === 'aria2' || target === 'motrix');
  return rpcAddress(clean(value), remote)?.href ?? null;
}

export function validSpeed(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validProxy(value: unknown): value is string {
  return isProxyUrl(value) && !/[?#]/.test(value);
}

export function probeProfile(target: RpcExporter, saved: RpcProfile, value: unknown): RpcProfile | null {
  const draft = object(value);
  const endpoint = rpcEndpoint(draft.endpoint === undefined ? saved.endpoint : draft.endpoint, target);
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
      endpoint: rpcEndpoint(entry.endpoint, key) ?? legacyEndpoint(legacy, rpc[key].endpoint),
      directory: key !== 'idm' && isSaveDir(entry.directory) ? entry.directory : '',
      username: clean(entry.username),
    };
  }
  const engine = object(old.engine);
  const notifications = object(old.notifications);
  const providerRoutes: Settings['providerRoutes'] = {};
  for (const provider of providers) {
    const route = object(old.providerRoutes)[provider];
    if (route === 'default' || route === 'engine' || route === 'browser' || rpcExporter(route)) providerRoutes[provider] = route;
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
    engine: {
      downloadDir: isSaveDir(engine.downloadDir) ? engine.downloadDir : '',
      maxBytesPerSec: validSpeed(engine.maxBytesPerSec) ? engine.maxBytesPerSec : 0,
      concurrencyPreset: engine.concurrencyPreset === 'conservative' || engine.concurrencyPreset === 'aggressive'
        ? engine.concurrencyPreset : 'balanced',
      proxyUrl: validProxy(engine.proxyUrl) ? engine.proxyUrl : '',
    },
    conflictPolicy: old.conflictPolicy === 'skip' || old.conflictPolicy === 'overwrite' ? old.conflictPolicy : 'rename',
    subdirTemplate: old.subdirTemplate === 'provider' || old.subdirTemplate === 'date' || old.subdirTemplate === 'provider_date'
      ? old.subdirTemplate : 'none',
    autoFailoverToEngine: old.autoFailoverToEngine === true,
    providerRoutes,
    notifications: { onComplete: notifications.onComplete === true, onError: notifications.onError === true },
    locale: old.locale === 'en' ? 'en' : 'zh-CN',
    recentDirs: recentDirectories(Array.isArray(old.recentDirs) ? old.recentDirs : []),
    rpc,
    cli: { shell: cli.shell === 'powershell' ? 'powershell' : 'bash', tool: cli.tool === 'aria2c' ? 'aria2c' : 'curl' },
    debug: { enabled: debug.enabled === true, origin: new URL(localUrl(debug.origin, defaults.debug.origin)).origin },
    baiduClientId: clean(old.baiduClientId).trim(),
  };
}

export class InvalidSettings extends Error {
  constructor() { super('设置格式或字段值无效。'); }
}

// Compare only supplied fields to their validated form. Unknown fields, scalar
// coercion, unsafe paths and nested credential fields cannot survive migration.
function validPatch(raw: unknown, normalized: unknown, path = ''): boolean {
  if (path === 'recentDirs') return Array.isArray(raw) && raw.length <= 8 && raw.every(isSaveDir);
  if (path === 'baiduClientId') return typeof raw === 'string' && clean(raw) === raw;
  if (path === 'debug.origin') return typeof raw === 'string' && rpcEndpoint(raw) === normalized + '/';
  if (path.endsWith('.endpoint')) return rpcEndpoint(raw, path.split('.')[1] as RpcExporter) === normalized;
  if (typeof normalized !== 'object') return raw === normalized;
  if (raw !== object(raw)) return false;
  return Object.entries(object(raw)).every(([key, value]) =>
    Object.hasOwn(object(normalized), key) && validPatch(value, object(normalized)[key], path ? path + '.' + key : key));
}

export type SettingsBackup = Settings & { secrets?: Secret[] };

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

  downloadSettings(provider?: Provider) {
    return this.serialize(async () => {
      const settings = await this.read();
      const route = provider && settings.providerRoutes[provider];
      const target = route && route !== 'default' ? (rpcExporter(route) ? route : 'none') :
        settings.downloadMode === 'auto' ? settings.externalDownloader : 'none';
      const secret = target !== 'none'
        ? await this.readSecret(target, settings.persistRpcSecrets) : undefined;
      return { settings, secret };
    });
  }

  getSecret(key: RpcExporter | 'debug', endpoint?: string): Promise<string | undefined> {
    return this.serialize(async () => {
      const settings = await this.read();
      const saved = key === 'debug' ? settings.debug.origin : settings.rpc[key].endpoint;
      if (endpoint && new URL(saved).origin !== new URL(endpoint).origin) return;
      return this.readSecret(key, settings.persistRpcSecrets);
    });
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

  export(includeSecrets = false): Promise<SettingsBackup> {
    return this.serialize(async () => {
      const settings = structuredClone(await this.read());
      if (!includeSecrets) return settings;
      const secrets: Secret[] = [];
      for (const key of [...rpcExporters, 'debug'] as const) {
        const value = await this.readSecret(key, settings.persistRpcSecrets);
        if (value) secrets.push({ key, value });
      }
      return { ...settings, secrets };
    });
  }

  async import(input: unknown) {
    const data = typeof input === 'string' ? JSON.parse(input) : input;
    if (object(data) !== data) throw new InvalidSettings();
    const { secrets = [], ...patch } = object(data);
    if (!Array.isArray(secrets) || !Object.keys(patch).length) throw new InvalidSettings();
    const current = await this.get();
    const updates: SecretUpdate[] = [];
    for (const raw of secrets) {
      const { key, value } = object(raw);
      if (Object.keys(object(raw)).length !== 2 || (!rpcExporter(key) && key !== 'debug') ||
          !validSecret(value) || updates.some(item => item.key === key) ||
          (key === 'idm' && value && !validIdmClientId(value))) throw new InvalidSettings();
      // A backup carries destinations in the settings, never in its secret list.
      const endpoint = key === 'debug' ? object(patch.debug).origin : object(object(patch.rpc)[key]).endpoint;
      if (typeof endpoint !== 'string') throw new InvalidSettings();
      updates.push({ key, value, origin: new URL(endpoint).origin, previousOrigin: secretOrigin(current, key) });
    }
    return this.update(patch, updates);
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
      const secrets = Array.isArray(updates) ? [...updates] : [updates];
      for (const target of rpcExporters) {
        const draft = object(object(patch.rpc)[target]);
        if ('endpoint' in draft && !rpcEndpoint(draft.endpoint, target)) throw new InvalidRpcEndpoint();
      }
      const engine = object(patch.engine);
      const merged = {
        conflictPolicy: patch.conflictPolicy ?? current.conflictPolicy,
        subdirTemplate: patch.subdirTemplate ?? current.subdirTemplate,
        autoFailoverToEngine: patch.autoFailoverToEngine ?? current.autoFailoverToEngine,
        providerRoutes: { ...current.providerRoutes, ...object(patch.providerRoutes) },
        notifications: { ...current.notifications, ...object(patch.notifications) },
        locale: patch.locale ?? current.locale,
        downloadMode: patch.downloadMode ?? current.downloadMode,
        externalDownloader: patch.externalDownloader ?? current.externalDownloader,
        forwardCredentials: patch.forwardCredentials ?? current.forwardCredentials,
        persistRpcSecrets: patch.persistRpcSecrets ?? current.persistRpcSecrets,
        engine: { ...current.engine, ...engine },
        recentDirs: [
          engine.downloadDir,
          ...rpcExporters.filter((key) => key !== 'idm').map((key) => object(object(patch.rpc)[key]).directory),
          ...(Array.isArray(patch.recentDirs) ? patch.recentDirs : []), ...current.recentDirs,
        ],
        baiduClientId: patch.baiduClientId ?? current.baiduClientId,
        cli: { ...current.cli, ...object(patch.cli) },
        debug: { ...current.debug, ...object(patch.debug) },
        rpc: Object.fromEntries(rpcExporters.map((key) =>
          [key, { ...current.rpc[key], ...object(object(patch.rpc)[key]) }],
        )),
      };
      const next = migrateSettings(merged);
      if (!validPatch(value, next)) throw new InvalidSettings();
      // Compare both the client's starting point and its intended destination
      // inside the serialized write, before staging any credentials.
      for (const { key, origin, previousOrigin } of secrets) {
        if (origin !== secretOrigin(next, key) || (previousOrigin ?? origin) !== secretOrigin(current, key)) {
          throw new InvalidSecretOrigin();
        }
      }
      for (const key of [...rpcExporters, 'debug'] as const) {
        const origin = secretOrigin(next, key);
        if (secretOrigin(current, key) !== origin && !secrets.some(item => item.key === key)) {
          secrets.push({ key, value: '', origin });
        }
      }
      const idm = secrets.find(({ key }) => key === 'idm');
      if ((next.externalDownloader === 'idm' || Object.values(next.providerRoutes).includes('idm')) &&
          (patch.externalDownloader !== undefined || patch.providerRoutes !== undefined || idm)) {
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
