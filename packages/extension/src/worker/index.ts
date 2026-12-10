import { isUUID } from '@linkswift/protocol';
import type { Event } from '@linkswift/protocol';
import type { Resolution, TempSaved } from '../adapters';
import {
  buildCliCommand, sendAbdm, sendAria2, sendBitComet, createIdmExporter,
  getAria2Version, pingAbdm, probeBitComet, probeIdm,
} from '../exports';
import type { ExportFile, RpcError } from '../exports';
import type { DirectLinks, DownloadOutcome, DownloadPlan, PublicRow, ReplyData, SettingsDirectoryUpdate } from '../shared/messages';
import type { Route } from '../shared/routes';
import { profile, safeUrl } from '../shared/routes';
import { browserDownload, requiresDownloadHeaders } from './browser-download';
import { exportHeaders } from './export-headers';
import { browserFetch } from './http';
import { JobQueue } from './jobs';
import { createLogger } from './logger';
import { beginOAuth, completeOAuth, forgetOAuth } from './oauth';
import { cleanupTempFiles, isDownload, loadProjection, resolveProvider, selections } from './provider';
import { contentSender, oauthSender, uiSender } from './sender';
import { directoryTarget, InvalidIdmClientId, invalidDirectoryPatch, object, probeProfile, rpcExporter, SettingsStore, validIdmClientId, validSecret } from './settings';
import type { RpcExporter, Settings } from './settings';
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
type PageBinding = { tab: number; document: string | undefined; href: string };
type ResolvedRow = { id: string; result: Resolution };
type ResolvedEntry = PageBinding & { expires: number; result: Resolution };
const resolved = new Map<string, ResolvedEntry>();
const tempActions = new Map<string, Promise<ReplyData>>();
const tempKey = (tab: number, id: string) => `linkswift.temp.${tab}.${id}`;

function boundTo(entry: PageBinding, page: PageBinding) {
  return entry.tab === page.tab && entry.document === page.document && entry.href === page.href;
}

function publicRow(id: string, { file, error, requiredHeaders }: Resolution): PublicRow {
  return {
    id, name: file.name, error,
    relativePath: file.relativePath, requiredHeaders, tempSaved: file.tempSaved,
  };
}

async function rememberRows(rows: ResolvedRow[], page: PageBinding) {
  const copies = Object.fromEntries(rows.flatMap(({ id, result }) => result.file.tempSaved
    ? [[tempKey(page.tab, id), { ...page, tempSaved: result.file.tempSaved }]] : []));
  for (const { id, result } of rows) {
    if (result.source || result.error === 'SHARE_SAVE_REQUIRED' || result.file.tempSaved) {
      resolved.set(id, { ...page, expires: Date.now() + 300_000, result });
    }
  }
  if (Object.keys(copies).length) await chrome.storage.session.set(copies).catch(() => log('worker_error'));
  return rows.map(({ id, result }) => publicRow(id, result));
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
      const connection = new DebugTransport(settings.debug.origin, secret, event);
      currentTransport.close();
      queue.disconnected();
      currentTransport = connection;
      debugConfiguration = configuration;
    }
    return currentTransport;
  });
  return transportChange;
}

const queue = new JobQueue(transport, async (route, tabId, file) => {
  const page = await loadProjection(route, tabId, undefined, !file.tempSaved);
  const projection = selections(page.files).find((candidate) => candidate.id === file.id);
  const [result] = await resolveProvider(route, tabId, page, [file.tempSaved ? file : projection ?? file], fetcher, { refresh: true });
  return result?.source ?? null;
});

async function downloadPlan(settings: Settings): Promise<DownloadPlan> {
  const mode = settings.downloadMode;
  if (mode !== 'auto') return { mode, target: mode };
  const external = settings.externalDownloader;
  if (external !== 'none' && (external !== 'idm' || validIdmClientId(await prefs.getSecret(external)))) {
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

async function exportRow(entry: Resolution, route: Route, settings: Settings, exporter: RpcExporter | 'cli'): Promise<ReplyData> {
  if (!entry.source) return fail('请重新解析文件后再试。');
  const saveDir = exporter === 'idm' ? undefined :
    (exporter === 'cli' ? settings.engine.downloadDir : settings.rpc[exporter].directory);
  const file: ExportFile = {
    url: entry.source.url, name: entry.file.name, headers: exportHeaders(entry, settings.forwardCredentials),
    origin: exporter === 'idm' ? route.page.origin : undefined, size: entry.file.size ?? undefined,
    saveDir, relativePath: entry.file.relativePath,
  };
  if (exporter === 'cli') {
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
  const secret = await prefs.getSecret(exporter);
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

function directLinks(rows: ResolvedRow[], route: Route): DirectLinks | undefined {
  const urls = rows.map(({ result }) => result.source && safeUrl(result.source.url));
  if (!urls.length || urls.some((url) => !url || !isDownload(route, url, profile === 'classroom'))) return;
  return { copy: urls.map((url) => url!.href).join('\n'), requiresHeaders: rows.some(({ result }) => requiresDownloadHeaders(result)) };
}

async function downloadRows(route: Route, tab: number, rows: ResolvedRow[], force: boolean): Promise<ReplyData> {
  const settings = await prefs.get();
  if (force && settings.downloadMode !== 'browser') return fail('下载模式已更改，请重新发起下载。');
  const plan = await downloadPlan(settings);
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
        let submission;
        try {
          submission = await queue.submit(route, tab, id, result.file, result.source!, settings.engine.downloadDir);
        } catch {
          submission = 'offline';
        }
        if (submission === 'submitted') continue;
        const error = submission === 'offline'
          ? '无法连接下载引擎，请检查扩展设置。'
          : '下载引擎无法接收该任务，请检查文件名、保存目录或下载队列。';
        failed.push({ id, error });
      } else {
        const reply = await exportRow(result, route, settings, target);
        if (!reply.ok) failed.push({ id, error: reply.error });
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
    return await beginOAuth(route, (await prefs.get()).baiduClientId)
      ? { ok: true } : fail('无法打开百度网盘授权页面。');
  }
  const page = { tab, document: sender.documentId, href: route.page.href.split('#', 1)[0] };
  if (message.type === 'resolve') {
    if (!Array.isArray(message.files)) return fail('所选内容无效。');
    const files = selections(message.files);
    const projection = await loadProjection(route, tab, sender.documentId, !files.length || profile === 'classroom');
    const projected = selections(projection.files);
    const selection = projected.length ? projected : files;
    if (!selection.length) return fail('请至少选择一个文件。');
    const response = await resolveProvider(route, tab, projection, selection, fetcher);
    for (const [id, entry] of resolved) {
      if (entry.expires <= Date.now() || boundTo(entry, page)) resolved.delete(id);
    }
    const rows = await rememberRows(response.map((result) => ({ id: crypto.randomUUID(), result })), page);
    return { ok: true, rows, ...(rows.length > 1 ? { downloadPlan: await downloadPlan(await prefs.get()) } : {}) };
  }

  function findEntry(id: string) {
    const entry = resolved.get(id);
    return entry && boundTo(entry, page) && entry.expires > Date.now() &&
      entry.result.source && !tempActions.has(id) ? entry.result : undefined;
  }

  if (message.type === 'download' || message.type === 'copy_direct') {
    const ids = message.rowIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !ids.every(isUUID)) return fail('文件引用无效。');
    const rows: ResolvedRow[] = [];
    for (const id of new Set(ids)) {
      const result = findEntry(id);
      if (!result) return fail('请重新解析文件后再试。');
      rows.push({ id, result });
    }
    if (message.type === 'download') return downloadRows(route, tab, rows, message.forceBrowserDownload === true);
    const links = directLinks(rows, route);
    return links ? { ok: true, links } : fail('直链地址无效。');
  }
  if (!isUUID(message.rowId)) return fail('文件引用无效。');
  const id = message.rowId;
  if (message.type === 'saveShareToDrive' || message.type === 'cleanup_temp_save') {
    if (route.provider !== 'aliyun' || route.mode !== 'share') return fail('该页面不支持转存操作。');
    if (tempActions.has(id)) return fail('该文件的转存操作正在进行。');
    const action = updateTempFile(message.type, id, page, route, resolved.get(id))
      .finally(() => tempActions.delete(id));
    tempActions.set(id, action);
    return action;
  }
  if (message.type === 'copy_cli') {
    const result = findEntry(id);
    return result ? exportRow(result, route, await prefs.get(), 'cli') : fail('请重新解析文件后再试。');
  }
  return fail('无效操作。');
}

async function updateTempFile(
  action: 'saveShareToDrive' | 'cleanup_temp_save', id: string, page: PageBinding, route: Route, entry?: ResolvedEntry,
): Promise<ReplyData> {
  if (action === 'cleanup_temp_save') {
    const key = tempKey(page.tab, id);
    const stored = (await chrome.storage.session.get(key))[key] as (PageBinding & { tempSaved: TempSaved }) | undefined;
    const saved = entry && boundTo(entry, page) ? entry.result.file.tempSaved :
      stored && boundTo(stored, page) ? stored.tempSaved : undefined;
    if (!saved) return fail('未找到可清理的转存副本。');
    try {
      const projection = await loadProjection(route, page.tab, page.document, false);
      await cleanupTempFiles(route, page.tab, projection, [saved], fetcher);
      await chrome.storage.session.remove(key);
      resolved.delete(id);
      return { ok: true };
    } catch {
      return fail('无法将转存副本移至回收站，请确认已登录后重试。');
    }
  }

  if (!entry || !boundTo(entry, page) || entry.expires <= Date.now() ||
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
  })), page);
  return { ok: true, rows, ...(rows.length > 1 ? { downloadPlan: await downloadPlan(await prefs.get()) } : {}) };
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
    let secret: { key: RpcExporter | 'debug'; value: string } | undefined;
    if (message.secret !== undefined) {
      const { key, value } = object(message.secret);
      if ((!rpcExporter(key) && key !== 'debug') || !validSecret(value)) return fail('连接密钥无效。');
      secret = { key, value };
    }
    try {
      return { ok: true, settings: await prefs.update(message.patch, secret) };
    } catch (error) {
      if (error instanceof InvalidIdmClientId) return fail(error.message);
      throw error;
    }
  }
  if (!isUUID(message.jobId)) return fail('无效的任务 ID。');
  if (message.type === 'chunks' && typeof message.from === 'number' && Number.isSafeInteger(message.from) && message.from >= 0) {
    const result = await queue.chunks(message.jobId, message.from);
    return result ? { ok: true, ...result } : fail('无法获取分片详情。');
  }
  if (message.type === 'control' && (message.action === 'pause' || message.action === 'cancel' || message.action === 'resume')) {
    return await queue.control(message.jobId, message.action) ? { ok: true } : fail('引擎无法更新该任务状态。');
  }
  return fail('无效操作。');
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  void dispatch(message, sender).then(respond).catch(() => {
    log('worker_error');
    respond(fail('LinkSwift 无法完成该请求。'));
  });
  return true;
});

chrome.tabs.onRemoved.addListener((tab) => {
  for (const [id, item] of resolved) if (item.tab === tab) resolved.delete(id);
  void Promise.all([
    forgetOAuth(tab),
    chrome.storage.session.get(null).then((data) => chrome.storage.session.remove(
      Object.keys(data).filter((key) => key.startsWith(`linkswift.temp.${tab}.`)),
    )),
  ]).catch(() => log('worker_error'));
});
