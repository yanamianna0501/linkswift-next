import { downloadUrl, failAll, failure, id, isShare, json, post, record, resolveEach, success } from './common'
import type { Adapter } from './common'
import { md5 } from 'js-md5'

const endpoint = 'https://personal-kd-njs.yun.139.com/hcy/file/getDownloadUrl'
const alphabet = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678'
const clientHeaders = {
  Caller: 'web',
  'Content-Type': 'application/json;charset=UTF-8',
  'CMS-DEVICE': 'default',
  'Mcloud-Channel': '1000101',
  'Mcloud-Client': '10701',
  'Mcloud-Version': '7.14.2',
  'X-DeviceInfo': '||9|7.17.0|edge||||windows 10||zh-CN|||',
  'X-Huawei-ChannelSrc': '10000034',
  'X-Inner-Ntwk': '2',
  'X-M4C-Caller': 'PC',
  'X-M4C-Src': '10002',
  'X-SvcType': '1',
  'X-Yun-Api-Version': 'v1',
  'X-Yun-App-Channel': '10000034',
  'X-Yun-Channel-Source': '10000034',
  'X-Yun-Client-Info': '||9|7.17.0|edge||||windows 10||zh-CN|||||',
  'X-Yun-Module-Type': '100',
  'X-Yun-Svc-Type': '1',
  'X-Yun-Url-Type': '3',
}

export function mcloudSign(body: { fileId: string | number }, at: number, key: string): string {
  const time = new Date(at + 8 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ')
  const sorted = Array.from(encodeURIComponent(JSON.stringify(body).replace(/\s/g, ''))).sort().join('')
  const digest = md5(md5(btoa(sorted)) + md5(time + ':' + key)).toUpperCase()
  return [time, key, digest].join(',')
}

function signingKey(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(16)), value => alphabet[value % alphabet.length]).join('')
}

export const mcloud: Adapter = {
  capabilities: { share: false, refresh: true },
  async resolve(files, ctx) {
    if (isShare(ctx)) return failAll(files, 'UNSUPPORTED_SHARE')
    let cookies: ReturnType<NonNullable<typeof ctx.cookies>> | undefined
    return resolveEach(files, async file => {
      const existing = ctx.refresh ? undefined : downloadUrl(file.meta?.downloadUrl)
      if (existing) return success(file, existing)
      const contentId = file.meta?.contentID
      const fileId = typeof contentId === 'number' && Number.isSafeInteger(contentId) ? contentId : id(contentId) ?? file.id
      cookies ??= ctx.cookies?.(ctx.page)
      const authorization = (await cookies)?.find(cookie => cookie.name === 'authorization')?.value ?? ''
      const body = { fileId }
      const response = await json(ctx, new URL(endpoint), post(body, {
        ...clientHeaders, Authorization: authorization, Origin: ctx.page.origin, Referer: ctx.page.origin + '/',
        'Mcloud-Sign': mcloudSign(body, ctx.now?.() ?? Date.now(), signingKey()),
      }))
      const url = downloadUrl(record(response.data).url)
      return response.success === true && url ? success(file, url) : failure(file, 'PROVIDER_ERROR')
    })
  },
}
