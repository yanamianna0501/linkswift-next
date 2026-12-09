import { downloadUrl, failAll, failure, id, isShare, json, resolveEach, shareId, str, success, urlWith } from './common'
import type { Adapter, AdapterContext } from './common'
import { md5 } from 'js-md5'

const base = 'https://api.cloud.189.cn'

async function accessToken(ctx: AdapterContext): Promise<string | undefined> {
  const cached = ctx.refresh ? undefined : str(ctx.storage?.accessToken)
  if (cached) return cached
  const sso = new URL(base + '/open/oauth2/ssoH5.action')
  const response = await ctx.request(sso, { credentials: 'include', redirect: 'follow' })
  const final = downloadUrl(response.url || response.headers.get('Location'), sso)
  if (final && (final.hostname === 'cloud.189.cn' || final.hostname.endsWith('.cloud.189.cn') ||
    (ctx.page.hostname === '127.0.0.1' && final.origin === ctx.page.origin))) {
    return str(final.searchParams.get('accessToken'))
  }
  return undefined
}

export function tcloudSignature(token: string, stamp: string, fileId: string, share?: string): string {
  const sign = [`AccessToken=${token}`, `Timestamp=${stamp}`]
  if (share) sign.push('dt=1')
  sign.push(`fileId=${fileId}`)
  if (share) sign.push(`shareId=${share}`)
  return md5(sign.join('&'))
}

export const tcloud: Adapter = {
  capabilities: { share: true, refresh: true },
  async resolve(files, ctx) {
    if (!files.length || files.every(file => file.folder)) return failAll(files, 'FOLDER')
    let token: string | undefined
    try { token = await accessToken(ctx) }
    catch { return failAll(files, 'AUTH_REQUIRED') }
    if (!token) return failAll(files, 'AUTH_REQUIRED')
    const resolvedToken = token
    const sharePage = isShare(ctx)
    return resolveEach(files, async file => {
      const share = id(file.meta?.shareId) ?? (sharePage ? shareId(ctx) : undefined)
      if (sharePage && !share) return failure(file, 'INVALID_SELECTION')
      const timestamp = String(ctx.now?.() ?? Date.now())
      const url = urlWith(base + '/open/file/getFileDownloadUrl.action', {
        fileId: file.id, dt: share ? '1' : undefined, shareId: share,
      })
      const response = await json(ctx, url, { headers: {
        Accept: 'application/json;charset=UTF-8', 'Sign-Type': '1', Accesstoken: resolvedToken,
        Origin: ctx.page.origin, Referer: ctx.page.origin + '/',
        Timestamp: timestamp, Signature: tcloudSignature(resolvedToken, timestamp, file.id, share),
      } })
      if (response.errorcode === 'InvalidSessionKey' || response.res_code === 'InvalidSessionKey') {
        return failure(file, 'AUTH_REQUIRED')
      }
      if (String(response.res_code) !== '0') return failure(file, 'PROVIDER_ERROR')
      const source = downloadUrl(response.fileDownloadUrl)
      return source ? success(file, source) : failure(file, 'NOT_FOUND')
    })
  },
}
