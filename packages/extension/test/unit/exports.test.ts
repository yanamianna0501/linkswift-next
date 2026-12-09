import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startMockDrive } from '../../../../mock-drive/src/server.mjs'
import {
  buildBitCometLink, buildCliArgv, buildCliCommand, createIdmExporter, getAria2Version, pingAbdm,
  probeBitComet, probeIdm, sendAbdm, sendAria2, sendBitComet, sendIdm, serializeCli, serializeIdm,
} from '../../src/exports'
import type { ExportFile } from '../../src/exports'
import { joinSaveDirectory } from '../../src/exports/common'

let fixture: Awaited<ReturnType<typeof startMockDrive>>
const run = promisify(execFile)
const file: ExportFile = {
  url: 'https://files.example.test/example.bin?q=signed',
  name: '课件,示例.bin',
  size: '4096',
  origin: 'https://pan.example.test',
  headers: {
    'User-Agent': 'Fixture/1.0',
    Referer: 'https://pan.example.test/share',
    Cookie: 'mock_session=classroom',
    'X-Value': '课堂',
  },
}

beforeAll(async () => { fixture = await startMockDrive() })
afterAll(async () => { await fixture?.close() })

describe('downloader exporters', () => {
  it('sends Aria2 JSON-RPC version and add URI with optional secret and download options', async () => {
    const endpoint = fixture.origin + '/jsonrpc'
    await expect(getAria2Version({ endpoint })).resolves.toEqual({
      ok: true, value: { version: '1.37.0', enabledFeatures: ['HTTPS'] },
    })
    expect(fixture.records.rpc.at(-1)?.body).toMatchObject({
      jsonrpc: '2.0', method: 'aria2.getVersion', params: [],
    })

    await expect(sendAria2({ endpoint, token: 'fixture-aria2-key', dir: '/作业' }, file))
      .resolves.toEqual({ ok: true, value: 'f17e000000000001' })
    expect(fixture.records.rpc.at(-1)?.body).toMatchObject({
      jsonrpc: '2.0', method: 'aria2.addUri',
      params: ['token:fixture-aria2-key', [file.url], {
        out: file.name,
        dir: '/作业',
        'user-agent': 'Fixture/1.0',
        referer: 'https://pan.example.test/share',
        header: [
          'User-Agent: Fixture/1.0', 'Referer: https://pan.example.test/share', 'Cookie: mock_session=classroom',
          'X-Value: 课堂',
        ],
      }],
    })
    await expect(sendAria2({ endpoint: endpoint + '?case=reject' }, file)).resolves.toEqual({
      ok: false, error: 'rejected',
    })
  })

  it('enforces ABDM exact replies and writes optional folder and source page', async () => {
    const endpoint = fixture.origin
    await expect(pingAbdm({ endpoint })).resolves.toEqual({ ok: true, value: 'pong' })
    expect(fixture.records.rpc.at(-1)).toMatchObject({ path: '/ping', method: 'POST' })
    await expect(sendAbdm({ endpoint, dir: '/作业', key: 'fixture-abdm-key' }, file))
      .resolves.toEqual({ ok: true, value: 'OK' })
    expect(fixture.records.rpc.at(-1)).toMatchObject({
      path: '/start-headless-download', headers: { 'x-api-key': 'fixture-abdm-key' },
      body: {
        downloadSource: {
          name: file.name, description: 'LinkSwift', link: file.url,
          headers: file.headers, downloadPage: file.headers?.Referer,
        },
        name: file.name, startDownload: true, folder: '/作业',
      },
    })
    await sendAbdm({ endpoint }, { ...file, headers: {} })
    expect(fixture.records.rpc.at(-1)?.body).toEqual({
      downloadSource: { name: file.name, description: 'LinkSwift', link: file.url, headers: {} },
      name: file.name, startDownload: true,
    })
    await expect(sendAbdm({ endpoint }, file, async () => new Response('OK\n')))
      .resolves.toEqual({ ok: false, error: 'malformed' })
  })

  it('serializes IDM UTF-8 fields and keeps sequences ordered across calls', async () => {
    const nameLength = Buffer.byteLength(file.name)
    const headerText = Object.entries(file.headers ?? {}).map(([name, value]) => name + ': ' + value).join('\n') + '\n'
    const urlLength = Buffer.byteLength(file.url)
    expect(serializeIdm(file, 7, 1770000000000)).toBe(
      `MSG#7#13#1#10241:1007:0:1770000000000:0:1:2:4096:0,4=3:BIN,6=${urlLength}:${file.url},` +
      `7=24:https://pan.example.test,11=${Buffer.byteLength(headerText)}:${headerText},100=${nameLength}:${file.name},122=1:4;`,
    )

    const config = { endpoint: fixture.origin, clientId: 'fixture-idm', seq: 7 }
    const send = createIdmExporter(config)
    const [first, second] = await Promise.all([send(file), send({ ...file, name: '.无扩展' })])
    expect([first, second]).toEqual([{ ok: true, value: 7 }, { ok: true, value: 8 }])
    const secondRequest = fixture.records.rpc.at(-1)
    expect(secondRequest).toMatchObject({ path: '/client/fixture-idm', query: { seq: '8' } })
    expect(secondRequest?.raw).toContain(',4=0,6=')
    await expect(sendIdm(config, file, async () => new Response('17:3;')))
      .resolves.toEqual({ ok: false, error: 'malformed' })
  })

  it('exports BitComet link payload and form, and reports rejection', async () => {
    const address = buildBitCometLink({ ...file, name: '文件:样例.bin' }, { connection: '1', user_agent: 'Override' })
    expect(address.startsWith('bc://http/')).toBe(true)
    expect(Buffer.from(address.slice('bc://http/'.length), 'base64').toString('utf8')).toBe(
      `AA/${encodeURIComponent('文件_样例.bin')}/?url=${encodeURIComponent(file.url)}` +
      '&user_agent=Override&referrer=https%3A%2F%2Fpan.example.test%2Fshare&cookie=mock_session%3Dclassroom&connection=1ZZ',
    )
    const endpoint = fixture.origin + '/panel/task_add_httpftp_result'
    await expect(sendBitComet({
      endpoint, username: '用户', password: '密码', dir: '/作业', fields: { connection: '8' },
    }, file)).resolves.toEqual({ ok: true, value: 'accepted' })
    expect(fixture.records.rpc.at(-1)).toMatchObject({
      headers: {
        authorization: 'Basic ' + Buffer.from('用户:密码').toString('base64'),
        origin: fixture.origin, referer: fixture.origin + '/panel/task_add_httpftp',
      },
      body: {
        url: file.url, file_name: file.name, save_path: '/作业', connection: '8',
        user_agent: 'Fixture/1.0', referrer: 'https://pan.example.test/share', cookie: 'mock_session=classroom',
      },
    })
    await expect(sendBitComet({ endpoint: endpoint + '?case=reject' }, file))
      .resolves.toEqual({ ok: false, error: 'rejected' })
    await expect(sendBitComet({ endpoint }, file, async () => { throw new Error('fixture failure') }))
      .resolves.toEqual({ ok: false, error: 'network' })
  })

  it('returns structured preflight, malformed, HTTP, and timeout errors', async () => {
    const before = fixture.records.rpc.length
    await expect(sendAria2({ endpoint: '' }, file)).resolves.toEqual({ ok: false, error: 'configuration' })
    await expect(sendAria2({ endpoint: fixture.origin }, { ...file, headers: { Cookie: 'x\nInjected: yes' } }))
      .resolves.toEqual({ ok: false, error: 'configuration' })
    expect(fixture.records.rpc).toHaveLength(before)

    const sends = [
      (suffix: string, timeoutMs?: number) => sendAria2({ endpoint: fixture.origin + '/jsonrpc' + suffix, timeoutMs }, file),
      (suffix: string, timeoutMs?: number) => sendAbdm({ endpoint: fixture.origin + '/' + suffix, timeoutMs }, file),
      (suffix: string, timeoutMs?: number) => sendIdm({
        endpoint: fixture.origin + '/' + suffix, clientId: 'fixture-idm', timeoutMs,
      }, file),
      (suffix: string, timeoutMs?: number) => sendBitComet({
        endpoint: fixture.origin + '/panel/task_add_httpftp_result' + suffix, timeoutMs,
      }, file),
    ]
    for (const send of sends) {
      await expect(send('?case=malformed')).resolves.toEqual({ ok: false, error: 'malformed' })
      await expect(send('?case=http')).resolves.toEqual({ ok: false, error: 'http' })
    }
    await expect(Promise.all(sends.map((send) => send('?case=timeout', 100)))).resolves.toEqual(
      sends.map(() => ({ ok: false, error: 'timeout' })),
    )
  })

  it('generates CLI argv and preserves literals in Bash and PowerShell', () => {
    const input = {
      ...file, url: fixture.origin + '/rpc/cli?q=%24legacy',
      name: "课堂'$file&.bin", headers: { 'X-Value': '课堂 "$(printf literal)"' },
    }
    expect(buildCliArgv(input, 'curl')).toEqual([
      'curl', '-L', '-C', '-', '--globoff', '-o', input.name,
      '-H', 'X-Value: 课堂 "$(printf literal)"', '--', input.url,
    ])
    const iri = buildCliArgv(input, 'aria2c')
    expect(iri).toEqual(['aria2c', '--out=' + input.name, '--header=X-Value: 课堂 "$(printf literal)"', '--', input.url])
    const bash = buildCliCommand(input, 'curl', 'bash')
    expect(bash).toContain(`'课堂'"'"'$file&.bin'`)
    const powershell = buildCliCommand(input, 'curl', 'powershell')
    expect(powershell).toBe(
      `curl.exe -L -C - --globoff -o '课堂''$file&.bin' -H 'X-Value: 课堂 "$(printf literal)"' -- '${input.url}'`,
    )
  })

  it.skipIf(process.platform === 'win32')('runs literal arguments and the CLI stub through Bash', async () => {
    const argv = buildCliArgv({
      url: fixture.origin + '/rpc/cli?q=%24legacy',
      name: "课堂'$file&.bin", headers: { 'X-Value': '课堂 "$(printf literal)"' },
    }, 'aria2c')
    const script = 'printf "%s\\0" ' + serializeCli(argv.slice(1), 'bash')
    const execution = await run('/bin/bash', ['-c', script])
    expect(execution.stdout.split('\0').slice(0, -1)).toEqual(argv.slice(1))
    const command = buildCliCommand({
      url: fixture.origin + '/rpc/cli', name: '/dev/null', headers: { 'X-Value': 'fixture cli' },
    }, 'curl', 'bash')
    await run('/bin/bash', ['-c', command])
    expect(fixture.records.rpc.at(-1)).toMatchObject({ path: '/rpc/cli', headers: { 'x-value': 'fixture cli' } })
  })

  it('joins saveDir and relativePath cleanly across POSIX, Windows, CLI and RPC probes', async () => {
    expect(joinSaveDirectory('/downloads', 'Course/Week 1')).toBe('/downloads/Course/Week 1')
    expect(joinSaveDirectory('D:\\Downloads\\', 'Course/Week 1')).toBe('D:\\Downloads\\Course\\Week 1')
    expect(joinSaveDirectory('/downloads', '../escape')).toBeNull()
    expect(joinSaveDirectory('relative', 'sub')).toBeNull()

    const nested: ExportFile = { ...file, saveDir: '/作业', relativePath: '数学/第一讲' }
    expect(buildCliCommand(nested, 'aria2c', 'bash')).toContain(`-d '/作业/数学/第一讲'`)
    expect(buildCliCommand(nested, 'curl', 'bash')).toMatch(/^cd -- '\/作业\/数学\/第一讲' && curl /)

    await expect(sendAria2({ endpoint: fixture.origin + '/jsonrpc' }, nested)).resolves.toEqual({
      ok: true, value: 'f17e000000000001',
    })
    expect(fixture.records.rpc.at(-1)?.body).toMatchObject({
      params: [[nested.url], expect.objectContaining({ dir: '/作业/数学/第一讲' })],
    })
    await expect(probeIdm({ endpoint: fixture.origin, clientId: 'fixture-idm' }, async () =>
      new Response('', { status: 405 }))).resolves.toEqual({ ok: true, value: 'reachable' })
    await expect(probeBitComet({ endpoint: fixture.origin + '/panel/task_add_httpftp_result' }, async () =>
      new Response('ok', { status: 200 }))).resolves.toEqual({ ok: true, value: 'reachable' })
  })
})
