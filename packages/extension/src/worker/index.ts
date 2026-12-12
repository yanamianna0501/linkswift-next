import { isUUID } from '@linkswift/protocol';
import type { Event } from '@linkswift/protocol';
import type { Resolution, Selection, TempSaved } from '../adapters';
import { expirationMs } from '../adapters/common';
import {
  buildCliCommand, sendAbdm, sendAria2, sendBitComet, createIdmExporter,
  getAria2Version, pingAbdm, probeBitComet, probeIdm,
} from '../exports';
import type { ExportFile, RpcError } from '../exports';
import type { DirectLinks, DownloadOutcome, DownloadPlan, PublicRow, ReplyData, SettingsDirectoryUpdate } from '../shared/messages';
import type { Route } from '../shared/routes';
import { profile, safeUrl } from '../shared/routes';
import { boundTo, firstGroup, nextGroup, resolveItems, stopBatch } from './batches';
import type { PageBinding } from './batches';
import { browserDownload, requiresDownloadHeaders } from './browser-download';
import { exportHeaders } from './export-headers';
import { browserFetch } from './http';
import { JobQueue } from './jobs';
import { refreshMetadata } from './job-store';
import { createLogger } from './logger';
import { beginOAuth, completeOAuth, forgetOAuth } from './oauth';
import { cleanupTempFiles, expandSelection, isDownload, loadProjection, resolveProvider, selections } from './provider';
import { contentSender, oauthSender, uiSender } from './sender';
import { directoryTarget, InvalidIdmClientId, InvalidRpcEndpoint, invalidDirectoryPatch, object, probeProfile, rpcExporter, SettingsStore, validIdmClientId, validSecret } from './settings';
import type { RpcExporter, SecretUpdate, Settings } from './settings';
import { DebugTransport, NativeTransport, nativeHostName, pickDirectory, probeEngine } from './transport';
import type { Transport } from './transport';

const log = createLogger((entry) => console.warn('[LinkSwift]', entry));
const fetcher = browserFetch(chrome.declarativeNetRequest, chrome.runtime.id);
const prefs = new SettingsStore(chrome.storage.local, chrome.storage.session);
const fail = (error: string): ReplyData => ({ ok: false, error });
const exportErrors: Record<RpcError, string> = {
  configuration: '导出失败：导出器配置无效。',
  timeout: '导出失败：连接超时。',
  network: '导出失败：无法连接到本地导出器。',
  http: '导出失败：导出器返回异常状态码。',
  malformed: '导出失败：导出器响应格式无效。',
  rejected: '导出失败：请求被导出器拒绝。',
};
type ResolvedRow = { id: string; result: Resolution };
type ResolvedEntry = PageBinding & { expires: number; result: Resolution; planVersion?: string; cleanupOnly?: boolean };
type PendingCopy = { origin: string; path: string; tempSaved: TempSaved };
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

async function clearRows(tab: number) {
  for (const [id, row] of resolved) if (row.tab === tab) resolved.delete(id);
  const session = chrome.storage.session;
  const names = session.getKeys ? await session.getKeys() : Object.keys(await session.get(null));
  const keys = names.filter((key) => key.startsWith(`linkswift.row.${tab}.`));
  if (keys.length) await chrome.storage.session.remove(keys);
}

async function rememberRows(rows: ResolvedRow[], page: PageBinding, planVersion?: string) {
  const session: Record<string, ResolvedEntry> = {};
  const copies: Record<string, PendingCopy> = {};
  const url = new URL(page.href);
  for (const { id, result } of rows) {
    const { file, error } = result;
    if (!result.source && error !== 'SHARE_SAVE_REQUIRED' && !file.tempSaved) continue;
    if (file.tempSaved) copies[tempKey(id)] = { origin: url.origin, path: url.pathname, tempSaved: file.tempSaved };
    resolved.set(id, { ...page, expires: cacheUntil(result), result, planVersion });
    // Rebuild sources on wake without persisting download URLs, headers or cookies.
    session[rowKey(page.tab, id)] = { ...page, expires: 0, planVersion,
      result: { file: { ...file, meta: refreshMetadata(file) }, source: null, error } };
  }
  if (Object.keys(copies).length) await chrome.storage.local.set(copies);
  if (Object.keys(session).length) await chrome.storage.session.set(session);
  return rows.map(({ id, result }) => publicRow(id, result));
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
    const { origin, path, tempSaved } = value as PendingCopy;
    if (!isUUID(id) || origin !== route.page.origin || path !== route.page.pathname) continue;
    const file = { id: tempSaved.fileId, name: tempSaved.name, size: null, tempSaved };
    const entry: ResolvedEntry = { ...page, expires: 0, result: { file, source: null }, cleanupOnly: true };
    session[rowKey(page.tab, id)] = entry;
    resolved.set(id, entry);
    rows.push({ id, name: tempSaved.name, tempSaved, cleanupOnly: true });
  }
  if (rows.length) await chrome.storage.session.set(session);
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
function transport(): Promise<Transport> {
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
  return transportChange;
}

async function refreshFiles(route: Route, tab: number, document: string | undefined, files: Selection[]) {
  const share = route.mode === 'share' && (route.provider === 'uc' || route.provider === 'quark');
  const projection = await loadProjection(route, tab, document, files.some((file) => !file.tempSaved),
    share ? files.map((file) => file.id) : undefined);
  const fresh = new Map(selections(projection.files).map((file) => [file.id, file.meta]));
  if (share) {
    projection.share.pwd_id ??= files[0]?.meta?.pwd_id;
    files = files.map((file) => {
      const meta = fresh.get(file.id);
      return { ...file, meta: { ...file.meta, ...meta,
        stoken: meta?.stoken || projection.share.stoken || file.meta?.stoken,
        share_fid_token: meta?.share_fid_token ?? meta?.shareFidToken ?? file.meta?.share_fid_token ?? file.meta?.shareFidToken,
      } };
    });
  } else if (route.provider === '123pan') {
    files = files.map((file) => ({ ...file, meta: { ...file.meta, ...fresh.get(file.id) } }));
  }
  return resolveProvider(route, tab, projection, files, fetcher, { refresh: true });
}

const queue = new JobQueue(transport, async (route, tab, file) => {
  const [result] = await refreshFiles(route, tab, undefined, [file]);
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
  const urls = rows.map(({ result }) => result.source && safeUrl(result.source.url));
  if (!urls.length || urls.some((url) => !url || !isDownload(route, url, profile === 'classroom'))) return;
  const requiresHeaders = rows.some(({ result }) => requiresDownloadHeaders(result));
  if (!confirmed && urls.some((url) => containsCredentials(url!))) return { sensitive: true, requiresHeaders };
  return { copy: urls.map((url) => url!.href).join('\n'), requiresHeaders };
}

async function downloadRows(route: Route, tab: number, rows: ResolvedRow[], force: boolean, version: unknown, incognito: boolean): Promise<ReplyData> {
  const { settings, secret, plan } = await downloadPlan();
  if (version !== plan.version) {
    return { ok: false, error: '下载目标或设置已更改，请确认新目标后重试。', downloadPlan: plan };
  }
  if (force && settings.downloadMode !== 'browser') return fail('下载模式已更改，请重新发起下载。');
  const { target } = plan;
  const failed: DownloadOutcome['failed'] = [];
  if (target === 'copy') {
    const links = directLinks(rows, route);
    return links ? { ok: true, download: { plan, failed, links } } : fail('直链地址无效。');
  }
  if (target === 'browser') {
    const reply = await browserDownload(route, rows, force);
    if (!reply.ok) return { ...reply, links: directLinks(rows, route) };
    for (const id of reply.failedRowIds) failed.push({ id, error: '浏览器未能启动下载。' });
  } else {
    for (const { id, result } of rows) {
      if (target === 'engine') {
        const submission = await queue.submit(route, tab, id, result.file, result.source!, settings.engine.downloadDir, incognito)
          .catch(() => 'offline' as const);
        if (submission === 'submitted') continue;
        const errors = {
          offline: '无法连接下载引擎，请检查扩展设置。',
          storage: '扩展无法保存任务，请检查浏览器存储空间后重试。',
          rejected: '下载引擎无法接收该任务，请检查文件名、保存目录或下载队列。',
        };
        failed.push({ id, error: errors[submission] });
      } else {
        try {
          const reply = await exportRow(result, route, settings, target, secret);
          if (!reply.ok) failed.push({ id, error: reply.error });
        } catch {
          failed.push({ id, error: exportErrors.network });
        }
      }
    }
  }
  const failedIds = new Set(failed.map(({ id }) => id));
  return { ok: true, download: { plan, failed, links: directLinks(rows.filter(({ id }) => failedIds.has(id)), route) } };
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
  const page = { tab, document: sender.documentId, href: route.page.href.split('#', 1)[0] };
  if (message.type === 'pending_cleanup' && route.provider === 'aliyun' && route.mode === 'share') {
    return { ok: true, rows: await pendingCopies(route, page) };
  }
  if (message.type === 'resolve.next' || message.type === 'resolve.stop') {
    if (!isUUID(message.id)) return fail('批次无效。');
    if (message.type === 'resolve.stop') {
      await stopBatch(page, message.id);
      return { ok: true };
    }
    const result = await nextGroup(page, message.id, message.offset, async (items) => {
      // Page-provided URLs stay out of the batch cursor. Re-read them by file ID.
      const readLinks = ['mcloud', 'xunlei', 'guangya'].includes(route.provider);
      const projection = await loadProjection(route, tab, page.document, readLinks);
      const links = new Map(selections(projection.files).map((file) => [file.id, file.meta?.downloadUrl]));
      return resolveItems(items, (files) => {
        for (const file of files) {
          if (readLinks && links.has(file.id)) file.meta = { ...file.meta, downloadUrl: links.get(file.id) };
        }
        return resolveProvider(route, tab, projection, files, fetcher);
      });
    }, (results, version) => rememberRows(results.map((result) => ({ id: crypto.randomUUID(), result })), page, version));
    return result ? { ok: true, ...result } : fail('解析已停止，请重新选择文件。');
  }
  if (message.type === 'resolve') {
    if (!Array.isArray(message.files)) return fail('所选内容无效。');
    const overflow = '一次最多选择 256 项，请分批选择。';
    if (message.files.length > 256) return fail(overflow);
    const files = selections(message.files);
    const projection = await loadProjection(route, tab, sender.documentId, true);
    if (projection.selectionOverflow || projection.files.length > 256) return fail(overflow);
    const projected = selections(projection.files);
    const selection = projected.length ? projected : files;
    if (!selection.length) return fail('请至少选择一个文件。');
    if (route.mode === 'share' && (route.provider === 'uc' || route.provider === 'quark')) {
      for (const file of selection) {
        file.meta = { ...file.meta, pwd_id: projection.share.pwd_id, stoken: file.meta?.stoken || projection.share.stoken };
      }
    }
    const group = firstGroup(route, await expandSelection(route, tab, projection, selection, fetcher));
    const response = await resolveItems(group.items, (files) => resolveProvider(route, tab, projection, files, fetcher));
    const { plan } = await downloadPlan();
    await clearRows(tab);
    const rows = await rememberRows(response.map((result) => ({ id: crypto.randomUUID(), result })), page, plan.version);
    const progress = await group.stage(page, plan.version);
    return { ok: true, rows, downloadPlan: plan, progress };
  }

  if (message.type === 'download' || message.type === 'copy_direct' || message.type === 'copy_cli') {
    const ids = message.type === 'copy_cli' ? [message.rowId] : message.rowIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !ids.every(isUUID)) return fail('文件引用无效。');
    const rows: ResolvedRow[] = [];
    const stale: (ResolvedRow & { planVersion?: string })[] = [];
    if (message.planVersion !== undefined && typeof message.planVersion !== 'string') return fail('下载计划无效。');
    let version = message.planVersion;
    const unique = [...new Set(ids)];
    const entries = await entriesFor(unique, page);
    for (const [index, id] of unique.entries()) {
      const entry = entries[index];
      if (!entry || entry.cleanupOnly || entry.result.error || tempActions.has(id)) return fail('请重新解析文件后再试。');
      version ??= entry.planVersion;
      const row = { id, result: entry.result, planVersion: entry.planVersion };
      rows.push(row);
      if (!entry.result.source || entry.expires <= Date.now()) stale.push(row);
    }
    for (let start = 0; start < stale.length; start += 256) {
      const group = stale.slice(start, start + 256);
      const fresh = await refreshFiles(route, tab, page.document, group.map(({ result }) => result.file));
      for (const [index, row] of group.entries()) {
        const result = fresh[index];
        const expiry = result && linkExpiry(result);
        if (!result?.source || result.file.id !== row.result.file.id || (expiry && expiry <= Date.now())) {
          return fail('无法刷新直链，请重新解析文件。');
        }
        row.result = result;
        resolved.set(row.id, { ...page, expires: cacheUntil(result), result, planVersion: row.planVersion });
      }
    }
    if (message.type === 'copy_cli') return exportRow(rows[0].result, route, await prefs.get(), 'cli', undefined, message.confirmed === true);
    if (message.type === 'download') return downloadRows(route, tab, rows, message.forceBrowserDownload === true, version, sender.tab?.incognito === true);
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
      await chrome.storage.session.remove(rowKey(page.tab, id));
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
  })), page, entry.planVersion);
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
  if (message.type === 'control' && (message.action === 'pause' || message.action === 'cancel' || message.action === 'resume')) {
    if (await queue.control(message.jobId, message.action)) return { ok: true };
    return fail(queue.hasSourceProblem(message.jobId)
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
    log('worker_error');
    respond(fail('LinkSwift 无法完成该请求。'));
  });
  return true;
});

chrome.tabs.onRemoved.addListener((tab) => {
  void Promise.all([
    forgetOAuth(tab), clearRows(tab),
  ]).catch(() => log('worker_error'));
});
