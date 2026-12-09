import { AdapterError, cookieHeader, expirationMs, json, post, record, str } from './common'
import { createUcFamilyAdapter } from './uc-family'

const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 QuarkPC/6.9.7.761 QuarkCloudDrivePC/6.9.7.761 quark-cloud-drive/2.5.40'
const socialEndpoint = 'https://drive-social-api.quark.cn/1/clouddrive/chat/conv/file/acquire_dl_token?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761&fr=win&la=zh-CN&ch=pckk%40product_guanwan'

export function createQuarkAdapter() {
  const cache = new Map<string, { token: string; expires: number }>()
  return createUcFamilyAdapter({
    endpoint: 'https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761',
    userAgent,
    cookieHosts: ['quark.cn'],
    async extras(ctx, share) {
      let token: string
      const endpoint = new URL(socialEndpoint)
      const now = ctx.now?.() ?? Date.now()
      try {
        const headers = await cookieHeader(ctx, endpoint)
        const cacheKey = headers.Cookie ? ctx.page.origin + '\n' + headers.Cookie : undefined
        for (const [key, value] of cache) {
          if (value.expires <= now + 60_000) cache.delete(key)
        }
        const cached = !ctx.refresh && cacheKey ? cache.get(cacheKey) : undefined
        if (ctx.refresh && cacheKey) cache.delete(cacheKey)
        if (cached) token = cached.token
        else {
          const epochSeconds = Math.floor(now / 1000)
          const request = post({
            conversation_id: '300000' + epochSeconds, conversation_type: 3, msg_id: epochSeconds + '000',
          }, {
            ...headers,
            'User-Agent': userAgent,
            Origin: ctx.page.origin,
            Referer: ctx.page.origin + '/',
          })
          const response = await json(ctx, endpoint, { ...request, credentials: 'include' })
          const data = record(response.data)
          token = str(data.token) ?? ''
          if (String(response.code) !== '0' || !token) {
            throw new AdapterError(String(response.code) === '31001' ? 'AUTH_REQUIRED' : 'PROVIDER_ERROR')
          }
          const expires = expirationMs(data.expired_timestamp)
          if (cacheKey && expires > now + 60_000) cache.set(cacheKey, { token, expires })
        }
      } catch (error) {
        if (!share) throw error
        token = ''
      }
      return { speedup_session: '', token }
    },
  })
}

export const quark = createQuarkAdapter()
