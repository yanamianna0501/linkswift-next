import {
  AdapterError, authHeader, deviceCredentials, downloadUrl, failAll, failure, isShare, json, post, record,
  resolveEach, shareId, str, success,
} from './common'
import type { Adapter } from './common'

const api = 'https://api.guangyapan.com/nd.bizuserres.s/v1/'

export const guangya: Adapter = {
  capabilities: { share: true, refresh: true },
  async resolve(files, ctx) {
    const share = isShare(ctx)
    const key = share ? shareId(ctx) : undefined
    if (share && !key) return failAll(files, 'INVALID_SELECTION')
    const { credentials, captcha, deviceId } = deviceCredentials(ctx)
    const authorization = authHeader(credentials ?? {})
    const captchaToken = ctx.refresh ? undefined : str(captcha.captcha_token ?? captcha.token)
    let accessToken: Promise<string> | undefined
    return resolveEach(files, async file => {
      const existing = ctx.refresh ? undefined : downloadUrl(file.meta?.downloadUrl)
      if (existing) return success(file, existing)
      if (!authorization || !deviceId || !captchaToken) return failure(file, 'AUTH_REQUIRED')
      const headers = {
        Authorization: authorization, 'X-Device-Id': deviceId, 'X-Captcha-Token': captchaToken,
        Origin: ctx.page.origin, Referer: ctx.page.origin + '/',
      }
      const code = ctx.page.searchParams.get('code') ?? str(ctx.share?.code) ?? ''
      if (key) {
        accessToken ??= json(ctx, new URL(api + 'get_share_access_token'), post({ shareId: key, code }, headers))
          .then(response => {
            const token = str(record(response.data).accessToken)
            if (!token) throw new AdapterError('AUTH_REQUIRED')
            return token
          })
      }
      const endpoint = key ? 'get_share_download_url' : 'get_res_download_url'
      const body = key ? { fileId: file.id, accessToken: await accessToken } : { fileId: file.id }
      const response = record((await json(ctx, new URL(api + endpoint), post(body, headers))).data)
      const url = downloadUrl(response.signedURL ?? response.downloadUrl)
      return url ? success(file, url) : failure(file, 'NOT_FOUND')
    })
  },
}
