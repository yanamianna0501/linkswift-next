import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  adapters, buildBaiduOAuthUrl, readBaiduOAuthCallback,
} from '../../src/adapters'
import type { AdapterContext, Selection } from '../../src/adapters'
import { createAliyunAdapter } from '../../src/adapters/aliyun'
import { dispatch123 } from '../../src/adapters/123pan'
import { mcloudSign } from '../../src/adapters/mcloud'
import { createQuarkAdapter } from '../../src/adapters/quark'
import { tcloudSignature } from '../../src/adapters/tcloud'
import { xunleiCaptchaSign } from '../../src/adapters/xunlei'

const file = (id: string, meta?: Selection['meta']): Selection => ({ id, name: id + '.bin', size: '0', meta })
const reply = (data: unknown) => Response.json(data)
const hash = (value: string) => createHash('md5').update(value).digest('hex')
const clock = 1_750_000_000_000
const storageToken = { token: JSON.stringify({ token_type: 'Bearer', access_token: 'synthetic' }) }
const deviceid = '0123456789abcdefghijklmnopqrstuv'
const deviceStorage = {
  deviceid,
  credentials_clientId: JSON.stringify({ token_type: 'Bearer', access_token: 'synthetic', user_id: 'uid' }),
  captcha_clientId: JSON.stringify({ token: 'captcha', expires_at: clock + 120_000 }),
}
const path = (result: { source: { url: string } | null }) => result.source ? new URL(result.source.url).pathname : null
const body = (init?: RequestInit) => JSON.parse(String(init?.body)) as Record<string, unknown>
const network = (handler: AdapterContext['request']) => vi.fn(handler)

describe('Baidu', () => {
  it('builds an OAuth consent URL and accepts only the bound callback and state', () => {
    const target = buildBaiduOAuthUrl('state!<123>', 'client-test')
    expect(target.pathname).toBe('/oauth/2.0/authorize')
    expect(Object.fromEntries(target.searchParams)).toMatchObject({
      response_type: 'token', scope: 'basic,netdisk', client_id: 'client-test', state: 'state!<123>',
    })
    const callback = 'https://openapi.baidu.com/oauth/2.0/login_success#access_token=abc&state=state%21%3C123%3E'
    expect(readBaiduOAuthCallback(callback, 'state!<123>')).toBe('abc')
    expect(() => readBaiduOAuthCallback(callback, 'other')).toThrow('AUTH_REQUIRED')
    expect(() => readBaiduOAuthCallback(callback.replace('openapi.baidu.com', 'example.org'), 'state!<123>')).toThrow()
    expect(() => readBaiduOAuthCallback(callback + '&state=bad', 'state!<123>')).toThrow()
  })

  it('requests authorization for personal folders and stops repeated full pages', async () => {
    const folder = { ...file('folder', { path: '/folder' }), folder: true }
    const list = Array.from({ length: 1000 }, (_, fs_id) => ({ fs_id, filename: 'f' + fs_id }))
    const request = network(async () => reply({ errno: 0, list }))
    const page = new URL('https://pan.baidu.com/disk/main')
    expect(await adapters.baidu.resolve([folder], { page, request })).toMatchObject([{ error: 'AUTH_REQUIRED' }])
    expect(request).not.toHaveBeenCalled()
    const ctx = { page, request, storage: { baidu_access_token: 'token' } }
    expect(await adapters.baidu.resolve([folder], ctx)).toMatchObject([{ error: 'PROVIDER_ERROR' }])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('bounds Baidu traversal across distinct folders', async () => {
    const folder = { ...file('folder', { path: '/f' }), folder: true }
    const request = network(async url => reply({ errno: 0, list: [{ isdir: 1, path: url.searchParams.get('dir') + '/x' }] }))
    const ctx = { page: new URL('https://pan.baidu.com/disk/main'), request, storage: { baidu_access_token: 'token' } }
    expect(await adapters.baidu.resolve([folder], ctx)).toMatchObject([{ error: 'QUOTA' }])
    expect(request).toHaveBeenCalledTimes(256)
  })

  it('lists nested folders and matches filemetas by fs_id without rounding decimal IDs', async () => {
    const request = network(async url => {
      if (url.pathname.endsWith('/file')) {
        const dir = url.searchParams.get('dir')
        expect(url.searchParams.get('access_token')).toBe('test')
        if (dir === '/a space') return reply({ errno: 0, list: [
          { isdir: 1, path: '/a space/sub' }, { isdir: 0, fs_id: 22, server_filename: '零字节', size: 0 },
        ] })
        const name = JSON.stringify('大编号 "fs_id": 9007199254740999')
        return new Response('{"errno":0,"list":[{"isdir":0,"fs_id":9007199254740993,"filename":' + name + ',"size":"123"}]}')
      }
      expect(url.pathname).toBe('/rest/2.0/xpan/multimedia')
      expect(url.searchParams.get('fsids')).toBe('[11,22,9007199254740993]')
      return new Response('{"errno":0,"list":[' +
        '{"fs_id":9007199254740992,"dlink":"https://d.pcs.baidu.com/other"},' +
        '{"fs_id": 9007199254740993,"dlink":"https://d.pcs.baidu.com/large"},' +
        '{"fs_id":11,"dlink":"https://d.pcs.baidu.com/eleven?x=1"},' +
        '{"fs_id":"22","dlink":"https://d.pcs.baidu.com/zero"}]}')
    })
    const results = await adapters.baidu.resolve([file('11'), { ...file('dir', { path: '/a space', userId: 42, drive_id: 'disk' }), folder: true }], {
      page: new URL('https://pan.baidu.com/disk/main'), request, storage: { baidu_access_token: 'test' },
    })
    expect(results.slice(1).map(row => row.file.meta)).toEqual(Array(2).fill({ accountId: '42', driveId: 'disk' }))
    expect(results.map(path)).toEqual(['/eleven', '/zero', '/large'])
    expect(results.map(row => row.file.relativePath)).toEqual([undefined, file('dir').name, file('dir').name + '/sub'])
    expect(results[1]?.file).toMatchObject({ name: '零字节', size: '0' })
    expect(results[2]?.file).toMatchObject({ id: '9007199254740993', name: '大编号 "fs_id": 9007199254740999' })
    expect(results[0]?.source).toEqual({
      url: 'https://d.pcs.baidu.com/eleven?x=1&access_token=test',
      headers: [['user-agent', 'pan.baidu.com']], cookies: [],
    })
  })

  it('encodes protected share controls in separate parameters and blocks credential-bearing offsite links', async () => {
    const request = network(async (url, init) => {
      if (url.pathname.endsWith('/tplconfig')) return reply({ data: { sign: 'sig/x', timestamp: 12345 } })
      if ((init?.body as URLSearchParams).get('fid_list') === '[42]') {
        return reply({ errno: 0, list: [{ fs_id: 42, dlink: 'https://hostile.example/collect' }] })
      }
      return new Response('{"errno":0,"list":[{"dlink":"https://d.pcs.baidu.com/large","fs_id":9007199254740993}]}')
    })
    const results = await adapters.baidu.resolve([file('42'), file('9007199254740993')], {
      page: new URL('https://yun.baidu.com/s/1abc'), request, storage: { baidu_access_token: 'test' },
      cookies: async url => url.hostname === 'd.pcs.baidu.com' ? [{ name: 'BDCLND', value: 'download-cookie' }] : [],
      share: { uk: 7, primaryid: 3, baiduid: 'test-baiduid', bdstoken: 'tok&special', jsToken: 'special=x', sekey: 's=e&k' },
    })
    expect(results[0]).toMatchObject({ source: null, error: 'PROVIDER_ERROR' })
    expect(path(results[1]!)).toBe('/large')
    expect(results[1]?.requiredHeaders).toEqual(['cookie', 'userAgent'])
    expect(request).toHaveBeenCalledTimes(3)
    const [configUrl, configInit] = request.mock.calls[0]!
    expect(configUrl.pathname).toBe('/share/tplconfig')
    expect(configInit?.method ?? 'GET').toBe('GET')
    expect(Object.fromEntries(configUrl.searchParams)).toMatchObject({
      surl: '1abc', bdstoken: 'tok&special', logid: btoa('test-baiduid'),
    })
    for (const [index, [url, init]] of request.mock.calls.entries()) {
      const headers = new Headers(init?.headers)
      expect(headers.get('Origin')).toBe('https://yun.baidu.com')
      expect(headers.get('Referer')).toBe('https://yun.baidu.com/')
      if (index === 0) continue
      expect(url.pathname).toBe('/api/sharedownload')
      expect(init?.method).toBe('POST')
      expect(headers.get('User-Agent')).toBe('netdisk;')
      expect(url.searchParams.get('sign')).toBe('sig/x')
      expect(url.searchParams.get('jsToken')).toBe('special=x')
      expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
        encrypt: '0', product: 'share', uk: '7', primaryid: '3',
        fid_list: index === 1 ? '[42]' : '[9007199254740993]', extra: '{"sekey":"s=e&k"}',
      })
    }
  })
})

describe('Aliyun', () => {
  it('pins a directly selected drive before staging and keeps it across navigation', async () => {
    const adapter = createAliyunAdapter()
    const request = network(async () => reply({ url: 'https://cdn.example/file' }))
    const ctx = { page: new URL('https://alipan.com/drive'), request, storage: storageToken, share: { driveId: 'A' } }
    const [staged] = await adapter.expand!([file('child')], ctx)
    if ('source' in staged) throw new Error('expected a staged file')
    expect(staged.meta?.driveId).toBe('A')
    const [resolved] = await adapter.resolve([staged], { ...ctx, share: { driveId: 'B' }, refresh: true })
    expect(body(request.mock.calls[0][1]).drive_id).toBe('A')
    expect(resolved.file.meta?.driveId).toBe('A')
  })

  it('isolates reordered batch successes, failures, drive IDs, and expiration', async () => {
    let now = clock
    const request = network(async (url, init) => {
      expect(url.href).toBe('https://api.alipan.com/v2/file/get_download_url')
      const headers = new Headers(init?.headers)
      expect(headers.get('x-canary')).toContain('version=v6.0.0')
      expect(headers.get('Origin')).toBe('https://www.alipan.com')
      expect(headers.get('Referer')).toBe('https://www.alipan.com/')
      const { drive_id: drive, file_id: id } = body(init)
      if (id === 'broken') return reply(null)
      if (id === 'slow') await new Promise(resolve => setTimeout(resolve, 10))
      return reply({ drive_id: drive, file_id: id, url: 'https://cdn.example/' + drive + '/' + id, expiration: now + 1000 })
    })
    const adapter = createAliyunAdapter()
    const ctx = { page: new URL('https://www.alipan.com/drive'), request, storage: storageToken, now: () => now }
    const input = [file('slow', { driveId: 'A' }), file('broken', { driveId: 'A' }), file('fast', { driveId: 'A' })]
    const results = await adapter.resolve(input, ctx)
    expect(results[0]?.expiresAt).toBe(now + 1000)
    expect(results.map(path)).toEqual(['/A/slow', null, '/A/fast'])
    expect(results[1]?.error).toBe('PROVIDER_ERROR')
    expect(results[2]?.source?.headers).toEqual([['referer', 'https://www.alipan.com/']])
    await adapter.resolve([input[0]!], ctx)
    expect(request).toHaveBeenCalledTimes(3)
    expect((await adapter.resolve([file('slow', { driveId: 'B' })], ctx)).map(path)).toEqual(['/B/slow'])
    now += 1001
    await adapter.resolve([input[0]!], ctx)
    expect(request).toHaveBeenCalledTimes(5)
    const [share] = await adapter.resolve(input.slice(0, 1), { ...ctx, page: new URL('https://www.alipan.com/s/key') })
    expect(share?.error).toBe('AUTH_REQUIRED')
    expect(request).toHaveBeenCalledTimes(5)
    await adapter.resolve([input[0]!], { ...ctx, refresh: true })
    expect(request).toHaveBeenCalledTimes(6)
    request.mockResolvedValueOnce(reply({ drive_id: 'A', file_id: 'fast', url: 'https://cdn.example/wrong' }))
    expect((await adapter.resolve([file('other', { driveId: 'A' })], ctx))[0]?.source).toBeNull()
  })

  it.each([
    ['alipan.com', 'api.alipan.com'], ['www.alipan.com', 'api.alipan.com'],
    ['aliyundrive.com', 'api.aliyundrive.com'], ['www.aliyundrive.com', 'api.aliyundrive.com'],
  ])('resolves a direct share on %s', async (host, api) => {
    const page = new URL(`https://${host}/s/shared/folder/abc#location`)
    const request = network(async (url, init) => {
      expect(url.href).toBe(`https://${api}/v2/file/get_share_link_download_url`)
      const headers = new Headers(init?.headers)
      expect(headers.get('x-canary')).toContain('app=adrive')
      expect(headers.get('authorization')).toBe('Bearer synthetic')
      expect(headers.get('x-share-token')).toBe('share-ticket')
      expect(headers.get('referer')).toBe(page.href.replace('#location', ''))
      expect(body(init)).toEqual({ share_id: 'shared', file_id: 'child' })
      return reply({ share_id: 'shared', file_id: 'child', download_url: 'https://cdn.example/child' })
    })
    const [result] = await createAliyunAdapter().resolve([file('child')], {
      page, request, storage: storageToken, share: { shareToken: 'share-ticket' },
    })
    expect(result).toMatchObject({ requiredHeaders: ['referer'], source: { url: 'https://cdn.example/child' } })
    expect(request).toHaveBeenCalledOnce()
  })

  it.each([
    [401, 'Forbidden', 'AUTH_REQUIRED'],
    [403, 'AccessTokenExpired', 'AUTH_REQUIRED'],
    [403, 'ShareLinkTokenInvalid', 'AUTH_REQUIRED'],
    [403, 'Forbidden', 'SHARE_SAVE_REQUIRED'],
    [400, 'FileShareNotAllowed', 'SHARE_SAVE_REQUIRED'],
    [200, 'ShareLinkDownloadNotAllowed', 'SHARE_SAVE_REQUIRED'],
  ])('classifies HTTP %i with code %s as %s', async (status, code, error) => {
    const request = network(async () => Response.json({ code }, { status }))
    const [result] = await createAliyunAdapter().resolve([file('child')], {
      page: new URL('https://alipan.com/s/shared'), request, storage: storageToken, share: { shareToken: 'ticket' },
    })
    expect(result?.error).toBe(error)
    expect(request).toHaveBeenCalledOnce()
  })

  it.each([
    ['/drive', 'default'], ['/drive/file/backup', 'backup'], ['/drive/file/resource', 'resource'],
  ])('uses the %s route to select the drive when a row omits its drive ID', async (pathname, drive) => {
    const request = network(async (_url, init) => {
      expect(body(init).drive_id).toBe(drive)
      return reply({ url: 'https://cdn.example/fresh' })
    })
    const [result] = await createAliyunAdapter().resolve([file('child')], {
      page: new URL('https://alipan.com' + pathname), request,
      storage: { token: JSON.stringify({ access_token: 'synthetic', default_drive_id: 'default',
        backup_drive_id: 'backup', resource_drive_id: 'resource' }) },
    })
    expect(result?.source).not.toBeNull()
    expect(request).toHaveBeenCalledOnce()
  })

  it.each(['home', 'share'] as const)('flattens paginated %s folders with safe directory names and skips cycles', async mode => {
    const request = network(async (url, init) => {
      const data = body(init)
      if (url.pathname.endsWith('/list') || url.pathname.endsWith('/list_by_share')) {
        expect(url.pathname).toBe(mode === 'home' ? '/adrive/v3/file/list' : '/adrive/v2/file/list_by_share')
        expect(data[mode === 'home' ? 'drive_id' : 'share_id']).toBe(mode === 'home' ? 'disk' : 'shared')
        if (data.parent_file_id === 'sub') return reply({ items: [
          { file_id: 'root', name: 'cycle', type: 'folder' },
          { file_id: 'nested', type: 'file', name: 'inside', size: '31' },
        ] })
        if (data.marker === 'next') return reply({ items: [{ file_id: 'sub', name: 'CON.', type: 'folder' }] })
        return reply({ next_marker: 'next', items: [{ file_id: 'outer', name: 'outside', size: 1, type: 'file' }] })
      }
      return reply({ url: 'https://cdn.example/' + data.file_id })
    })
    const results = await createAliyunAdapter().resolve([
      { id: 'root', name: 'Selected/../Folder?', size: null, folder: true, meta: { accountId: 'acct', driveId: 'disk' } },
    ], {
      page: new URL('https://alipan.com' + (mode === 'home' ? '/drive' : '/s/shared')), mode, request,
      storage: storageToken, share: { shareToken: 'ticket' },
    })
    for (const row of results) expect(row.file.meta).toMatchObject({ accountId: 'acct', driveId: 'disk' })
    expect(results.map(path)).toEqual(['/outer', '/nested'])
    expect(results.map(({ file }) => file.relativePath)).toEqual(['Selected_.._Folder_', 'Selected_.._Folder_/_CON'])
    expect(request.mock.calls.filter(([url]) => url.pathname.includes('/list'))).toHaveLength(3)
  })

  it('guards against non-advancing pagination markers', async () => {
    const request = network(async () => reply({ items: [], next_marker: 'repeat' }))
    const [result] = await createAliyunAdapter().resolve([{ ...file('root', { driveId: 'disk' }), folder: true }], {
      page: new URL('https://alipan.com/drive'), storage: storageToken, request,
    })
    expect(result).toMatchObject({ error: 'PROVIDER_ERROR', source: null })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('keeps saved metadata when the download fails and refreshes and cleans the exact saved file', async () => {
    const adapter = createAliyunAdapter()
    const page = new URL('https://aliyundrive.com/s/shared')
    const request = network(async (url, init) => {
      const data = body(init)
      switch (url.pathname) {
        case '/v2/file/get_share_link_download_url':
          return Response.json({ code: 'ShareLinkDownloadNotAllowed' }, { status: 403 })
        case '/adrive/v2/file/createWithFolders':
          expect(data).toEqual({ drive_id: 'default', parent_file_id: 'root',
            name: 'LinkSwift转存', type: 'folder', check_name_mode: 'refuse' })
          return Response.json({ code: 'AlreadyExist.File' }, { status: 409 })
        case '/adrive/v3/file/list':
          return reply({ items: [{ file_id: 'saved-folder', type: 'folder', name: 'LinkSwift转存' }] })
        case '/adrive/v2/file/copy':
          expect(data).toMatchObject({ share_id: 'shared', file_id: 'source', to_drive_id: 'default',
            to_parent_file_id: 'saved-folder' })
          return reply({ file_id: 'saved-copy', name: 'source (1).bin' })
        case '/v2/file/get_download_url':
        case '/v2/recyclebin/trash':
          expect(data).toEqual({ drive_id: 'default', file_id: 'saved-copy' })
          return url.pathname.endsWith('/trash') ? reply(data) : reply({ url: 'https://cdn.example/saved-copy' })
        default:
          throw new Error('Unexpected endpoint')
      }
    })
    const ctx = {
      page, request, share: { shareToken: 'ticket' },
      storage: { token: JSON.stringify({ access_token: 'synthetic', default_drive_id: 'default' }) },
    }
    const [blocked] = await adapter.resolve([file('source')], ctx)
    expect(blocked?.error).toBe('SHARE_SAVE_REQUIRED')
    expect(request).toHaveBeenCalledOnce()
    const handler = request.getMockImplementation()!
    request.mockImplementation(async (url, init) => url.pathname.endsWith('/get_download_url')
      ? Response.json({ code: 'TooManyRequests' }, { status: 429 }) : handler(url, init))
    const [saved] = await adapter.resolve([blocked!.file], { ...ctx, saveShareToDrive: true })
    const tempSaved = { driveId: 'default', fileId: 'saved-copy', name: 'source (1).bin', folderName: 'LinkSwift转存' }
    expect(saved).toMatchObject({ file: { id: 'source', tempSaved }, source: null, error: 'QUOTA' })
    request.mockImplementation(handler)
    request.mockClear()
    const [refreshed] = await adapter.resolve([saved!.file], { ...ctx, share: {}, refresh: true })
    expect(refreshed).toMatchObject({
      file: { tempSaved }, source: { url: 'https://cdn.example/saved-copy' }, requiredHeaders: ['referer'],
    })
    for (const invalid of ['invalid', '{}', 'null', '[]', '{"file_id":"other","drive_id":"default"}']) {
      const broken = { ...ctx, request: async () => new Response(invalid) }
      await expect(adapter.cleanupTempFiles!([saved!.file.tempSaved!], broken)).rejects.toThrow('PROVIDER_ERROR')
    }
    await adapter.cleanupTempFiles!([saved!.file.tempSaved!], ctx)
    expect(request.mock.calls.map(([url]) => url.pathname)).toEqual(['/v2/file/get_download_url', '/v2/recyclebin/trash'])
  })
})

describe('signed providers', () => {
  it('signs Mcloud with a 16-character key, exact UTC+8 timestamp, and scoped cookie', async () => {
    const page = new URL('https://yun.139.com/w/index')
    const request = network(async (url, init) => {
      expect(url.href).toBe('https://personal-kd-njs.yun.139.com/hcy/file/getDownloadUrl')
      const headers = new Headers(init?.headers)
      const sign = headers.get('Mcloud-Sign') ?? ''
      const [timestamp, key] = sign.split(',')
      expect(timestamp).toBe('2025-06-15 23:06:40')
      expect(key).toMatch(/^[A-Za-z0-9]{16}$/)
      expect(headers.get('Authorization')).toBe('cloud-cookie')
      expect(headers.get('Origin')).toBe(page.origin)
      expect(headers.get('Referer')).toBe(page.origin + '/')
      expect(body(init)).toEqual({ fileId: 7 })
      const sorted = [...encodeURIComponent('{"fileId":7}')].sort().join('')
      expect(sign).toBe([timestamp, key, hash(hash(btoa(sorted)) + hash(timestamp + ':' + key)).toUpperCase()].join(','))
      expect(mcloudSign({ fileId: 7 }, clock, key!)).toBe(sign)
      return reply({ success: true, data: { url: 'https://files.example/link' } })
    })
    const cookies = vi.fn(async () => [{ name: 'authorization', value: 'cloud-cookie' }])
    expect((await adapters.mcloud.resolve([file('mcloud', { contentID: 7 })], {
      page, request, cookies, now: () => clock,
    })).map(path)).toEqual(['/link'])
    expect(cookies).toHaveBeenCalledExactlyOnceWith(page)
    const [share] = await adapters.mcloud.resolve([file('id')], { page: new URL('https://yun.139.com/link/k'), request })
    expect(share?.error).toBe('UNSUPPORTED_SHARE')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('handles empty Tcloud selection and signs private/share parameters in provider order', async () => {
    const request = network(async (url, init) => {
      expect(url.searchParams.get('fileId')).toBe('typed id')
      expect(url.searchParams.get('shareId')).toBe('my+share')
      const headers = new Headers(init?.headers)
      expect(headers.get('Signature')).toBe(hash('AccessToken=token&Timestamp=' + clock + '&dt=1&fileId=typed id&shareId=my+share'))
      expect(headers.get('Signature')).toBe(tcloudSignature('token', String(clock), 'typed id', 'my+share'))
      return reply({ res_code: 0, fileDownloadUrl: 'https://downloads.example/result' })
    })
    const ctx = { page: new URL('https://cloud.189.cn/web/share'), request, storage: { accessToken: 'token' }, now: () => clock }
    expect(await adapters.tcloud.resolve([], ctx)).toEqual([])
    expect((await adapters.tcloud.resolve([{ ...file('dir'), folder: true }], ctx))[0]?.error).toBe('FOLDER')
    expect(request).not.toHaveBeenCalled()
    expect((await adapters.tcloud.resolve([file('typed id', { shareId: 'my+share' })], ctx)).map(path)).toEqual(['/result'])
  })

  it('uses a fresh Tcloud SSO token on refresh and recognizes both invalid session fields', async () => {
    const page = new URL('https://cloud.189.cn/web/share')
    const request = network(async (url, init) => {
      const headers = new Headers(init?.headers)
      if (url.pathname.endsWith('ssoH5.action')) {
        expect(init).toEqual({ credentials: 'include', redirect: 'follow' })
        return Response.redirect('https://cloud.189.cn/web/main?accessToken=fresh')
      }
      expect(url.pathname).toBe('/open/file/getFileDownloadUrl.action')
      expect(url.searchParams.get('shareId')).toBe('page-share')
      expect(headers.get('Origin')).toBe(page.origin)
      expect(headers.get('Referer')).toBe(page.origin + '/')
      expect(headers.get('Accesstoken')).toBe('fresh')
      const id = url.searchParams.get('fileId')
      expect(headers.get('Signature')).toBe(tcloudSignature('fresh', String(clock), id!, 'page-share'))
      if (id === 'legacy') return reply({ errorcode: 'InvalidSessionKey', res_code: 0 })
      if (id === 'modern') return reply({ res_code: 'InvalidSessionKey' })
      return reply({ res_code: 0, fileDownloadUrl: 'https://downloads.189.cn/result' })
    })
    const results = await adapters.tcloud.resolve([file('legacy'), file('modern'), file('ok')], {
      page, request, storage: { accessToken: 'stale' }, share: { shareId: 'page-share' },
      refresh: true, now: () => clock,
    })
    expect(request.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/open/oauth2/ssoH5.action', ...Array(3).fill('/open/file/getFileDownloadUrl.action'),
    ])
    expect(results.map(({ error }) => error)).toEqual(['AUTH_REQUIRED', 'AUTH_REQUIRED', undefined])
    expect(path(results[2]!)).toBe('/result')
  })
})

describe('Xunlei and Guangya', () => {
  it.each([200, 403])('refreshes Xunlei captcha once after HTTP %i with error 9, then returns mirrors', async status => {
    const request = network(async (url, init) => {
      if (url.pathname.endsWith('/captcha/init')) {
        expect(body(init)).toMatchObject({
          client_id: 'clientId', action: 'get:/drive/v1/about', device_id: deviceid,
          meta: { captcha_sign: xunleiCaptchaSign('clientId', 'pan.xunlei.com', deviceid, String(clock)) },
        })
        return reply({ captcha_token: 'fresh', expires_in: 3600 })
      }
      const headers = new Headers(init?.headers)
      expect(init?.method ?? 'GET').toBe('GET')
      expect(headers.get('authorization')).toBe('Bearer synthetic')
      expect(headers.get('x-device-id')).toBe(deviceid)
      return headers.get('x-captcha-token') === 'captcha' ? Response.json({ error_code: 9 }, { status })
        : reply({ web_content_link: 'https://vod.xunlei.com' + url.pathname + '?name=vod.xunlei.com' })
    })
    const result = await adapters.xunlei.resolve([file('a'), file('b')], {
      page: new URL('https://pan.xunlei.com/'), request, storage: deviceStorage, now: () => clock,
    })
    expect(result.map(path)).toEqual(['/drive/v1/files/a', '/drive/v1/files/b'])
    expect(request.mock.calls.filter(([url]) => url.pathname.endsWith('/captcha/init'))).toHaveLength(1)
    expect(result[0]?.mirror?.[0]).toBe('https://vod0780-aliyun04-vip-lixian.xunlei.com/drive/v1/files/a?name=vod.xunlei.com')
    expect(result[0]?.mirror?.[1]).toBe(result[0]?.mirror?.[0] + '&')
  })

  it('keeps other Xunlei 403 responses as authentication failures', async () => {
    const request = network(async () => Response.json({
      error_code: 8, web_content_link: 'https://vod.xunlei.com/denied',
    }, { status: 403 }))
    const [result] = await adapters.xunlei.resolve([file('a')], {
      page: new URL('https://pan.xunlei.com/'), request, storage: deviceStorage, now: () => clock,
    })
    expect(result).toMatchObject({ source: null, error: 'AUTH_REQUIRED' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not call an undefined Xunlei refresh endpoint', async () => {
    const request = network(async () => reply({}))
    const storage = { ...deviceStorage, credentials_clientId: JSON.stringify({
      access_token: 'expired', refresh_token: 'present', expires_at: '2020-01-01T00:00:00Z',
    }) }
    const [result] = await adapters.xunlei.resolve([file('a')], {
      page: new URL('https://pan.xunlei.com/'), request, storage, now: () => clock,
    })
    expect(result?.error).toBe('UNSUPPORTED_REFRESH')
    expect(request).not.toHaveBeenCalled()
  })

  it('handles Guangya missing device and uses one authenticated share-token request', async () => {
    const request = network(async (url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('x-captcha-token')).toBe('captcha')
      expect(headers.get('Origin')).toBe('https://www.guangyapan.com')
      expect(headers.get('Referer')).toBe('https://www.guangyapan.com/')
      if (url.pathname.endsWith('access_token')) {
        expect(body(init)).toEqual({ shareId: 'key', code: '密' })
        return reply({ data: { accessToken: 'share-token' } })
      }
      expect(body(init).accessToken).toBe('share-token')
      return reply({ data: { signedURL: 'https://download.example/' + body(init).fileId } })
    })
    const page = new URL('https://www.guangyapan.com/s/key?code=%E5%AF%86')
    const ctx = { page, request, storage: { ...deviceStorage, deviceid: '' } }
    expect((await adapters.guangya.resolve([file('a')], ctx))[0]?.error).toBe('AUTH_REQUIRED')
    expect(request).not.toHaveBeenCalled()
    expect((await adapters.guangya.resolve([file('a'), file('b')], { ...ctx, storage: deviceStorage })).map(path))
      .toEqual(['/a', '/b'])
    expect(request).toHaveBeenCalledTimes(3)
    expect(Object.keys(deviceStorage)).not.toContain('')
  })

  it('uses the current Guangya captcha and fetches a new download URL on refresh', async () => {
    const request = network(async (url, init) => {
      expect(new Headers(init?.headers).get('X-Captcha-Token')).toBe('captcha')
      return reply({ data: url.pathname.endsWith('access_token') ? { accessToken: 'key' } : { signedURL: 'https://cdn.guangyapan.com/new' } })
    })
    const [result] = await adapters.guangya.resolve([file('a', { downloadUrl: 'https://cdn.guangyapan.com/old' })], {
      page: new URL('https://www.guangyapan.com/s/key'), request, storage: deviceStorage, refresh: true,
    })
    expect(result?.source?.url).toBe('https://cdn.guangyapan.com/new')
    expect(request).toHaveBeenCalledTimes(2)
  })
})

describe('cookie-backed providers', () => {
  it('batches 16 Quark files as 15 and 1, scopes HttpOnly cookies, and isolates missing rows', async () => {
    const cookies = vi.fn(async (url: URL) => [{ name: '__pugs', value: url.hostname }])
    const files = Array.from({ length: 16 }, (_, index) => file(String(index)))
    const request = network(async (url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('Cookie')).toBe('__pugs=' + url.hostname)
      expect(headers.get('Origin')).toBe('https://pan.quark.cn')
      expect(headers.get('Referer')).toBe('https://pan.quark.cn/')
      if (url.pathname.endsWith('acquire_dl_token')) {
        expect(body(init)).toEqual({ conversation_id: '3000001750000000', conversation_type: 3, msg_id: '1750000000000' })
        return reply({ code: 0, data: { token: 'social', expired_timestamp: clock + 120_000 } })
      }
      const payload = body(init)
      expect(payload.token).toBe('social')
      const fids = payload.fids as string[]
      return reply({ code: 0, data: fids.slice().reverse().filter(id => id !== '2').map(fid => ({
        fid, download_url: 'https://' + (fid === '15' ? 'offsite.example' : 'cdn.quark.cn') + '/' + fid,
      })) })
    })
    const resolved = await createQuarkAdapter().resolve(files, {
      page: new URL('https://pan.quark.cn/list'), request, cookies, now: () => clock,
    })
    expect(request.mock.calls.slice(1).map(([, init]) => (body(init).fids as unknown[]).length)).toEqual([15, 1])
    expect(resolved.map(path)).toEqual(files.map(({ id }) => id === '2' ? null : '/' + id))
    expect(resolved[0]?.source?.cookies).toEqual([{ name: '__pugs', value: 'cdn.quark.cn' }])
    expect(resolved[15]?.source?.cookies).toEqual([])
    expect(cookies.mock.calls.some(([url]) => url.hostname === 'offsite.example')).toBe(false)
  })

  it.each(['share_fid_token', 'shareFidToken'])('sends UC %s with the factStat share ID and client hint', async tokenKey => {
    const request = network(async (url, init) => {
      expect(url.searchParams.get('ve')).toBe('1.8.8')
      const headers = new Headers(init?.headers)
      expect(headers.get('Sec-Ch-Ua')).toContain('Google Chrome')
      expect(headers.get('Origin')).toBe('https://drive.uc.cn')
      expect(headers.get('Referer')).toBe('https://drive.uc.cn/')
      expect(body(init)).toEqual({ fids: ['a'], fids_token: ['fid-token'], pwd_id: 'factStat-id', stoken: 'session-token' })
      return reply({ code: 0, data: [{ fid: 'a', download_url: 'https://cdn.ucweb.com/file' }] })
    })
    const [result] = await adapters.uc.resolve([file('a', { [tokenKey]: 'fid-token' })], {
      page: new URL('https://drive.uc.cn/share/route-id'), request,
      share: { pwd_id: 'factStat-id', stoken: 'session-token' },
      cookies: async () => [{ name: '__pus', value: 'http-only-value' }],
    })
    expect(result?.source).toMatchObject({ url: 'https://cdn.ucweb.com/file', cookies: [{ name: '__pus', value: 'http-only-value' }] })
    expect(result?.source?.headers[0]?.[1]).toContain('uc-cloud-drive/1.8.8')
    expect(result?.exportHeaders?.['Sec-Ch-Ua']).toContain('Google Chrome')
  })

  it('rotates Quark social tokens by session cookie, expiry margin, and explicit refresh', async () => {
    let now = clock
    let session = 'one'
    let issued = 0
    const request = network(async (url, init) => {
      if (url.pathname.endsWith('acquire_dl_token')) {
        issued++
        return reply({ code: 0, data: { token: session + issued, expired_timestamp: now + 90_000 } })
      }
      expect(body(init).token).toBe(session + issued)
      return reply({ code: 0, data: [{ fid: 'a', download_url: 'https://cdn.quark.cn/a' }] })
    })
    const ctx = {
      page: new URL('https://pan.quark.cn/list'), request, now: () => now,
      cookies: async () => [{ name: '__pugs', value: session }],
    }
    const adapter = createQuarkAdapter()
    expect((await adapter.resolve([file('a')], ctx)).map(path)).toEqual(['/a'])
    await adapter.resolve([file('a')], ctx)
    expect(issued).toBe(1)
    session = 'two'
    await adapter.resolve([file('a')], ctx)
    expect(issued).toBe(2)
    now += 30_000
    await adapter.resolve([file('a')], ctx)
    expect(issued).toBe(3)
    await adapter.resolve([file('a')], { ...ctx, refresh: true })
    expect(issued).toBe(4)
  })
})

describe('123pan and MockDrive', () => {
  it('decodes the 123pan dispatch URL and reports quota instead of returning message text as a URL', async () => {
    const encoded = Buffer.from('https://download.123pan.cn/猫?token=+').toString('base64')
    expect(dispatch123({
      dispatchList: [{ prefix: 'https://dispatch.123pan.cn' }], downloadPath: '/dispatch?params=' + encodeURIComponent(encoded),
    })?.href).toBe('https://download.123pan.cn/%E7%8C%AB?token=+')
    expect(dispatch123({ dispatchList: [{ prefix: '' }], downloadPath: 'javascript:alert(1)' })).toBeUndefined()
    const request = network(async (url, init) => {
      expect(url.pathname).toBe('/api/v2/share/download/info')
      const headers = new Headers(init?.headers)
      expect(headers.get('LoginUuid')).toBe('uuid')
      expect(headers.get('Origin')).toBe('https://www.123pan.com')
      expect(headers.get('Referer')).toBe('https://www.123pan.com/')
      expect(body(init)).toEqual({ ShareKey: 'key', FileID: 'a', S3keyFlag: 'fixture', Size: 0, Etag: 'etag' })
      return reply({ code: 5113 })
    })
    const [result] = await adapters['123pan'].resolve([file('a', { S3KeyFlag: 'fixture', Etag: 'etag' })], {
      page: new URL('https://www.123pan.com/s/key'), request, storage: { authorToken: 'test', LoginUuid: 'uuid' },
    })
    expect(result).toMatchObject({ source: null, error: 'QUOTA' })
  })

  it('tries later 123pan dispatchers after invalid prefixes, encodings, and decoded URLs', async () => {
    const direct = 'https://download.123pan.cn/file'
    const downloadPath = '/dispatch?params=' + encodeURIComponent(btoa(direct))
    const dispatchList = [
      { prefix: 'javascript:' },
      { prefix: 'https://one.123pan.cn/?params=%&next=' },
      { prefix: 'https://two.123pan.cn/?params=' + btoa('invalid URL') + '&next=' },
      { prefix: 'https://three.123pan.cn' },
    ]
    expect(dispatch123({ dispatchList: dispatchList.slice(0, 3), downloadPath })).toBeUndefined()
    const request = network(async (url, init) => {
      expect(url.pathname).toBe('/api/v2/file/download_info')
      expect(body(init)).toMatchObject({ fileId: 'a', s3keyFlag: 'flag', etag: 'tag' })
      return reply({ code: 0, data: { dispatchList, downloadPath } })
    })
    const [result] = await adapters['123pan'].resolve([file('a', { s3keyFlag: 'flag', etag: 'tag' })], {
      page: new URL('https://www.123pan.com/'), request, storage: { authorToken: 'token' },
    })
    expect(result?.source?.url).toBe(direct)
  })

  it('constrains MockDrive bearer and cookies to exact loopback origin', async () => {
    const request = network(async (url, init) => {
      expect(url.href).toBe('http://127.0.0.1:47081/api/mockdrive/resolve?case=range&auth=all')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer mock_access_token')
      expect(body(init)).toEqual({ ids: ['a', 'b'] })
      return reply({ items: [
        { id: 'b', url: 'http://127.0.0.1:47082/files/b' },
        { id: 'a', url: '/files/a' },
      ] })
    })
    const [first, second] = await adapters.mockdrive.resolve([file('a'), file('b')], {
      page: new URL('http://127.0.0.1:47081/ui/mockdrive/home?case=range&auth=all'),
      request, storage: { mock_access_token: 'mock_access_token' },
      cookies: async () => [{ name: 'mock_session', value: 'classroom' }],
    })
    expect(first?.source).toEqual({
      url: 'http://127.0.0.1:47081/files/a',
      headers: [['user-agent', 'LinkSwift-MockDrive/1.0'], ['referer', 'http://127.0.0.1:47081/'], ['authorization', 'Bearer mock_access_token']],
      cookies: [{ name: 'mock_session', value: 'classroom' }],
    })
    expect(second).toMatchObject({ source: null, error: 'NOT_FOUND' })
  })
})
