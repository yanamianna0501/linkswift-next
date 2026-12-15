import {
  AdapterError, authHeader, deviceCredentials, downloadUrl, expirationMs, failAll, failure, id, isShare, json, post,
  readJsonResponse, record, resolveEach, str, success,
} from './common'
import type { Adapter, Selection } from './common'
import { md5 } from 'js-md5'
import { xunleiMirrorHosts } from './xunlei-mirrors'

const version = '1.92.62'
const salts = [
  'o6b11ImBwJA1KSNMTALjL0xMkMjTP',
  'oVHCQaox9N6+R91GY63sbxci9K9ymFl',
  'XReS2zbwYB/+vUnYDwZ',
  'O56ssQHYiK5enUTKaV',
  'sGKNxaX7aUzpjJ2n+/2f1I0',
  '1oyQWde2s4zvz',
  'ziq13Yyc6HUXr3477c20PJfwBjg7ux',
  'xKMXTJmlEqamEpkWfp6WeP1qZezdCA',
  'rUA',
  'XVIzRTbY7MGdUXn0+qLjw',
  'aGrpbD3EUDGo0wmvaKPDGxVRaNVN6',
  'ieQk/',
]

export function xunleiCaptchaSign(clientId: string, host: string, deviceId: string, timestamp: string): string {
  const seed = clientId + version + host + deviceId + timestamp
  return '1.' + salts.reduce((hash, salt) => md5(hash + salt), seed)
}

export function xunleiMirrors(source: URL): string[] {
  if (!/(?:^|\.)xunlei\.com$/.test(source.hostname)) return []
  return xunleiMirrorHosts.flatMap(host => {
    const mirror = new URL(source)
    mirror.host = host
    mirror.port = ''
    return [mirror.href, mirror.href + '&']
  })
}

function resolved(file: Selection, source: URL) {
  const mirrors = xunleiMirrors(source).filter(url => url !== source.href).slice(0, 8)
  return { ...success(file, source), mirror: mirrors, mirrors }
}

export const xunlei: Adapter = {
  capabilities: { share: false, refresh: false },
  async resolve(files, ctx) {
    if (isShare(ctx)) return failAll(files, 'UNSUPPORTED_SHARE')
    const { clientId, credentials, captcha, deviceId } = deviceCredentials(ctx)
    const authorization = authHeader(credentials ?? {})
    const now = ctx.now ?? Date.now
    const expiry = expirationMs(credentials?.expires_at)
    let captchaRequest: Promise<string> | undefined
    let refreshedCaptcha: Promise<string> | undefined
    return resolveEach(files, async file => {
      const existing = ctx.refresh ? undefined : downloadUrl(file.meta?.downloadUrl)
      if (existing) return resolved(file, existing)
      if (!clientId || !deviceId) return failure(file, 'AUTH_REQUIRED')
      if (!authorization || (expiry && expiry <= now() + 60_000)) {
        return failure(file, 'UNSUPPORTED_REFRESH')
      }
      if (file.id === '..' || file.id === '.' || file.id.includes('/')) return failure(file, 'INVALID_SELECTION')
      async function refreshCaptcha(): Promise<string> {
        const timestamp = String(now())
        const response = await json(ctx, new URL('https://xluser-ssl.xunlei.com/v1/shield/captcha/init'), post({
          client_id: clientId,
          action: 'get:/drive/v1/about',
          device_id: deviceId,
          meta: {
            username: '', phone_number: '', email: '',
            package_name: ctx.page.host, client_version: version,
            timestamp, user_id: id(credentials?.user_id) ?? '',
            captcha_sign: xunleiCaptchaSign(clientId!, ctx.page.host, deviceId!, timestamp),
          },
        }))
        const token = str(response.captcha_token)
        if (!token) throw new AdapterError('AUTH_REQUIRED')
        return token
      }

      const validToken = str(captcha.token ?? captcha.captcha_token)
      const firstToken = validToken && expirationMs(captcha.expires_at) > now() + 60_000
        ? Promise.resolve(validToken) : undefined
      captchaRequest ??= firstToken ?? refreshCaptcha()

      const api = new URL('https://api-pan.xunlei.com/drive/v1/files/' + encodeURIComponent(file.id))
      const lookup = async (token: string) => {
        const response = await ctx.request(api, { headers: {
          Authorization: authorization,
          'Content-Type': 'application/json',
          'X-Captcha-Token': token,
          'X-Device-Id': deviceId,
        } })
        if (response.status !== 403) return readJsonResponse(response)
        const error = record(await response.json().catch(() => null))
        if (String(error.error_code) === '9') return error
        throw new AdapterError('AUTH_REQUIRED')
      }
      const token = refreshedCaptcha ?? captchaRequest
      let response = await lookup(await token)
      if (String(response.error_code) === '9' && token !== refreshedCaptcha) {
        refreshedCaptcha ??= refreshCaptcha()
        response = await lookup(await refreshedCaptcha)
      }
      if (String(response.error_code) === '9') return failure(file, 'AUTH_REQUIRED')
      const source = downloadUrl(response.web_content_link)
      return source ? resolved(file, source) : failure(file, 'NOT_FOUND')
    })
  },
}
