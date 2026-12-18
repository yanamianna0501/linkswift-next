import { expandFolders } from './folders'
import type { ExpansionCursor, Folder } from './types'
import { identifier, owner } from '../shared/identity'
import { isSha256 } from '@linkswift/protocol'
import {
  AdapterError, authHeader, downloadUrl, expectedHash, expirationMs, failure, hasAsciiWhitespaceOrControl,
  id, isShare, parseRecord, pathSegment, post, providerRequest, record, resolveEach, shareId, str, success, transientHttpError, uint,
} from './common'
import type { Adapter, AdapterContext, Selection, TempSaved } from './types'

const canary = 'client=windows,app=adrive,version=v6.0.0'
const saveFolder = 'LinkSwift转存' as const
const maxDepth = 16
const maxEntries = 512
const maxPages = 256
const blockedCodes = new Set(['forbidden', 'sharelinkdownloadnotallowed', 'filesharenotallowed', 'riskcontrol'])

interface CachedLink { url: string; expires: number }
type Params = Record<string, unknown>

function apiBase(page: URL) {
  if (page.protocol === 'http:' && page.hostname === '127.0.0.1') return page.origin + '/replay/aliyun'
  return page.hostname === 'aliyundrive.com' || page.hostname === 'www.aliyundrive.com'
    ? 'https://api.aliyundrive.com' : 'https://api.alipan.com'
}

function tokenValue(value: unknown) {
  const token = str(value)
  return token && !hasAsciiWhitespaceOrControl(token) ? token : undefined
}

function credentials(ctx: AdapterContext) {
  const token = parseRecord(ctx.storage?.token)
  const now = ctx.now ?? Date.now
  const expiry = expirationMs(token.expire_time ?? token.expires_at)
  const authorization = authHeader(token)
  if (!authorization || (expiry && expiry <= now())) throw new AdapterError('AUTH_REQUIRED')
  return { authorization, token }
}

class AliyunApiError extends AdapterError {
  constructor(readonly status: number, readonly providerCode: string, code: AdapterError['code']) {
    super(code)
  }
}

async function aliyunRequest(ctx: AdapterContext, authorization: string, path: string, body: Params, shareToken?: string) {
  const page = new URL(ctx.page)
  page.hash = ''
  const response = await providerRequest(ctx, new URL(apiBase(page) + path), post(body, {
    Authorization: authorization,
    'X-Canary': canary,
    Origin: page.origin,
    Referer: shareToken ? page.href : page.origin + '/',
    ...(shareToken ? { 'x-share-token': shareToken } : {}),
  }))
  const transient = transientHttpError(response)
  if (transient) throw transient
  const result = record(await response.json().catch(() => {
    if (response.ok) throw new AdapterError('PROVIDER_ERROR', true)
    return null
  }))
  const code = (str(result.code) ?? str(result.error_code) ?? str(result.error) ?? '').toLowerCase()
  if (response.ok && (!code || code === 'success')) {
    if (!Object.keys(result).length || result.success === false || result.error || result.error_code ||
        (result.code !== undefined && code !== 'success' && result.code !== 0) ||
        (path === '/v2/recyclebin/trash' && (id(result.file_id) !== body.file_id || id(result.drive_id) !== body.drive_id))) {
      throw new AdapterError('PROVIDER_ERROR')
    }
    return result
  }
  const reason = code + ' ' + (str(result.message) ?? '')
  const auth = response.status === 401 || /unauthenticated|unauthorized|invalid.?credentials/i.test(reason) ||
    /(?:token|auth).*(?:missing|invalid|expired|empty|not.?found|denied|mismatch)|(?:missing|invalid|expired|empty).*(?:token|auth)/i.test(reason)
  const directShare = path === '/v2/file/get_share_link_download_url'
  throw new AliyunApiError(response.status, code, auth ? 'AUTH_REQUIRED' :
    directShare && (response.status === 403 || blockedCodes.has(code)) ? 'SHARE_SAVE_REQUIRED' :
      response.status === 404 ? 'NOT_FOUND' : 'PROVIDER_ERROR')
}

type RequestApi = (path: string, body: Params, shareToken?: string) => Promise<Params>
type Share = { shareId: string; token: string }
type ListBudget = { pages: number; entries: number }

async function listPage(request: RequestApi, folder: Folder, driveId: string | undefined, budget: ListBudget, share?: Share) {
  const markers = folder.markers ?? []
  const marker = markers.at(-1)
  const result = await request(share ? '/adrive/v2/file/list_by_share' : '/adrive/v3/file/list', {
    parent_file_id: folder.id, limit: 100, ...(marker ? { marker } : {}),
    ...(share ? { share_id: share.shareId } : { drive_id: driveId }),
  }, share?.token)
  if (!Array.isArray(result.items)) throw new AdapterError('PROVIDER_ERROR')
  budget.entries += result.items.length
  if (budget.entries > maxEntries) throw new AdapterError('QUOTA')
  const next = str(result.next_marker)
  if (next && (next.length > 4096 || markers.includes(next))) throw new AdapterError('PROVIDER_ERROR')
  if (next) folder.markers = [...markers, next]
  return { items: result.items.map(record), more: !!next }
}

async function* children(request: RequestApi, parent: string, driveId: string, budget: ListBudget) {
  const folder = { id: parent, path: '', depth: 1 }
  while (true) {
    if (++budget.pages > maxPages) throw new AdapterError('QUOTA')
    const { items, more } = await listPage(request, folder, driveId, budget)
    yield* items
    if (!more) return
  }
}

export function pageDrive(page: URL, token: Params) {
  const routeDrive = (page.pathname + '/' + page.hash.slice(1))
    .match(/(?:^|\/)(backup|resource)(?:\/|$)/)?.[1]
  return identifier(token[(routeDrive ?? 'default') + '_drive_id'])
}

function personalDrive(file: Selection, ctx: AdapterContext, token: Params) {
  return owner(file.meta).driveId ?? identifier(ctx.share?.driveId) ?? pageDrive(ctx.page, token)
}

function saveToDrive(request: RequestApi, driveId: string, share: Share) {
  const folders = new Map<string, Promise<string>>()
  function ensureFolder(parent: string, name: string) {
    const key = JSON.stringify([parent, name])
    const existing = folders.get(key)
    if (existing) return existing
    const pending = (async () => {
      try {
        const created = await request('/adrive/v2/file/createWithFolders', {
          drive_id: driveId, parent_file_id: parent, name, type: 'folder', check_name_mode: 'refuse',
        })
        const fileId = id(created.file_id)
        if (fileId && created.exist !== true && (created.type === undefined || created.type === 'folder')) return fileId
      } catch (error) {
        if (!(error instanceof AliyunApiError) ||
          (error.status !== 409 && !/alreadyexist|nameconflict/.test(error.providerCode))) throw error
      }
      for await (const item of children(request, parent, driveId, { pages: 0, entries: 0 })) {
        const fileId = id(item.file_id)
        if (item.name === name && item.type === 'folder' && fileId) return fileId
      }
      throw new AdapterError('PROVIDER_ERROR')
    })().catch((error: unknown) => {
      folders.delete(key)
      throw error
    })
    folders.set(key, pending)
    return pending
  }
  return async (file: Selection): Promise<TempSaved> => {
    let parent = await ensureFolder('root', saveFolder)
    for (const segment of file.relativePath?.split('/') ?? []) {
      parent = await ensureFolder(parent, pathSegment(segment))
    }
    const copied = await request('/adrive/v2/file/copy', {
      share_id: share.shareId, file_id: file.id, to_drive_id: driveId, to_parent_file_id: parent, auto_rename: true,
    }, share.token)
    const fileId = id(copied.file_id)
    if (!fileId || fileId === file.id) throw new AdapterError('PROVIDER_ERROR')
    return { driveId, fileId, name: str(copied.name) ?? file.name, folderName: saveFolder }
  }
}

function connection(ctx: AdapterContext) {
  const { authorization, token } = credentials(ctx)
  const request: RequestApi = (path, body, shareToken) => aliyunRequest(ctx, authorization, path, body, shareToken)
  const shareMode = isShare(ctx)
  const shareKey = shareId(ctx)
  const shareToken = tokenValue(ctx.share?.shareToken)
  const shareExpiry = expirationMs(ctx.share?.shareTokenExpiry)
  const now = ctx.now ?? Date.now
  const share = shareKey && shareToken && (ctx.share?.shareTokenExpiry == null || shareExpiry > now())
    ? { shareId: shareKey, token: shareToken } : undefined
  return { request, token, authorization, share, shareKey, shareMode, now }
}

function expandPage(files: Selection[], ctx: AdapterContext, api: ReturnType<typeof connection>,
  cursor?: ExpansionCursor, limit?: number | 'all') {
  const { request, token, share, shareKey, shareMode } = api
  return expandFolders(files, {
    prepare(file) {
      const driveId = shareMode ? undefined : personalDrive(file, ctx, token)
      if (!file.tempSaved && (shareMode ? !share : !driveId)) {
        throw new AdapterError(shareMode && shareKey ? 'AUTH_REQUIRED' : 'INVALID_SELECTION')
      }
      return driveId ? { ...file, meta: { ...file.meta, driveId } } : file
    },
    root: file => file.id,
    async page(root, folder, state, seen) {
      const driveId = owner(root.meta).driveId
      const { items, more } = await listPage(request, folder, driveId, state, shareMode ? share : undefined)
      const files: Selection[] = []
      for (const item of items) {
        const fileId = id(item.file_id ?? item.fileId)
        const name = str(item.name ?? item.file_name ?? item.fileName)
        if (!fileId || !name || seen.has(fileId)) continue
        seen.add(fileId)
        if (item.type === 'folder' || item.isFolder === true) {
          if (folder.depth >= maxDepth) throw new AdapterError('QUOTA')
          state.pending.push({ id: fileId, path: folder.path + '/' + pathSegment(name), depth: folder.depth + 1 })
          continue
        }
        const algorithm = str(item.content_hash_name)?.toLowerCase()
        const hash = algorithm === 'sha1' || algorithm === 'sha256' ? expectedHash(algorithm, item.content_hash).expectedHash : undefined
        const sha256 = isSha256(item.sha256) ? item.sha256 : null
        files.push({
          id: fileId, name, size: uint(item.size), relativePath: folder.path, sha256,
          ...(hash && (hash.algorithm !== 'sha256' || !sha256 || hash.value === sha256) && { expectedHash: hash }),
          meta: { ...owner(root.meta), ...(shareMode ? { shareId: share?.shareId } : { driveId }) },
        })
      }
      return { files, more }
    },
  }, cursor, limit)
}

async function expand(files: Selection[], ctx: AdapterContext, api: ReturnType<typeof connection>) {
  return (await expandPage(files, ctx, api, undefined, 'all')).items
}

export function createAliyunAdapter(): Adapter {
  const cache = new Map<string, CachedLink>()
  return {
    capabilities: { share: true, refresh: true },
    async expandPage(files, ctx, cursor) {
      try { return await expandPage(files, ctx, connection(ctx), cursor) }
      catch (error) {
        if (cursor) throw error
        return { items: files.map(file => failure(file, error)) }
      }
    },
    async expand(files, ctx) {
      try { return await expand(files, ctx, connection(ctx)) }
      catch (error) { return files.map(file => failure(file, error)) }
    },
    async resolve(files, ctx) {
      try {
        const api = connection(ctx)
        const { request, token, authorization, share, shareMode, now } = api
        let save: Promise<ReturnType<typeof saveToDrive>> | undefined
        const saveFile = (file: Selection, shared: Share) => {
          save ??= (async () => {
            const driveId = id(token.default_drive_id) ?? id((await request('/v2/user/get', {})).default_drive_id)
            if (!driveId) throw new AdapterError('INVALID_SELECTION')
            return saveToDrive(request, driveId, shared)
          })()
          return save.then(transfer => transfer(file))
        }

        for (const [key, link] of cache) {
          if (link.expires <= now()) cache.delete(key)
        }
        async function download(file: Selection, driveId?: string, shared?: Share) {
          const fileId = file.tempSaved?.fileId ?? file.id
          const key = JSON.stringify([apiBase(ctx.page), authorization, driveId, shared?.shareId, shared?.token, fileId])
          const cached = cache.get(key)
          const headers: [['referer', string]] = [['referer', ctx.page.origin + '/']]
          if (!ctx.refresh && cached && cached.expires > now()) return { ...success(file, new URL(cached.url), headers), expiresAt: cached.expires }
          if (ctx.refresh) cache.delete(key)
          const response = shared
            ? await request('/v2/file/get_share_link_download_url', { share_id: shared.shareId, file_id: fileId }, shared.token)
            : await request('/v2/file/get_download_url', { drive_id: driveId, file_id: fileId })
          if ((response.file_id !== undefined && id(response.file_id) !== fileId) ||
            (driveId && response.drive_id !== undefined && id(response.drive_id) !== driveId) ||
            (shared && response.share_id !== undefined && id(response.share_id) !== shared.shareId)) {
            throw new AdapterError('PROVIDER_ERROR')
          }
          const url = downloadUrl(response.url ?? response.download_url)
          if (!url) throw new AdapterError('PROVIDER_ERROR')
          const expires = expirationMs(response.expiration ?? response.expires_at ?? response.expiresAtMs)
          if (expires > now()) cache.set(key, { url: url.href, expires })
          return { ...success(file, url, headers), expiresAt: expires || undefined }
        }

        const queue = await expand(files, ctx, api)
        const results = await resolveEach(queue.filter((item): item is Selection => !('source' in item)), async file => {
          if (file.tempSaved) return download(file, file.tempSaved.driveId)
          if (!shareMode) return download(file, personalDrive(file, ctx, token))
          if (!share) return failure(file, 'AUTH_REQUIRED')
          try {
            return await download(file, undefined, share)
          } catch (error) {
            if (!(error instanceof AdapterError) || error.code !== 'SHARE_SAVE_REQUIRED' || !ctx.saveShareToDrive) throw error
          }
          const saved = { ...file, tempSaved: await saveFile(file, share) }
          try { return await download(saved, saved.tempSaved.driveId) }
          catch (error) { return failure(saved, error) }
        }, 3, 1000)
        let offset = 0
        return queue.map((item) => 'source' in item ? item : results[offset++]!)
      } catch (error) {
        return files.map(file => failure(file, error))
      }
    },
    async cleanupTempFiles(files, ctx) {
      const { authorization } = credentials(ctx)
      for (const { driveId, fileId } of files) {
        try {
          await aliyunRequest(ctx, authorization, '/v2/recyclebin/trash', { drive_id: driveId, file_id: fileId })
        } catch (error) {
          if (!(error instanceof AliyunApiError) || (error.status !== 404 || error.providerCode !== 'filenotfound')) throw error
        }
        cache.delete(JSON.stringify([apiBase(ctx.page), authorization, driveId, undefined, undefined, fileId]))
      }
    },
  }
}

export const aliyun = createAliyunAdapter()
