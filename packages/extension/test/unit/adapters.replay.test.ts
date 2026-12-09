import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Provider } from '@linkswift/protocol'
import { startMockDrive } from '../../../../mock-drive/src/server.mjs'
import { adapters } from '../../src/adapters'
import type { AdapterContext, Selection } from '../../src/adapters'
import { detectRoute } from '../../src/shared/routes'
import { requestDestination } from '../../src/worker/cookies'

const storedLogin = {
  credentials_fixtureclient123: JSON.stringify({
    token_type: 'Bearer', access_token: 'fixture-provider', user_id: 'fixture-user',
  }),
  deviceid: '0123456789abcdefghijklmnopqrstuv',
}

const contexts: Record<Provider, Pick<AdapterContext, 'storage' | 'cookies'>> = {
  baidu: { storage: { baidu_access_token: 'mock_access_token' } },
  aliyun: { storage: { token: JSON.stringify({ token_type: 'Bearer', access_token: 'fixture-aliyun' }) } },
  mcloud: { cookies: async () => [{ name: 'authorization', value: 'fixture-mcloud' }] },
  tcloud: {},
  xunlei: { storage: storedLogin },
  guangya: { storage: { ...storedLogin, captcha_fixtureclient123: JSON.stringify({ token: 'fixture_captcha' }) } },
  quark: { cookies: async () => [{ name: 'mock_session', value: 'classroom' }] },
  uc: { cookies: async () => [{ name: 'mock_session', value: 'classroom' }] },
  '123pan': { storage: { authorToken: 'fixture-123pan', LoginUuid: 'fixture-uuid' } },
  mockdrive: {
    storage: { mock_access_token: 'mock_access_token' },
    cookies: async () => [{ name: 'mock_session', value: 'classroom' }],
  },
}

const supported: [Provider, 'home' | 'share'][] = Object.keys(adapters).flatMap(key => {
  const provider = key as Provider
  const routes: [Provider, 'home' | 'share'][] = [[provider, 'home']]
  if (adapters[provider].capabilities.share) routes.push([provider, 'share'])
  return routes
})

describe('offline adapter replay and file bytes', () => {
  let mock: Awaited<ReturnType<typeof startMockDrive>>
  beforeAll(async () => { mock = await startMockDrive() })
  afterAll(async () => { await mock?.close() })

  it.each(supported)('resolves %s %s against provider-shaped routes and verifies exact bytes', async (provider, mode) => {
    const auth = provider === 'mockdrive' ? '?case=range&auth=all' : ''
    const route = detectRoute(mock.origin + '/ui/' + provider + '/' + mode + auth, 'classroom')
    if (!route) throw new Error('Missing fixture route')
    const listing = await fetch(mock.origin + '/api/' + provider + '/files')
    const { files } = await listing.json() as { files: Selection[] }
    const input = files.find(file => file.id === 'one')
    if (!input) throw new Error('Missing fixture file')
    const replayStart = mock.records.replay.length
    const [result] = await adapters[provider].resolve([input], {
      ...contexts[provider],
      page: route.page, mode,
      share: { shareId: 'fixtureShare', shareToken: 'fixture-aliyun-share', pwd_id: 'fixtureShare', uk: '300', surl: 'fixtureShare' },
      request: (url, init) => fetch(requestDestination(route, url, true), init),
    })
    expect(result).toMatchObject({ file: input, source: { url: expect.stringContaining(mock.origin + '/files/one') } })
    if (provider === 'quark' || provider === 'uc') {
      const requests = mock.records.replay.slice(replayStart)
      expect(requests.map(({ path }) => path)).toContain('/1/clouddrive/file/download')
      for (const { headers } of requests) {
        expect(headers).toMatchObject({ origin: mock.origin, referer: mock.origin + '/' })
      }
    }
    const source = result?.source
    if (!source) throw new Error('Missing resolved source')
    const headers = new Headers(source.headers)
    if (source.cookies.length) {
      headers.set('Cookie', source.cookies.map(cookie => cookie.name + '=' + cookie.value).join('; '))
    }
    const fileResponse = await fetch(source.url, { headers, redirect: 'error' })
    expect(fileResponse.status).toBe(200)
    const bytes = new Uint8Array(await fileResponse.arrayBuffer())
    expect(bytes).toHaveLength(Number(input.size))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(input.sha256)
  })
})
