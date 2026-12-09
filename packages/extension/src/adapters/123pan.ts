import {
  downloadUrl, failure, hasAsciiWhitespaceOrControl, isShare, json, post, record, records, resolveEach, shareId,
  str, success,
} from './common'
import type { Adapter } from './common'

const base = 'https://api.123pan.cn/api/v2/'
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 123pan/3.2.3 Chrome/108.0.5359.215 Electron/22.3.27 Safari/537.36 WebView/1.0'

export function dispatch123(data: Record<string, unknown>): URL | undefined {
  const path = str(data.downloadPath)
  if (!path) return undefined
  for (const dispatch of records(data.dispatchList)) {
    const url = downloadUrl((str(dispatch.prefix) ?? '') + path)
    if (!url) continue
    const params = url.searchParams.get('params')
    if (params === null) return url
    try {
      const normalized = decodeURIComponent(params).replace(/[-_ ]/g, char => char === '-' ? '+' : char === '_' ? '/' : '+')
      const raw = Uint8Array.from(atob(normalized), char => char.charCodeAt(0))
      const decoded = downloadUrl(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      if (decoded) return decoded
    } catch {
      // A malformed candidate can precede a working dispatcher.
    }
  }
  return undefined
}

export const pan123: Adapter = {
  capabilities: { share: true, refresh: true },
  resolve(files, ctx) {
    const sharePage = isShare(ctx)
    const share = sharePage ? shareId(ctx) : undefined
    return resolveEach(files, async file => {
      const token = str(ctx.storage?.authorToken)
      if (!token || hasAsciiWhitespaceOrControl(token)) return failure(file, 'AUTH_REQUIRED')
      if (sharePage && !share) return failure(file, 'INVALID_SELECTION')
      const meta = file.meta ?? {}
      const fileId = typeof meta.FileId === 'number' && Number.isSafeInteger(meta.FileId)
        ? meta.FileId : str(meta.FileId) ?? file.id
      const flag = str(meta.S3KeyFlag ?? meta.s3keyFlag)
      const etag = str(meta.Etag ?? meta.etag)
      if (!flag || !etag) return failure(file, 'INVALID_SELECTION')
      const size = file.size !== null && Number.isSafeInteger(Number(file.size)) ? Number(file.size) : file.size
      const body = share
        ? { ShareKey: share, FileID: fileId, S3keyFlag: flag, Size: size, Etag: etag }
        : { driveId: 0, etag, fileId, s3keyFlag: flag, type: 0, fileName: file.name, size }
      const endpoint = share ? 'share/download/info' : 'file/download_info'
      const response = await json(ctx, new URL(base + endpoint), post(body, {
        Authorization: 'Bearer ' + token,
        Origin: ctx.page.origin,
        Referer: ctx.page.origin + '/',
        LoginUuid: ctx.storage?.LoginUuid ?? '',
        Platform: 'web',
        Platform_os: '123pan/v323(Windows10.0.26200)',
        'App-Version': '323',
        Devicename: '',
        'Mac-Addr': '',
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json; charset=UTF-8',
        'Sec-Ch-Ua': '"Not?A_Brand";v="8", "Chromium";v="108"',
        'User-Agent': userAgent,
      }))
      if (String(response.code) === '5112') return failure(file, 'AUTH_REQUIRED')
      if (String(response.code) === '5113') return failure(file, 'QUOTA')
      const url = dispatch123(record(response.data))
      return url ? success(file, url) : failure(file, 'PROVIDER_ERROR')
    })
  },
}
