import { expandFolders } from './folders'
import type { Expansion, ExpansionCursor } from './types'
import { owner } from '../shared/identity'
import {
  AdapterError, cookieHeader, downloadUrl, expectedHash, failAll, failure, hasAsciiWhitespaceOrControl, id, isShare, pathSegment,
  providerRequest, readJsonResponse, record, records, resolveEach, str, success, uint, urlWith,
} from './common'
import type { Adapter, AdapterContext, Resolution, Selection } from './common'

const base = 'https://pan.baidu.com'
const oauth = 'https://openapi.baidu.com/oauth/2.0'
const oobCallback = oauth + '/login_success'
const client = 'omiOnr2tYnN9vSyDErcVFWpPU2mZA7YO'
const userAgent = 'pan.baidu.com'
const requestHeaders = { 'User-Agent': userAgent }
const shareQuery = { channel: 'chunlei', web: '1', app_id: '250528', clienttype: '0' }

export function buildBaiduOAuthUrl(state: string, clientId = client, redirectUri = 'oob'): URL {
  if (!state || !clientId) throw new AdapterError('INVALID_SELECTION')
  return urlWith(oauth + '/authorize', {
    response_type: 'token', scope: 'basic,netdisk', client_id: clientId, redirect_uri: redirectUri,
    confirm_login: '0', state,
  })
}

export function readBaiduOAuthCallback(callback: string | URL, expectedState: string, redirectUri = 'oob'): string {
  const url = downloadUrl(callback.toString())
  const target = downloadUrl(redirectUri === 'oob' ? oobCallback : redirectUri)
  if (!url || !target || url.origin !== target.origin || url.pathname !== target.pathname || !expectedState) {
    throw new AdapterError('AUTH_REQUIRED')
  }
  const received = new URL(callback)
  const query = new URLSearchParams(received.hash.slice(1))
  if (query.getAll('state').length !== 1 || query.get('state') !== expectedState || query.has('error')) {
    throw new AdapterError('AUTH_REQUIRED')
  }
  const token = query.get('access_token')
  if (!token || query.getAll('access_token').length !== 1 || hasAsciiWhitespaceOrControl(token)) {
    throw new AdapterError('AUTH_REQUIRED')
  }
  return token
}

function providerError(response: Record<string, unknown>): AdapterError {
  return new AdapterError(['9019', '110', '111'].includes(String(response.errno)) ? 'AUTH_REQUIRED' : 'PROVIDER_ERROR')
}

async function json(ctx: AdapterContext, url: URL, init?: RequestInit) {
  return readJsonResponse(await providerRequest(ctx, url, init), async response => {
    const raw = await response.text()
    // Match other JSON strings as whole tokens so their contents stay untouched.
    return JSON.parse(raw.replace(/("fs_id"\s*:\s*)(-?[1-9]\d{15,})(?=\s*[,}])|"(?:[^"\\]|\\.)*"/g,
      (match, field?: string, digits?: string) => digits && !Number.isSafeInteger(Number(digits))
        ? field + JSON.stringify(digits) : match))
  })
}

function idList(files: Selection[]): string {
  // Emit decimal fs_ids directly so those above Number.MAX_SAFE_INTEGER keep every digit.
  return '[' + files.map(({ id: fileId }) => /^(0|[1-9]\d*)$/.test(fileId) ? fileId : JSON.stringify(fileId)).join(',') + ']'
}

function encodeBase64(value: string): string {
  return btoa(Array.from(new TextEncoder().encode(value), byte => String.fromCharCode(byte)).join(''))
}

async function baiduDownload(file: Selection, value: unknown, token: string, ctx: AdapterContext): Promise<Resolution> {
  const url = downloadUrl(value)
  if (!url) return failure(file, 'NOT_FOUND')
  const knownDomain = /(?:^|\.)(?:baidu\.com|baidupcs\.com)$/.test(url.hostname)
  const sameReplayOrigin = ctx.page.hostname === '127.0.0.1' && url.origin === ctx.page.origin
  if ((!knownDomain || url.protocol !== 'https:' || url.port) && !sameReplayOrigin) return failure(file, 'PROVIDER_ERROR')
  url.searchParams.set('access_token', token)
  const cookies = isShare(ctx) ? await ctx.cookies?.(url) ?? [] : []
  return success(file, url, [['user-agent', userAgent]], cookies)
}

async function expandPage(files: Selection[], ctx: AdapterContext, cursor?: ExpansionCursor, limit?: number | 'all'): Promise<Expansion> {
  const token = str(ctx.storage?.baidu_access_token)
  if (!token || isShare(ctx)) {
    if (cursor) throw new AdapterError('AUTH_REQUIRED')
    return { items: files }
  }
  return expandFolders(files, {
    prepare: file => file,
    root(file) {
      const path = str(file.meta?.path)
      if (!path?.startsWith('/')) throw new AdapterError('INVALID_SELECTION')
      return path
    },
    async page(root, folder, state, seen) {
      const { id: path, path: relativePath, start = 0 } = folder
      const response = await json(ctx, urlWith(base + '/rest/2.0/xpan/file', {
        method: 'list', showempty: '1', dir: path, access_token: token, start: String(start), limit: '1000',
      }), { headers: requestHeaders })
      if ((String(response.errno) !== '0' && response.errmsg !== 'succ') ||
        !Array.isArray(response.list)) throw providerError(response)
      const previous = seen.size
      state.entries += response.list.length
      if (state.entries > 10_000) throw new AdapterError('QUOTA')
      const files: Selection[] = []
      for (const item of records(response.list)) {
        const childPath = str(item.path)
        if (Number(item.isdir) === 1) {
          const prefix = path === '/' ? '/' : path + '/'
          if (childPath?.startsWith(prefix) && !seen.has(childPath)) {
            const segment = childPath.slice(prefix.length)
            if (!segment || segment.includes('/')) throw new AdapterError('PROVIDER_ERROR')
            seen.add(childPath)
            state.pending.push({ id: childPath, path: relativePath + '/' + pathSegment(segment), depth: folder.depth + 1 })
          }
          continue
        }
        const fileId = id(item.fs_id)
        const name = str(item.server_filename ?? item.filename)
        if (fileId && name && !seen.has('file:' + fileId)) {
          seen.add('file:' + fileId)
          files.push({ id: fileId, name, size: uint(item.size), relativePath, meta: owner(root.meta),
            ...expectedHash('md5', item.md5) })
        }
      }
      const more = response.list.length >= 1000
      if (more && seen.size === previous) throw new AdapterError('PROVIDER_ERROR')
      folder.start = start + 1000
      return { files, more }
    },
  }, cursor, limit)
}

async function expand(files: Selection[], ctx: AdapterContext) {
  return (await expandPage(files, ctx, undefined, 'all')).items
}

async function home(files: Selection[], token: string, ctx: AdapterContext): Promise<Resolution[]> {
  const queue = await expand(files, ctx)
  const pending = queue.filter((item): item is Selection => !('source' in item))
  const resolved = new Map<string, Resolution>()
  const unique = Array.from(new Map(pending.map(file => [file.id, file])).values())
  for (let offset = 0; offset < unique.length; offset += 50) {
    const batch = unique.slice(offset, offset + 50)
    try {
      const response = await json(ctx, urlWith(base + '/rest/2.0/xpan/multimedia', {
        method: 'filemetas', dlink: '1', fsids: idList(batch), access_token: token,
      }), { headers: requestHeaders })
      if (String(response.errno) !== '0' || !Array.isArray(response.list)) throw providerError(response)
      const byId = new Map(records(response.list)
        .filter(item => id(item.fs_id) !== undefined)
        .map(item => [String(item.fs_id), item]))
      for (const file of batch) {
        const item = byId.get(file.id)
        resolved.set(file.id, await baiduDownload({ ...file, ...expectedHash('md5', item?.md5) }, item?.dlink, token, ctx))
      }
    } catch (error) {
      for (const file of batch) resolved.set(file.id, failure(file, error))
    }
  }
  return queue.map(item => {
    if ('source' in item) return item
    const result = resolved.get(item.id)!
    return { ...result, file: { ...item, expectedHash: result.file.expectedHash ?? item.expectedHash } }
  })
}

async function share(files: Selection[], token: string, ctx: AdapterContext): Promise<Resolution[]> {
  const context = ctx.share ?? {}
  const key = str(context.surl) ?? str(ctx.page.searchParams.get('surl')) ??
    ctx.page.pathname.match(/\/(?:s|share|embed|aipan)\/([^/]+)/)?.[1]
  const bdstoken = str(context.bdstoken)
  const uk = id(context.uk)
  const primaryid = id(context.shareId ?? context.primaryid)
  if (!key || !uk || !primaryid) return failAll(files, 'INVALID_SELECTION')
  if (files.every(file => file.folder)) return failAll(files, 'FOLDER')
  try {
    const cookies = await ctx.cookies?.(ctx.page) ?? []
    const baiduid = str(context.baiduid) ?? cookies.find(cookie => cookie.name === 'BAIDUID')?.value
    const logid = baiduid ? encodeBase64(baiduid) : undefined
    const authQuery = { bdstoken, logid }
    const configUrl = urlWith(base + '/share/tplconfig', {
      ...shareQuery, fields: 'sign,timestamp', view_mode: '1', surl: key.startsWith('1') ? key : '1' + key, ...authQuery,
    })
    const pageHeaders = { Origin: ctx.page.origin, Referer: ctx.page.origin + '/' }
    const config = record((await json(ctx, configUrl, {
      headers: { ...pageHeaders, ...await cookieHeader(ctx, configUrl) },
    })).data)
    const sign = str(config.sign ?? context.sign)
    const timestamp = id(config.timestamp ?? context.timestamp)
    if (!sign || !timestamp) return failAll(files, 'PROVIDER_ERROR')
    const url = urlWith(base + '/api/sharedownload', {
      ...shareQuery, ...authQuery, sign, timestamp, jsToken: str(context.jsToken),
    })
    const sekey = str(context.sekey) ?? cookies.find(cookie => cookie.name === 'BDCLND')?.value
    const headers = { ...pageHeaders, 'User-Agent': 'netdisk;', ...await cookieHeader(ctx, url) }
    return await resolveEach(files, async file => {
      const body = new URLSearchParams({ encrypt: '0', product: 'share', uk, primaryid, fid_list: idList([file]) })
      if (sekey) body.set('extra', JSON.stringify({ sekey }))
      const response = await json(ctx, url, { headers, method: 'POST', body })
      if (String(response.errno) !== '0') throw providerError(response)
      if (typeof response.list === 'string') return failure(file, 'QUOTA')
      const items = records(response.list)
      const item = items.find(value => id(value.fs_id) !== undefined && String(value.fs_id) === file.id) ??
        (items.length === 1 && items[0]?.fs_id === undefined ? items[0] : undefined)
      return baiduDownload({ ...file, ...expectedHash('md5', item?.md5) }, item?.dlink, token, ctx)
    })
  } catch (error) { return files.map(file => failure(file, file.folder ? 'FOLDER' : error)) }
}

export const baidu: Adapter = {
  capabilities: { share: true, refresh: true },
  expand, expandPage,
  async resolve(files, ctx) {
    if (!files.length) return []
    const token = str(ctx.storage?.baidu_access_token)
    if (!token) return isShare(ctx) ? failAll(files, 'AUTH_REQUIRED') : files.map(file => failure(file, 'AUTH_REQUIRED'))
    return isShare(ctx) ? share(files, token, ctx) : home(files, token, ctx)
  },
}
