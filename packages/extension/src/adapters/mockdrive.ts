import { cookieHeader, downloadUrl, expirationMs, failAll, failure, json, post, records, str, success } from './common'
import type { Adapter } from './common'
import type { Header } from '@linkswift/protocol'

const userAgent = 'LinkSwift-MockDrive/1.0'

export const mockdrive: Adapter = {
  capabilities: { share: true, refresh: true },
  async resolve(files, ctx) {
    if (ctx.page.hostname !== '127.0.0.1' || ctx.page.protocol !== 'http:') return failAll(files, 'INVALID_SELECTION')
    const pending = files.filter(file => !file.folder)
    if (!pending.length) return failAll(files, 'FOLDER')
    const endpoint = new URL('/api/mockdrive/resolve', ctx.page)
    for (const key of ['case', 'auth']) {
      const value = ctx.page.searchParams.get(key)
      if (value) endpoint.searchParams.set(key, value)
    }
    const token = str(ctx.storage?.mock_access_token)
    const authorization = token ? 'Bearer ' + token : undefined
    try {
      const headers = {
        ...await cookieHeader(ctx, endpoint),
        ...(authorization ? { Authorization: authorization } : {}),
      }
      const links = new Map<string, Record<string, unknown>>()
      const ids = [...new Set(pending.map(file => file.id))]
      for (let start = 0; start < ids.length; start += 100) {
        const request = post({ ids: ids.slice(start, start + 100) }, headers)
        const response = await json(ctx, endpoint, { ...request, credentials: 'include' })
        for (const item of records(response.items)) links.set(String(item.id ?? ''), item)
      }
      return await Promise.all(files.map(async file => {
        if (file.folder) return failure(file, 'FOLDER')
        const link = links.get(file.id)
        const url = downloadUrl(link?.url, ctx.page)
        if (!url || url.origin !== ctx.page.origin) return failure(file, 'NOT_FOUND')
        try {
          const headers: Header[] = [['user-agent', userAgent], ['referer', ctx.page.origin + '/']]
          if (authorization) headers.push(['authorization', authorization])
          return { ...success(file, url, headers, await ctx.cookies?.(url) ?? []), expiresAt: expirationMs(link?.expiresAtMs) || undefined }
        } catch (error) { return failure(file, error) }
      }))
    } catch (error) { return files.map(file => failure(file, file.folder ? 'FOLDER' : error)) }
  },
}
