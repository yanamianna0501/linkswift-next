import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { faultModes, getFixture, providers, startMockDrive } from '../../../../mock-drive/src/server.mjs'
import { adapters } from '../../src/adapters'
import { createAliyunAdapter } from '../../src/adapters/aliyun'
import { detectRoute } from '../../src/shared/routes'
import { requestDestination } from '../../src/worker/cookies'
import type { Selection } from '../../src/adapters'
import type { Provider } from '@linkswift/protocol'

let drive: Awaited<ReturnType<typeof startMockDrive>>
beforeAll(async () => { drive = await startMockDrive({ slowDelayMs: 20 }) })
afterAll(async () => { await drive?.close() })

const fixtureUrl = (id: string, mode = 'range') => drive.origin + '/files/' + id + '?case=' + mode
const range = (value = 'bytes=0-0') => ({ headers: { range: value } })

describe('MockDrive fixtures', () => {
  it('serves the ten provider pages and canonical metadata for literal filenames', async () => {
    expect(providers).toHaveLength(10)
    for (const provider of providers) {
      const urls = ['home', 'share'].map((kind) => drive.origin + '/ui/' + provider + '/' + kind)
      const pages = await Promise.all(urls.map((url) => fetch(url)))
      for (const page of pages) {
        expect(page.status).toBe(200)
        expect(page.headers.get('content-security-policy')).toContain("script-src 'self'")
        expect(await page.text()).toContain('/assets/drive.mjs')
      }
    }
    const cookiePage = await fetch(drive.origin + '/ui/quark/home')
    expect(cookiePage.headers.get('set-cookie')).toMatch(/mock_session=classroom; HttpOnly; SameSite=Strict; Path=\//)
    const response = await fetch(drive.origin + '/api/mockdrive/files')
    const { files } = await response.json()
    expect(files).toContainEqual(expect.objectContaining({
      id: 'malicious', name: '<img src=x onerror=window.__xss=1>',
    }))
  })

  it('handles OAuth state, explicit consent, denial, and one-time token exchange', async () => {
    const state = 'fixture-state'
    const authorize = drive.origin + '/oauth/authorize?state=' + state
    const page = await fetch(authorize)
    expect(page.status).toBe(200)
    expect(page.headers.get('set-cookie')).toBeNull()
    const nonce = /name="nonce" value="([^"]+)"/u.exec(await page.text())?.[1]
    expect(nonce).toBeTruthy()
    const consent = (formState: string, decision: string, selectedNonce = nonce) =>
      fetch(drive.origin + '/oauth/authorize', {
        method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ nonce: selectedNonce!, state: formState, decision }),
      })

    expect((await consent('tampered', 'allow')).status).toBe(400)
    const allowed = await consent(state, 'allow')
    expect(allowed.status).toBe(303)
    const callback = new URL(allowed.headers.get('location') ?? '')
    expect(callback.pathname).toBe('/oauth/callback')
    expect(callback.searchParams.get('state')).toBe(state)
    const code = callback.searchParams.get('code')
    expect(code).toBeTruthy()
    const tokenFor = (bodyState: string) => fetch(drive.origin + '/oauth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, state: bodyState }),
    })
    expect((await tokenFor('tampered')).status).toBe(400)
    const token = await tokenFor(state)
    expect(token.headers.get('set-cookie')).toContain('HttpOnly')
    expect(await token.json()).toEqual({ access_token: 'mock_access_token', token_type: 'Bearer', expires_in: 3600 })
    expect((await tokenFor(state)).status).toBe(400)

    const retryPage = await fetch(authorize + '&response_type=token')
    const retryNonce = /name="nonce" value="([^"]+)"/u.exec(await retryPage.text())?.[1]
    const denied = await consent(state, 'deny', retryNonce)
    expect(denied.headers.get('set-cookie')).toBeNull()
    expect(new URL(denied.headers.get('location')!).hash).toBe('#state=fixture-state&error=access_denied')
    expect((await fetch(authorize + '&redirect_uri=https://example.test/')).status).toBe(400)

    const completedCallback = await fetch(drive.origin + '/oauth/callback')
    expect(await completedCallback.text()).toContain('Authorization completed')
    const deniedCallback = await fetch(drive.origin + '/oauth/callback?error=access_denied')
    const deniedBody = await deniedCallback.text()
    expect(deniedBody).toContain('Authorization denied')
    expect(deniedBody).toContain('/assets/drive.css')
  })

  it('scopes resolved MockDrive URLs to matching UA, Referer, Bearer and HttpOnly cookie', async () => {
    const endpoint = drive.origin + '/api/mockdrive/resolve?auth=all'
    const auth = { authorization: 'Bearer mock_access_token', cookie: 'mock_session=classroom' }
    const body = JSON.stringify({ ids: ['tiny'] })
    expect((await fetch(endpoint, { method: 'POST', body })).status).toBe(401)
    const response = await fetch(endpoint, { method: 'POST', body, headers: auth })
    const { items } = await response.json()
    expect(items[0]).toMatchObject({ id: 'tiny', expiresAtMs: expect.any(Number) })
    expect((await fetch(items[0].url, { headers: auth })).status).toBe(403)
    const downloaded = await fetch(items[0].url, {
      headers: { ...auth, 'user-agent': 'LinkSwift-MockDrive/1.0', referer: drive.origin + '/' },
    })
    expect(downloaded.status).toBe(200)
    expect(createHash('sha256').update(Buffer.from(await downloaded.arrayBuffer())).digest('hex'))
      .toBe(getFixture('tiny')!.sha256)
  })

  it('matches all ten adapters against the local request and response contracts', async () => {
    const providerStorage = {
      baidu_access_token: 'mock_access_token',
      token: JSON.stringify({ token_type: 'Bearer', access_token: 'fixture-aliyun' }),
      credentials_fixtureclient123: JSON.stringify({ token_type: 'Bearer', access_token: 'fixture-provider' }),
      captcha_fixtureclient123: JSON.stringify({
        captcha_token: 'fixture_captcha', expires_at: new Date(Date.now() + 120_000).toISOString(),
      }),
      deviceid: '0123456789abcdefghijklmnopqrstuv',
      authorToken: 'fixture-123pan',
      LoginUuid: 'fixture-uuid',
    }
    for (const provider of providers as Provider[]) {
      for (const mode of ['home', 'share'] as const) {
        const adapter = adapters[provider]
        const page = new URL('/ui/' + provider + '/' + mode, drive.origin)
        const response = await fetch(drive.origin + '/api/' + provider + '/files?view=' + mode)
        const { files }: { files: Selection[] } = await response.json()
        const file = files.find(({ id }) => id === 'unicode')!
        const share = { shareId: 'fixtureShare', shareToken: 'fixture-aliyun-share', uk: '300', surl: 'fixtureShare', isShare: mode === 'share' }
        const result = await adapter.resolve([file], {
          page, share,
          storage: providerStorage,
          cookies: async () => provider === 'mcloud' ? [{ name: 'authorization', value: 'fixture-mcloud' }] :
            [{ name: 'mock_session', value: 'classroom' }],
          request(url, init) {
            const target = url.origin === drive.origin ? url :
              new URL('/replay/' + provider + url.pathname + url.search, drive.origin)
            return fetch(target, init)
          },
        })
        if (mode === 'share' && !adapter.capabilities.share) {
          expect(result[0], provider + ':share').toMatchObject({ error: 'UNSUPPORTED_SHARE' })
          continue
        }
        expect(result[0], provider + ':' + mode).toMatchObject({
          file: { id: 'unicode' }, source: { url: expect.stringContaining(drive.origin + '/files/unicode') },
        })
        const { source } = result[0]
        const headers = new Headers(source!.headers)
        if (source!.cookies.length) headers.set('cookie', source!.cookies.map((cookie) => cookie.name + '=' + cookie.value).join('; '))
        const downloaded = await fetch(source!.url, { method: 'HEAD', headers })
        expect(downloaded.status, provider + ':' + mode).toBe(200)
      }
    }
  })

  it('replays a blocked Aliyun folder share through transfer, nested download, refresh and trash', async () => {
    const route = detectRoute(drive.origin + '/s/fixtureShare?case=share-blocked', 'classroom')!
    expect(route).toMatchObject({ provider: 'aliyun', mode: 'share' })
    for (const page of [route.page, new URL('/drive/file/resource', drive.origin)]) {
      expect(await (await fetch(page)).text()).toContain('/assets/drive.mjs')
    }
    const adapter = createAliyunAdapter()
    const storage = { token: JSON.stringify({ access_token: 'fixture-aliyun', default_drive_id: 'classroom' }) }
    const ctx = {
      page: route.page, storage, share: { shareToken: 'fixture-aliyun-share' },
      request: (url: URL, init?: RequestInit) => fetch(requestDestination(route, url, true), init),
    }
    const { files }: { files: Selection[] } = await (await fetch(drive.origin + '/api/aliyun/files?view=share')).json()
    const folder = files.find((file) => file.folder)!
    const replayStart = drive.records.replay.length
    const blocked = await adapter.resolve([folder], ctx)
    expect(blocked.map((item) => item.error)).toEqual(['SHARE_SAVE_REQUIRED', 'SHARE_SAVE_REQUIRED'])
    expect(drive.records.replay.slice(replayStart).map(({ path }) => path)).not.toContain('/adrive/v2/file/copy')

    const saved = await adapter.resolve(blocked.map((item) => item.file), { ...ctx, saveShareToDrive: true })
    expect(saved.map(({ file }) => file.relativePath)).toEqual(['课堂文件夹', '课堂文件夹/子目录'])
    expect(saved.every(({ file, source }) => !!file.tempSaved && !!source)).toBe(true)
    const replay = drive.records.replay.slice(replayStart)
    expect(replay.filter(({ path }) => path === '/adrive/v2/file/copy')).toHaveLength(2)
    expect(replay.filter(({ path }) => path === '/adrive/v2/file/createWithFolders').map(({ body }) => body))
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'LinkSwift转存', parent_file_id: 'root' }),
        expect.objectContaining({ name: '课堂文件夹' }), expect.objectContaining({ name: '子目录' })]))

    const refreshed = await adapter.resolve(saved.map(({ file }) => file), { ...ctx, share: {}, refresh: true })
    for (const { file, source } of refreshed) {
      const download = await fetch(source!.url, { headers: new Headers(source!.headers) })
      expect(download.status).toBe(200)
      expect(createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex')).toBe(file.sha256)
    }
    await adapter.cleanupTempFiles!(saved.map(({ file }) => file.tempSaved!), ctx)
    const cleaned = await adapter.resolve(saved.map(({ file }) => file), { ...ctx, refresh: true })
    expect(cleaned.map(({ error }) => error)).toEqual(['NOT_FOUND', 'NOT_FOUND'])
  })

  it('produces canonical hashes and range metadata, including empty and suffix ranges', async () => {
    expect(faultModes).toHaveLength(13)
    for (const id of ['empty', 'one', 'multi']) {
      const response = await fetch(fixtureUrl(id))
      expect(response.status).toBe(200)
      const meta = getFixture(id)!
      expect(response.headers.get('content-length')).toBe(meta.size)
      expect(response.headers.get('etag')).toBe('"' + meta.sha256 + '"')
      expect(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex')).toBe(meta.sha256)
    }
    const suffix = await fetch(fixtureUrl('tiny'), range('bytes=-3'))
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe('bytes 1021-1023/1024')
    expect((await suffix.arrayBuffer()).byteLength).toBe(3)
    const empty = await fetch(fixtureUrl('empty'), range())
    expect(empty.status).toBe(416)
    expect(empty.headers.get('content-range')).toBe('bytes */0')
  })

  it('serves ignore-range, no-head, bad-range and short-body faults', async () => {
    const ignored = await fetch(fixtureUrl('tiny', 'ignore-range'), range())
    expect(ignored.status).toBe(200)
    expect(ignored.headers.get('accept-ranges')).toBe('none')
    expect((await ignored.arrayBuffer()).byteLength).toBe(1024)
    const head = await fetch(fixtureUrl('tiny', 'no-head'), { method: 'HEAD' })
    expect(head.status).toBe(405)
    expect((await fetch(fixtureUrl('tiny', 'no-head'), range())).status).toBe(206)
    const malformed = await fetch(fixtureUrl('tiny', 'bad-range'), range('bytes=2-9'))
    expect(malformed.status).toBe(206)
    expect(malformed.headers.get('content-range')).toBe('bytes 3-9/1025')
    const short = await fetch(fixtureUrl('tiny', 'short-body'), range('bytes=2-9'))
    await expect(short.arrayBuffer()).rejects.toThrow()
  })

  it('replays throttling, expired tickets, and ETag changes', async () => {
    for (const [mode, status] of [['transient-503', 503], ['rate-limited', 429]] as const) {
      const url = fixtureUrl('tiny', mode)
      expect((await fetch(url, range())).status).toBe(206)
      const rejected = await fetch(url, range('bytes=0-10'))
      expect(rejected.status).toBe(status)
      if (mode === 'rate-limited') expect(rejected.headers.get('retry-after')).toBe('1')
      expect((await fetch(url, range('bytes=0-10'))).status).toBe(206)
    }
    const expired = fixtureUrl('tiny', 'expired')
    expect((await fetch(expired)).status).toBe(403)
    expect((await fetch(expired + '&ticket=renewed')).status).toBe(200)
    const resolve = async () => {
      const response = await fetch(drive.origin + '/api/mockdrive/resolve?case=expired', {
        method: 'POST', body: JSON.stringify({ ids: ['tiny'] }),
      })
      return (await response.json()).items[0].url
    }
    expect(new URL(await resolve()).searchParams.get('ticket')).toBeNull()
    expect(new URL(await resolve()).searchParams.get('ticket')).toBe('renewed')
    const changed = fixtureUrl('tiny', 'etag-change')
    const prior = await fetch(changed, range())
    const next = await fetch(changed, { headers: { 'if-match': prior.headers.get('etag')!, range: 'bytes=0-10' } })
    expect(next.status).toBe(412)
    expect(next.headers.get('etag')).not.toBe(prior.headers.get('etag'))
  })

  it('generates different hash bytes, incremental slow output, and companion redirects', async () => {
    const mismatch = await fetch(fixtureUrl('tiny', 'hash-mismatch'))
    expect(createHash('sha256').update(Buffer.from(await mismatch.arrayBuffer())).digest('hex'))
      .not.toBe(getFixture('tiny')!.sha256)
    const slow = await fetch(fixtureUrl('multi', 'slow'))
    const reader = slow.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    expect(drive.records.streams.active).toBeGreaterThan(0)
    await reader.cancel()

    const same = await fetch(fixtureUrl('tiny', 'redirect-same'), { redirect: 'manual' })
    expect(new URL(same.headers.get('location')!).origin).toBe(drive.origin)
    const cross = await fetch(fixtureUrl('tiny', 'redirect-cross'), { redirect: 'manual' })
    const target = new URL(cross.headers.get('location')!)
    expect(target.origin).toBe(drive.crossOrigin)
    expect((await fetch(target, range())).status).toBe(206)
    expect(drive.records.cross.at(-1)).toMatchObject({
      id: 'tiny', method: 'GET', range: 'bytes=0-0', cookie: undefined, authorization: undefined, referer: undefined,
    })
  })
})
