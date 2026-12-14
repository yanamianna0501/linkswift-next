import { isUUID } from '@linkswift/protocol';
import type { Event } from '@linkswift/protocol';
import type { Resolution, TempSaved } from '../adapters';
import { expirationMs } from '../adapters/common';
import {
  buildCliCommand, sendAbdm, sendAria2, sendBitComet, createIdmExporter,
  getAria2Version, pingAbdm, probeBitComet, probeIdm,
} from '../exports';
import type { ExportFile, RpcError } from '../exports';
import type { DirectLinks, DownloadOutcome, DownloadPlan, PublicRow, ReplyData, SelectionError, SettingsDirectoryUpdate } from '../shared/messages';
import type { Route } from '../shared/routes';
import { profile, safeUrl } from '../shared/routes';
import { boundTo, firstGroup, limits, nextGroup, resolveItems, stopBatch } from './batches';
import type { PageBinding } from './batches';
import { browserDownload, requiresDownloadHeaders } from './browser-download';
import { exportHeaders } from './export-headers';
import { browserFetch } from './http';
import { JobQueue } from './jobs';
import { pageDigest } from '../shared/identity';
import { Destinations } from './destination';
import { refreshFiles, withIdentity, projected } from './refresh';
import { refreshMetadata } from './job-store';
import { removeSession, writeSession } from './session';
import { createLogger } from './logger';
import { beginOAuth, completeOAuth, forgetOAuth } from './oauth';
import { cleanupTempFiles, expandSelection, isDownload, loadProjection, resolveProvider, selections } from './provider';
import { contentSender, oauthSender, uiSender } from './sender';
import { directoryTarget, InvalidIdmClientId, InvalidRpcEndpoint, invalidDirectoryPatch, object, probeProfile, rpcExporter, settingsKey, SettingsStore, validIdmClientId, validSecret } from './settings';
import type { RpcExporter, SecretUpdate, Settings } from './settings';
import { DebugTransport, NativeTransport, nativeHostName, pickDirectory, probeEngine } from './transport';
import type { Transport } from './transport';

const log = createLogger((entry) => console.warn('[LinkSwift]', entry));
const fetcher = browserFetch(chrome.declarativeNetRequest, chrome.runtime.id);
const prefs = new SettingsStore(chrome.storage.local, chrome.storage.session);
chrome.storage.onChanged?.addListener((changes) => {
  if (changes[settingsKey] || changes['linkswift.secret.debug']) prefs.invalidate();
});
const fail = (error: string): ReplyData => ({ ok: false, error });
const exportErrors: Record<RpcError, string> = {
  configuration: '导出失败：导出器配置无效。',
  timeout: '导出失败：连接超时。',
  network: '导出失败：无法连接到本地导出器。',
  http: '导出失败：导出器返回异常状态码。',
  malformed: '导出失败：导出器响应格式无效。',
  rejected: '导出失败：请求被导出器拒绝。',
};
type ResolvedRow = { id: string; result: Resolution; expires?: number; planVersion?: string };
const generations = new Map<number, symbol>();
const allocations = new Map<number, { key: string; destinations: Destinations }>();
type ResolvedEntry = PageBinding & { expires: number; result: Resolution; planVersion?: string; cleanupOnly?: boolean; discardAfter?: number };
type PendingCopy = { origin: string; href?: string; path?: string; tempSaved: TempSaved };
const resolved = new Map<string, ResolvedEntry>();
const tempActions = new Map<string, Promise<ReplyData>>();
const rowKey = (tab: number, id: string) => `linkswift.row.${tab}.${id}`;
const tempKey = (id: string) => 'linkswift.cleanup.' + id;

function publicRow(id: string, { file, error, requiredHeaders }: Resolution): PublicRow {
  return {
    id, name: file.name, error,
    relativePath: file.relativePath, requiredHeaders, tempSaved: file.tempSaved,
  };
}

function linkExpiry(result: Resolution) {
  const url = result.source && safeUrl(result.source.url);
  const signed = expirationMs(url?.searchParams.get('Expires') ?? url?.searchParams.get('expires'));
  return result.expiresAt && signed ? Math.min(result.expiresAt, signed) : result.expiresAt || signed;
}

function cacheUntil(result: Resolution) {
  const expiry = linkExpiry(result);
  return expiry ? expiry - 15_000 : Date.now() + 300_000;
}

async function clearRows(tab: number, valid = () => true) {
  if (!valid()) return;
  allocations.delete(tab);
  for (const [id, row] of resolved) if (row.tab === tab) resolved.delete(id);
  const session = chrome.storage.session;
  const names = session.getKeys ? await session.getKeys() : Object.keys(await session.get(null));
  const keys = names.filter((key) => key.startsWith(`linkswift.row.${tab}.`));
  if (valid() && keys.length) await removeSession(keys);
}

async function rememberRows(rows: ResolvedRow[], page: PageBinding, url: URL, planVersion?: string,
  commit?: (rows: PublicRow[]) => Record<string, unknown>, valid = () => true) {
  const session: Record<string, ResolvedEntry> = {};
  const copies: Record<string, PendingCopy> = {};
  await Promise.all(rows.map(async ({ result }) => { result.file = await withIdentity(result.file); }));
  for (const { id, result } of rows) {
    const { file, error } = result;
    if (!result.source && error !== 'SHARE_SAVE_REQUIRED' && !file.tempSaved) continue;
    if (file.tempSaved) copies[tempKey(id)] = { origin: url.origin, href: page.href, tempSaved: file.tempSaved };
    // Rebuild sources on wake without persisting download URLs, headers or cookies.
    const meta = refreshMetadata(file, true);
    session[rowKey(page.tab, id)] = { ...page, expires: 0, planVersion, discardAfter: Date.now() + 3_600_000,
      result: { file: { ...file, meta }, source: null, error } };
  }
  if (Object.keys(copies).length) await chrome.storage.local.set(copies);
  const publicRows = rows.map(({ id, result }) => publicRow(id, result));
  if (commit || Object.keys(session).length) await writeSession({ ...session, ...commit?.(publicRows) }, valid);
  for (const { id, result } of rows) {
    if (session[rowKey(page.tab, id)]) resolved.set(id, { ...page, expires: cacheUntil(result), result, planVersion });
  }
  return publicRows;
}

async function entriesFor(ids: string[], page: PageBinding) {
  const missing = ids.filter((id) => {
    const entry = resolved.get(id);
    return !entry || !boundTo(entry, page);
  }).map((id) => rowKey(page.tab, id));
  const stored = missing.length ? await chrome.storage.session.get(missing.length === 1 ? missing[0] : missing) : {};
  return ids.map((id) => {
    const entry = stored[rowKey(page.tab, id)] as ResolvedEntry | undefined ?? resolved.get(id);
    return entry && boundTo(entry, page) ? entry : undefined;
  });
}

async function pendingCopies(route: Route, page: PageBinding): Promise<PublicRow[]> {
  const rows: PublicRow[] = [];
  const session: Record<string, ResolvedEntry> = {};
  for (const [key, value] of Object.entries(await chrome.storage.local.get(null))) {
    if (!key.startsWith('linkswift.cleanup.')) continue;
    const id = key.slice('linkswift.cleanup.'.length);
    const { origin, path, href, tempSaved } = value as PendingCopy;
    if (!isUUID(id) || origin !== route.page.origin || (href ? href !== page.href : path !== route.page.pathname)) continue;
    const file = { id: tempSaved.fileId, name: tempSaved.name, size: null, tempSaved };
    const entry: ResolvedEntry = { ...page, expires: 0, result: { file, source: null }, cleanupOnly: true };
    session[rowKey(page.tab, id)] = entry;
    resolved.set(id, entry);
    rows.push({ id, name: tempSaved.name, tempSaved, cleanupOnly: true });
  }
  if (rows.length) await writeSession(session);
  return rows;
}

function event(event: Event) {
  void queue.event(event).catch(() => log('worker_error'));
}

const native = new NativeTransport(
  () => chrome.runtime.connectNative(nativeHostName),
  event,
  () => { if (currentTransport === native) queue.disconnected(); },
);

async function engineStatus(): Promise<ReplyData> {
  return { ok: true, engine: await probeEngine(native, chrome.runtime.id) };
}

let currentTransport: Transport = native;
let debugConfiguration = '';
let transportChange: Promise<Transport> = Promise.resolve(native);
let transportRevision = -1;
function transport(): Promise<Transport> {
  if (transportRevision === prefs.revision) return transportChange;
  const revision = transportRevision = prefs.revision;
  transportChange = transportChange.catch(() => native).then(async () => {
    const settings = await prefs.get();
    if (!settings.debug.enabled) {
      if (currentTransport !== native) {
        currentTransport.close();
        queue.disconnected();
        currentTransport = native;
        debugConfiguration = '';
      }
      return native;
    }
    const secret = await prefs.getSecret('debug');
    if (!secret) throw new Error('Debug token required');
    const configuration = JSON.stringify([settings.debug.origin, secret]);
    if (configuration !== debugConfiguration) {
      const connection = new DebugTransport(settings.debug.origin, secret, event, () => {
        if (currentTransport === connection) queue.disconnected();
      });
      currentTransport.close();
      queue.disconnected();
      currentTransport = connection;
      debugConfiguration = configuration;
    }
    return currentTransport;
  });
  void transportChange.catch(() => {
    if (transportRevision === revision) transportRevision = -1;
  });
  return transportChange;
}

const queue = new JobQueue(transport, async (route, tab, file) => {
  const [result] = await refreshFiles(route, tab, undefined, [file], fetcher);
  const expiry = result && linkExpiry(result);
  return result?.file.id === file.id && (!expiry || expiry > Date.now()) ? result.source : null;
});

async function downloadPlan() {
  const { settings, secret } = await prefs.downloadSettings();
  const plan = await chooseTarget(settings, secret);
  const config = rpcExporter(plan.target) ? [settings.rpc[plan.target], settings.forwardCredentials] :
    plan.target === 'engine' ? [settings.engine, settings.debug] : [];
  const bytes = new TextEncoder().encode(JSON.stringify([plan, config]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  plan.version = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
  return { settings, secret, plan };
}

async function chooseTarget(settings: Settings, secret?: string): Promise<DownloadPlan> {
  const mode = settings.downloadMode;
  if (mode !== 'auto') return { mode, target: mode };
  const external = settings.externalDownloader;
  if (external !== 'none' && (external !== 'idm' || validIdmClientId(secret))) {
    return { mode, target: external };
  }
  try {
    const engine = await probeEngine(await transport(), chrome.runtime.id);
    if (engine.connected) return { mode, target: 'engine' };
  } catch {
    // Misconfigured debug transport is also unavailable for automatic downloads.
  }
  return { mode, target: 'copy' };
}

async function chooseDirectory(message: Record<string, unknown>): Promise<ReplyData> {
  const target = message.persistTarget;
  if (target !== undefined && !directoryTarget(target)) return fail('目录设置位置无效。');
  let directory;
  try {
    let activeTransport: Transport = native;
    try {
      activeTransport = await transport();
    } catch {
      activeTransport = native;
    }
    directory = await pickDirectory(activeTransport, message.initialDir);
  } catch {
    return fail('无法打开系统目录选择器。请安装并注册 linkswift-host（org.linkswift.engine），或手动输入绝对路径。');
  }
  if (directory.path !== null && directoryTarget(target)) {
    const settings = await prefs.setDirectory(target, directory.path);
    const update: SettingsDirectoryUpdate = {
      type: 'settings.directory', target, path: directory.path, recentDirs: settings.recentDirs,
    };
    // Persistence is independent of the message channel back to the popup.
    void chrome.runtime.sendMessage(update).catch(() => undefined);
    return { ok: true, directory, settings };
  }
  return { ok: true, directory };
}

async function hasLoopbackPermission(endpoint: string) {
  if (profile !== 'live' || typeof chrome.permissions?.contains !== 'function') return true;
  try {
    const origin = new URL(endpoint).origin;
    return await chrome.permissions.contains({ origins: [origin + '/*'] });
  } catch {
    return false;
  }
}

async function testRpc(target: unknown, draftValue?: unknown): Promise<ReplyData> {
  if (!rpcExporter(target)) return fail('所选下载器无效。');
  const settings = await prefs.get();
  const draft = object(draftValue);
  const config = probeProfile(target, settings.rpc[target], draft);
  if (!config || (draft.secret !== undefined && !validSecret(draft.secret))) return fail('连接配置无效。请输入本地回环地址和有效密钥。');
  if (!await hasLoopbackPermission(config.endpoint)) {
    return fail('请先在扩展设置中保存或测试连接，以授予本地回环地址（127.0.0.1）访问权限。');
  }
  const secret = (validSecret(draft.secret) && draft.secret) || await prefs.getSecret(target);
  const base = { endpoint: config.endpoint, timeoutMs: 5000 };
  switch (target) {
    case 'aria2':
    case 'motrix': {
      const result = await getAria2Version({ ...base, token: secret }, fetcher);
      if (!result.ok) return fail(exportErrors[result.error]);
      const client = target === 'motrix' ? 'Motrix · Aria2' : 'Aria2';
      return { ok: true, connection: client + ' ' + result.value.version };
    }
    case 'abdm': {
      const result = await pingAbdm({ ...base, key: secret }, fetcher);
      return result.ok ? { ok: true, connection: 'ABDM 返回 pong' } : fail(exportErrors[result.error]);
    }
    case 'idm': {
      const result = await probeIdm({ ...base, clientId: secret ?? '' }, fetcher);
      return result.ok ? { ok: true, connection: 'IDM 本地接口可达' } : fail(exportErrors[result.error]);
    }
    case 'bitcomet': {
      const result = await probeBitComet({ ...base, username: config.username, password: secret }, fetcher);
      return result.ok ? { ok: true, connection: 'BitComet Web UI 可达' } : fail(exportErrors[result.error]);
    }
  }
}

let idmSession: { endpoint: string; clientId: string; send: ReturnType<typeof createIdmExporter> } | undefined;
function exportIdm(endpoint: string, clientId: string, file: ExportFile) {
  if (!idmSession || idmSession.endpoint !== endpoint || idmSession.clientId !== clientId) {
    idmSession = { endpoint, clientId, send: createIdmExporter({ endpoint, clientId }, fetcher) };
  }
  return idmSession.send(file);
}

const sensitiveParameters = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'sessiontoken', 'sharetoken',
  'authorization', 'stoken', 'securitytoken', 'xamzsecuritytoken', 'xosssecuritytoken', 'cookie',
]);
function containsCredentials(url: URL) {
  const fragment = new URLSearchParams(url.hash.slice(1));
  return [url.searchParams, fragment].some((params) =>
    [...params.keys()].some((key) => sensitiveParameters.has(key.toLowerCase().replace(/[-_]/g, ''))));
}

async function exportRow(entry: Resolution, route: Route, settings: Settings, exporter: RpcExporter | 'cli', secret?: string, confirmed = false): Promise<ReplyData> {
  if (!entry.source) return fail('请重新解析文件后再试。');
  const saveDir = exporter === 'idm' ? undefined :
    (exporter === 'cli' ? settings.engine.downloadDir : settings.rpc[exporter].directory);
  const file: ExportFile = {
    url: entry.source.url, name: entry.file.name, headers: exportHeaders(entry, settings.forwardCredentials),
    origin: exporter === 'idm' ? route.page.origin : undefined, size: entry.file.size ?? undefined,
    saveDir, relativePath: entry.file.relativePath,
  };
  if (exporter === 'cli') {
    if (!confirmed && (containsCredentials(new URL(file.url)) || file.headers?.cookie || file.headers?.authorization)) {
      return { ok: true, sensitive: true };
    }
    try {
      return { ok: true, copy: buildCliCommand(file, settings.cli.tool, settings.cli.shell) };
    } catch {
      return fail(exportErrors.configuration);
    }
  }
  const target = settings.rpc[exporter];
  if (!await hasLoopbackPermission(target.endpoint)) {
    return fail('请先在扩展设置中保存或测试连接，以授予本地回环地址（127.0.0.1）访问权限。');
  }
  const base = { endpoint: target.endpoint };
  const result = await {
    aria2: () => sendAria2({ ...base, token: secret }, file, fetcher),
    motrix: () => sendAria2({ ...base, token: secret }, file, fetcher),
    abdm: () => sendAbdm({ ...base, key: secret }, file, fetcher),
    idm: () => exportIdm(target.endpoint, secret ?? '', file),
    bitcomet: () => sendBitComet({ ...base, username: target.username, password: secret }, file, fetcher),
  }[exporter]();
  if (!result.ok) log('export_error', { provider: route.provider });
  return result.ok ? { ok: true } : fail(exportErrors[result.error]);
}

function directLinks(rows: ResolvedRow[], route: Route, confirmed = false): DirectLinks | undefined {
  const urls = rows.map(({ result }) => {
    const expiry = linkExpiry(result);
    return result.source && (!expiry || expiry > Date.now()) ? safeUrl(result.source.url) : null;
  });
  if (!urls.length || urls.some((url) => !url || !isDownload(route, url, profile === 'classroom'))) return;
  const requiresHeaders = rows.some(({ result }) => requiresDownloadHeaders(result));
  if (!confirmed && urls.some((url) => containsCredentials(url!))) return { sensitive: true, requiresHeaders };
  return { copy: urls.map((url) => url!.href).join('\n'), requiresHeaders };
}

const refreshError = '无法刷新直链，请重新解析文件。';

async function refreshRows(route: Route, page: PageBinding, rows: ResolvedRow[], failed: DownloadOutcome['failed']) {
  const stale = rows.filter(row => !row.result.source || (row.expires ?? 0) <= Date.now());
  const { size } = limits(route);
  const rejected = new Set<string>();
  async function refresh(group: ResolvedRow[]) {
    let fresh: Resolution[] = [];
    try {
      fresh = await refreshFiles(route, page.tab, page.document, group.map(row => row.result.file), fetcher);
    } catch {
      // A provider that throws for one item must not poison its siblings.
      if (group.length > 1) {
        const half = Math.floor(group.length / 2);
        await refresh(group.slice(0, half));
        await refresh(group.slice(half));
        return;
      }
    }
    for (const [i, row] of group.entries()) {
      const result = fresh[i];
      const expiry = result && linkExpiry(result);
      if (!result?.source || (expiry && expiry <= Date.now())) {
        failed.push({ id: row.id, error: refreshError });
        rejected.add(row.id);
        continue;
      }
      row.result = result;
      row.expires = cacheUntil(result);
      resolved.set(row.id, { ...page, expires: row.expires, result, planVersion: row.planVersion });
    }
  }
  for (let start = 0; start < stale.length; start += size) await refresh(stale.slice(start, start + size));
  return rows.filter(row => !rejected.has(row.id));
}

async function downloadRows(route: Route, page: PageBinding, rows: ResolvedRow[], force: boolean, incognito: boolean,
  allowDuplicate: boolean, config: Awaited<ReturnType<typeof downloadPlan>>, selectionId?: string): Promise<ReplyData> {
  const { settings, secret, plan } = config;
  const failed: DownloadOutcome['failed'] = [];
  const { tab } = page;
  const prepare = async (row: ResolvedRow) => {
    if ((row.expires ?? 0) > Date.now()) return row.result;
    const [fresh] = await refreshRows(route, page, [row], []);
    return fresh?.result;
  };
  if (force && settings.downloadMode !== 'browser') return fail('下载模式已更改，请重新发起下载。');
  const { target } = plan;
  const duplicates = new Set<string>();
  // Browser confirmation and clipboard output require the entire selection.
  if (target === 'browser' || target === 'copy') {
    rows = await refreshRows(route, page, rows, failed);
  }
  async function* dispatchGroups() {
    const { size } = limits(route);
    for (let offset = 0; offset < rows.length; offset += size) {
      const group = await refreshRows(route, page, rows.slice(offset, offset + size), failed);
      if (group.length) yield group;
    }
  }
  if (target === 'copy') {
    if (failed.length) return fail(failed[0].error);
    const links = directLinks(rows, route);
    return links ? { ok: true, download: { plan, failed, links } } : fail('直链地址无效。');
  }
  if (target === 'browser') {
    const reply = await browserDownload(route, rows, force, prepare);
    if (!reply.ok) {
      const { invalid, ...confirmation } = reply;
      failed.push(...invalid);
      const excluded = new Set(failed.map(row => row.id));
      const available = rows.filter(row => {
        if (excluded.has(row.id)) return false;
        const expiry = linkExpiry(row.result);
        if (!expiry || expiry > Date.now()) return true;
        failed.push({ id: row.id, error: refreshError });
        return false;
      });
      const links = directLinks(available, route);
      return { ...confirmation, failed, linkRowIds: links ? available.map(row => row.id) : [], links };
    }
    if (!failed.length && rows.length === 1 && reply.invalid.length) return fail(reply.invalid[0].error);
    failed.push(...reply.invalid);
    for (const id of reply.failedRowIds) failed.push({ id, error: '浏览器未能启动下载。' });
  } else if (target === 'engine') {
    const key = JSON.stringify([page.document, page.href, selectionId, plan.version]);
    const prior = allocations.get(tab);
    const destinations = selectionId && prior?.key === key ? prior.destinations : new Destinations();
    if (selectionId) allocations.set(tab, { key, destinations });
    const errors = {
      offline: '无法连接下载引擎，请检查扩展设置。',
      storage: '扩展无法保存任务，请检查浏览器存储空间后重试。',
      rejected: '下载引擎无法接收该任务，请检查文件名、保存目录或下载队列。',
      duplicate: '相同文件已在此目录的下载队列中。',
    };
    for await (const group of dispatchGroups()) {
      const submissions = await queue.submitMany(route, tab, group.map(row => ({
        id: row.id, file: row.result.file, source: row.result.source!,
        prepare: async () => (await prepare(row))?.source,
      })), settings.engine.downloadDir, incognito, allowDuplicate, destinations);
      for (const [index, submission] of submissions.entries()) {
        const { id } = group[index];
        if (submission === 'duplicate') duplicates.add(id);
        if (submission !== 'submitted') failed.push({ id, error: errors[submission] });
      }
    }
  } else {
    for await (const group of dispatchGroups()) {
      for (const row of group) {
        const { id } = row;
        try {
          const result = await prepare(row);
          if (!result) {
            failed.push({ id, error: refreshError });
            continue;
          }
          const reply = await exportRow(result, route, settings, target, secret);
          if (!reply.ok) failed.push({ id, error: reply.error });
        } catch {
          failed.push({ id, error: exportErrors.network });
        }
      }
    }
  }
  const failedIds = new Set(failed.map(({ id }) => id));
  const fallback = rows.filter(({ id }) => failedIds.has(id) && !duplicates.has(id));
  const links = fallback.length === failed.length ? directLinks(fallback, route) : undefined;
  return { ok: true, download: { plan, failed, links, ...(duplicates.size && { duplicateRowIds: [...duplicates] }) } };
}

async function fromPage(message: Record<string, unknown>, sender: chrome.runtime.MessageSender, route: Route): Promise<ReplyData> {
  const tab = sender.tab!.id!;
  if (message.type === 'open_settings') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html?tab=settings') });
    return { ok: true };
  }
  if (message.type === 'oauth.begin') {
    if (route.provider !== 'baidu' && route.provider !== 'mockdrive') {
      const login = profile === 'classroom' ? route.page : new URL('/', route.page);
      await chrome.tabs.create({ url: login.href });
      return { ok: true };
    }
    return await beginOAuth(route, (await prefs.get()).baiduClientId, { tab, document: sender.documentId })
      ? { ok: true } : fail('无法打开百度网盘授权页面。');
  }
  // Claim the generation before the first await, including the URL digest.
  if (message.type === 'resolve') generations.set(tab, Symbol(sender.documentId));
  const generation = generations.get(tab);
  const valid = () => generations.get(tab) === generation;
  const page = { tab, document: sender.documentId, href: await pageDigest(route.page.href) };
  if (message.type === 'pending_cleanup' && route.provider === 'aliyun' && route.mode === 'share') {
    return { ok: true, rows: await pendingCopies(route, page) };
  }
  if (message.type === 'resolve.next' || message.type === 'resolve.stop') {
    if (!isUUID(message.id)) return fail('批次无效。');
    if (message.type === 'resolve.stop') {
      await stopBatch(page, message.id);
      return { ok: true };
    }
    try {
      const result = await nextGroup(page, message.id, message.offset, items =>
        resolveItems(items, files => refreshFiles(route, tab, page.document, files, fetcher,
          route.mode === 'share' && (route.provider === 'uc' || route.provider === 'quark'))),
      (results, version, commit) => rememberRows(results.map(result => ({ id: crypto.randomUUID(), result })),
        page, route.page, version, commit, valid));
      return result && valid() ? { ok: true, ...result } : fail('解析已停止，请重新选择文件。');
    } catch {
      return { ok: false, retryable: valid(), error: '本批解析暂时失败，请重试当前批次。' };
    }
  }
  if (message.type === 'resolve') {
    if (!Array.isArray(message.files)) return fail('所选内容无效。');
    const overflow = '一次最多选择 256 项，请分批选择。';
    if (message.files.length > 256) return fail(overflow);
    const projection = await loadProjection(route, tab, sender.documentId, true);
    const raw = projection.files.length || projection.selectionCount ? projection.files : message.files;
    const selectionCount = projection.selectionCount || raw.length;
    if (projection.selectionOverflow || selectionCount > 256 || raw.length > 256) return fail(overflow);
    const selectionErrors: SelectionError[] = [];
    const selected = selections(raw, selectionErrors);
    for (const error of projection.selectionErrors ?? []) {
      if (!selectionErrors.some(item => item.index === error.index)) selectionErrors.push(error);
    }
    const selection = await Promise.all(selected.map(file => projected(route, projection, file)));
    if (!selection.length && !selectionErrors.length) return fail('请至少选择一个文件。');
    const expanded = selection.length ? await expandSelection(route, tab, projection, selection, fetcher) : [];
    const group = firstGroup(route, expanded);
    const response = await resolveItems(group.items, (files) => resolveProvider(route, tab, projection, files, fetcher));
    const { plan } = await downloadPlan();
    const obsolete = fail('页面或选区已更改，请使用最新解析结果。');
    if (!valid()) return obsolete;
    await clearRows(tab, valid);
    if (!valid()) return obsolete;
    const rows = await rememberRows(response.map(result => ({ id: crypto.randomUUID(), result })),
      page, route.page, plan.version, undefined, valid);
    for (const { index, field } of selectionErrors) {
      rows.splice(index, 0, { id: crypto.randomUUID(), name: '第 ' + (index + 1) + ' 项（' +
        (field === 'id' ? '文件标识无效' : '文件名无效') + '）', error: 'INVALID_SELECTION' });
    }
    const progress = await group.stage(page, plan.version, valid);
    return valid() ? { ok: true, rows, downloadPlan: plan, progress, selectionCount, selectionErrors } : obsolete;
  }

  if (message.type === 'download' || message.type === 'copy_direct' || message.type === 'copy_cli') {
    const ids = message.type === 'copy_cli' ? [message.rowId] : message.rowIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 10_000 || !ids.every(isUUID)) return fail('文件引用无效。');
    if (message.planVersion !== undefined && typeof message.planVersion !== 'string') return fail('下载计划无效。');
    if (message.selectionId !== undefined && !isUUID(message.selectionId)) return fail('选区标识无效。');
    const unique = [...new Set(ids)];
    const config = message.type === 'download' ? await downloadPlan() : undefined;
    const entries = await entriesFor(unique, page);
    const version = message.planVersion ?? entries[0]?.planVersion;
    if (config && version !== config.plan.version) {
      return { ok: false, error: '下载目标或设置已更改，请确认新目标后重试。', downloadPlan: config.plan };
    }
    if (ids.length > 1000 && config?.plan.target !== 'browser') return fail('文件引用无效。');
    const requested: ResolvedRow[] = [];
    for (const [index, id] of unique.entries()) {
      const entry = entries[index];
      if (!entry || entry.cleanupOnly || entry.result.error || tempActions.has(id)) return fail('请重新解析文件后再试。');
      requested.push({ id, result: entry.result, planVersion: entry.planVersion, expires: entry.expires });
    }
    if (config) {
      return downloadRows(route, page, requested, message.forceBrowserDownload === true,
        sender.tab?.incognito === true, message.allowDuplicate === true, config, message.selectionId);
    }
    const failed: DownloadOutcome['failed'] = [];
    const rows = await refreshRows(route, page, requested, failed);
    if (failed.length) return fail(refreshError);
    if (message.type === 'copy_cli') return exportRow(rows[0].result, route, await prefs.get(), 'cli', undefined, message.confirmed === true);
    const links = directLinks(rows, route, message.confirmed === true);
    return links ? { ok: true, links } : fail('直链地址无效。');
  }
  if (!isUUID(message.rowId)) return fail('文件引用无效。');
  const id = message.rowId;
  if (message.type === 'saveShareToDrive' || message.type === 'cleanup_temp_save') {
    if (route.provider !== 'aliyun' || route.mode !== 'share') return fail('该页面不支持转存操作。');
    if (tempActions.has(id)) return fail('该文件的转存操作正在进行。');
    const action = updateTempFile(message.type, id, page, route)
      .finally(() => tempActions.delete(id));
    tempActions.set(id, action);
    return action;
  }
  return fail('无效操作。');
}

async function updateTempFile(
  action: 'saveShareToDrive' | 'cleanup_temp_save', id: string, page: PageBinding, route: Route,
): Promise<ReplyData> {
  const [entry] = await entriesFor([id], page);
  if (action === 'cleanup_temp_save') {
    const key = tempKey(id);
    const saved = entry?.result.file.tempSaved;
    if (!saved) return fail('未找到可清理的转存副本。');
    try {
      const projection = await loadProjection(route, page.tab, page.document, false);
      await cleanupTempFiles(route, page.tab, projection, [saved], fetcher);
      await chrome.storage.local.remove(key);
      await removeSession(rowKey(page.tab, id));
      resolved.delete(id);
      return { ok: true };
    } catch {
      return fail('无法将转存副本移至回收站，请确认已登录后重试。');
    }
  }

  if (!entry ||
    (entry.result.error !== 'SHARE_SAVE_REQUIRED' && !(entry.result.error && entry.result.file.tempSaved))) {
    return fail('请重新解析分享文件后再试。');
  }
  const projection = await loadProjection(route, page.tab, page.document, false);
  const results = await resolveProvider(route, page.tab, projection, [entry.result.file], fetcher, {
    saveShareToDrive: true, refresh: true,
  });
  if (!results.length) return fail('未能解析转存文件。');
  const rows = await rememberRows(results.map((result, index) => ({
    id: index === 0 ? id : crypto.randomUUID(), result,
  })), page, route.page, entry.planVersion);
  return { ok: true, rows };
}

async function dispatch(value: unknown, sender: chrome.runtime.MessageSender): Promise<ReplyData> {
  const message = object(value);
  if (message.type === 'oauth.complete') {
    const url = oauthSender(sender, chrome.runtime.id);
    return url && await completeOAuth(sender.tab!.id!, url) ? { ok: true } : fail('授权校验失败，请重试。');
  }
  const route = contentSender(sender, chrome.runtime.id);
  if (route) return fromPage(message, sender, route);
  if (!uiSender(sender, chrome.runtime.id)) return fail('未识别的请求来源。');
  if (message.type === 'engine.probe') return engineStatus();
  if (message.type === 'queue') return { ok: true, jobs: await queue.list() };
  if (message.type === 'settings') return { ok: true, settings: await prefs.get() };
  if (message.type === 'pick_directory') return chooseDirectory(message);
  if (message.type === 'rpc.test') return testRpc(message.target, message.draft);
  if (message.type === 'settings.update') {
    if (invalidDirectoryPatch(message.patch)) return fail('请输入有效的绝对下载目录。');
    const updates = message.secrets ?? (message.secret === undefined ? [] : [message.secret]);
    if (!Array.isArray(updates)) return fail('连接密钥无效。');
    const secrets: SecretUpdate[] = [];
    for (const update of updates) {
      const { key, value } = object(update);
      if ((!rpcExporter(key) && key !== 'debug') || !validSecret(value) || secrets.some((item) => item.key === key)) {
        return fail('连接密钥无效。');
      }
      secrets.push({ key, value });
    }
    try {
      return { ok: true, settings: await prefs.update(message.patch, secrets) };
    } catch (error) {
      if (error instanceof InvalidIdmClientId || error instanceof InvalidRpcEndpoint) return fail(error.message);
      throw error;
    }
  }
  if (!isUUID(message.jobId)) return fail('无效的任务 ID。');
  if (message.type === 'chunks' && typeof message.from === 'number' && Number.isSafeInteger(message.from) && message.from >= 0) {
    const result = await queue.chunks(message.jobId, message.from);
    return result ? { ok: true, ...result } : fail('无法获取分片详情。');
  }
  if (message.type === 'control' && (message.action === 'pause' || message.action === 'cancel' || message.action === 'resume' ||
      message.action === 'resubmit' || message.action === 'remove')) {
    if (await queue.control(message.jobId, message.action)) return { ok: true };
    if (queue.problemFor(message.jobId) === 'storage') {
      return { ok: false, retryable: true, error: '任务状态保存失败，请检查扩展存储空间后重试。' };
    }
    return fail(queue.problemFor(message.jobId) === 'source'
      ? '请打开原网盘或分享页，确认已登录，再点击继续。' : '引擎无法更新该任务状态。');
  }
  return fail('无效操作。');
}

chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== 'linkswift.queue' || !port.sender || !uiSender(port.sender, chrome.runtime.id)) {
    port.disconnect();
    return;
  }
  let closed = false;
  let stop: (() => void) | undefined;
  const close = () => {
    closed = true;
    stop?.();
  };
  port.onDisconnect.addListener(close);
  void queue.watch((update) => {
    if (closed) return;
    try { port.postMessage(update); } catch { close(); }
  }).then((unwatch) => {
    if (closed) unwatch();
    else stop = unwatch;
  }).catch(() => port.disconnect());
});

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  void dispatch(message, sender).then(respond).catch(() => {
    if (queue.restoreError) {
      respond({ ok: false, retryable: true, restoreError: queue.restoreError, error: queue.restoreError });
      return;
    }
    log('worker_error');
    respond(fail('LinkSwift 无法完成该请求。'));
  });
  return true;
});

chrome.tabs.onRemoved.addListener((tab) => {
  generations.delete(tab);
  void Promise.all([
    forgetOAuth(tab), clearRows(tab, () => !generations.has(tab)),
  ]).catch(() => log('worker_error'));
});
