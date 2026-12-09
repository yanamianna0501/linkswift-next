import { AdapterError, cookieHeader, downloadUrl, failAll, failure, isShare, json, post, records, shareId, str, success } from './common'
import type { Adapter, AdapterContext, Resolution, Selection } from './common'

interface Drive {
  endpoint: string
  userAgent: string
  clientHint?: string
  cookieHosts: string[]
  extras?(ctx: AdapterContext, share: boolean): Promise<Record<string, unknown>>
}

function shareToken(file: Selection, ctx: AdapterContext): string {
  return str(file.meta?.stoken ?? ctx.share?.stoken) ?? ''
}

export function createUcFamilyAdapter(drive: Drive): Adapter {
  return {
    capabilities: { share: true, refresh: true },
    async resolve(files, ctx) {
      const share = isShare(ctx)
      const pwdId = share ? shareId(ctx) : undefined
      if (share && !pwdId) return failAll(files, 'INVALID_SELECTION')
      if (!files.length || files.every(file => file.folder)) return failAll(files, 'FOLDER')
      const endpoint = new URL(drive.endpoint)
      const groups = new Map<string, Selection[]>()
      const results = new Map<Selection, Resolution>()
      for (const file of files) {
        if (file.folder) {
          results.set(file, failure(file, 'FOLDER'))
          continue
        }
        if (share && !str(file.meta?.share_fid_token ?? file.meta?.shareFidToken)) {
          results.set(file, failure(file, 'INVALID_SELECTION'))
          continue
        }
        const token = share ? shareToken(file, ctx) : ''
        const group = groups.get(token)
        if (group) group.push(file)
        else groups.set(token, [file])
      }
      if (!groups.size) return files.map(file => results.get(file)!)
      try {
        const extras = await drive.extras?.(ctx, share) ?? {}
        let batchCount = 0
        for (const [token, group] of groups) {
          for (let offset = 0; offset < group.length; offset += 15) {
            if (batchCount++) await new Promise(resolve => setTimeout(resolve, 1000))
            const batch = group.slice(offset, offset + 15)
            const fids = batch.map(file => file.id)
            const body = share ? {
              ...extras, fids, fids_token: batch.map(file => file.meta?.share_fid_token ?? file.meta?.shareFidToken),
              pwd_id: pwdId, stoken: token,
            } : { ...extras, fids }
            try {
              const request = post(body, {
                ...await cookieHeader(ctx, endpoint),
                'User-Agent': drive.userAgent,
                Origin: ctx.page.origin,
                Referer: ctx.page.origin + '/',
                ...(drive.clientHint ? { 'Sec-Ch-Ua': drive.clientHint } : {}),
              })
              const response = await json(ctx, endpoint, { ...request, credentials: 'include' })
              if (String(response.code) !== '0' || !Array.isArray(response.data)) {
                const code = String(response.code)
                throw new AdapterError(code === '31001' ? 'AUTH_REQUIRED' : code === '23018' ? 'QUOTA' : 'PROVIDER_ERROR')
              }
              const byId = new Map(records(response.data).map(item => [String(item.fid ?? ''), item.download_url]))
              await Promise.all(batch.map(async file => {
                const url = downloadUrl(byId.get(file.id))
                if (!url) {
                  results.set(file, failure(file, 'NOT_FOUND'))
                  return
                }
                const cookieHost = drive.cookieHosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))
                const replayOrigin = ctx.page.hostname === '127.0.0.1' && url.origin === ctx.page.origin
                try {
                  const cookies = (cookieHost && url.protocol === 'https:') || replayOrigin
                    ? await ctx.cookies?.(url) ?? [] : []
                  const result = success(file, url, [['user-agent', drive.userAgent]], cookies)
                  if (drive.clientHint) result.exportHeaders = { 'Sec-Ch-Ua': drive.clientHint }
                  results.set(file, result)
                } catch (error) { results.set(file, failure(file, error)) }
              }))
            } catch (error) {
              for (const file of batch) results.set(file, failure(file, error))
            }
          }
        }
      } catch (error) {
        for (const group of groups.values()) {
          for (const file of group) results.set(file, failure(file, error))
        }
      }
      return files.map(file => results.get(file)!)
    },
  }
}
