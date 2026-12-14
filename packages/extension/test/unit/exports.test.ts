import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startMockDrive } from '../../../../mock-drive/src/server.mjs'
import {
  buildBitCometLink, buildCliArgv, buildCliCommand, createIdmExporter, getAria2Version, pingAbdm,
  probeBitComet, probeIdm, sendAbdm, sendAria2, sendBitComet, sendIdm, serializeCli, serializeIdm,
} from '../../src/exports'
import type { ExportFile } from '../../src/exports'
import { joinSaveDirectory } from '../../src/exports/common'

let fixture: Awaited<ReturnType<typeof startMockDrive>>
const run = promisify(execFile)
const windows = process.platform === 'win32'
const hasPwsh = windows && spawnSync('pwsh.exe', ['-NoProfile', '-Command', 'exit 0']).status === 0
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

describe('downloader exporters', () => {
  beforeAll(async () => { fixture = await startMockDrive() })
  afterAll(async () => { await fixture?.close() })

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
    const name = "文件&样例'`.bin"
    const address = buildBitCometLink({ ...file, name }, { connection: '1', user_agent: 'Override' })
    expect(address.startsWith('bc://http/')).toBe(true)
    expect(Buffer.from(address.slice('bc://http/'.length), 'base64').toString('utf8')).toBe(
      `AA/${encodeURIComponent(name)}/?url=${encodeURIComponent(file.url)}` +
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

  it('accepts nested relative paths in RPC exports without a base directory', async () => {
    const input = { ...file, relativePath: '数学/第一讲', saveDir: '' }
    const endpoint = fixture.origin
    await sendAria2({ endpoint }, input)
    expect(fixture.records.rpc.at(-1)?.body).toMatchObject({
      params: [[input.url], expect.objectContaining({ dir: '数学/第一讲' })],
    })
    await sendAbdm({ endpoint }, input)
    expect(fixture.records.rpc.at(-1)?.body).toMatchObject({ folder: '数学/第一讲' })
    await sendBitComet({ endpoint }, input)
    expect(fixture.records.rpc.at(-1)?.body).toMatchObject({ save_path: '数学/第一讲' })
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

  it.skipIf(process.platform === 'win32')('runs curl against the CLI stub', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'linkswift-cli-'))
    const input = {
      url: fixture.origin + '/rpc/cli', name: 'output.bin', headers: { 'X-Value': 'fixture cli' },
      relativePath: "Course\\Week '1",
    }
    try {
      await run('/bin/bash', ['-c', buildCliCommand(input, 'curl', 'bash')], { cwd })
      expect(fixture.records.rpc.at(-1)).toMatchObject({ path: '/rpc/cli', headers: { 'x-value': 'fixture cli' } })
      expect(JSON.parse(await readFile(join(cwd, 'Course', "Week '1", input.name), 'utf8'))).toEqual({ ok: true })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('export preflight and CLI commands', () => {
  it.each(['gid-1', '1234567890abcdef0', '0000000000000000', 'gggggggggggggggg', 123, null])(
    'rejects malformed Aria2 GID %j', async result => {
      const response = await sendAria2({ endpoint: 'http://127.0.0.1/jsonrpc' }, file, async (_url, init) =>
        Response.json({ jsonrpc: '2.0', id: JSON.parse(String(init.body)).id, result }))
      expect(response).toEqual({ ok: false, error: 'malformed' })
    },
  )

  it.each([
    '', '.', '..', '../escape', 'dir/file', 'dir\\file', 'CON', 'nul', 'COM1.txt', 'lpt².log',
    'AUX .txt', 'CONIN$', 'CONOUT$.txt', 'drive:stream', 'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b',
    'a\0b', 'a\nb', 'a\u0001b', 'a\u007fb', 'a\u0085b', 'end.', 'end ', '例'.repeat(86), '\ud800',
  ].map((name) => [JSON.stringify(name), name]))('rejects unsafe filename %s in every exporter', async (_label, name) => {
    const invalid = { ...file, name }
    const endpoint = 'http://127.0.0.1:8080'
    const fetcher = vi.fn()
    expect(() => buildCliCommand(invalid, 'curl', 'bash')).toThrow(RangeError)
    expect(() => buildCliArgv(invalid, 'aria2c', 'powershell')).toThrow(RangeError)
    expect(() => serializeIdm(invalid, 1)).toThrow(RangeError)
    expect(() => buildBitCometLink(invalid)).toThrow(RangeError)
    const results = await Promise.all([
      sendAria2({ endpoint }, invalid, fetcher),
      sendAbdm({ endpoint }, invalid, fetcher),
      sendIdm({ endpoint, clientId: 'fixture-idm' }, invalid, fetcher),
      sendBitComet({ endpoint }, invalid, fetcher),
    ])
    for (const result of results) expect(result).toEqual({ ok: false, error: 'configuration' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('validates the BitComet filename override', async () => {
    const fields = { file_name: 'NUL.txt' }
    const fetcher = vi.fn()
    expect(() => buildBitCometLink(file, fields)).toThrow(RangeError)
    const endpoint = 'http://127.0.0.1:8080'
    await expect(sendBitComet({ endpoint, fields }, file, fetcher))
      .resolves.toEqual({ ok: false, error: 'configuration' })
    expect(fetcher).not.toHaveBeenCalled()
    await expect(sendBitComet({ endpoint, fields: { file_name: '.课件.bin' } }, file, async (_url, init) => {
      expect(init.body).toBeInstanceOf(URLSearchParams)
      expect((init.body as URLSearchParams).get('file_name')).toBe('.课件.bin')
      return new Response('Add task successfully!')
    })).resolves.toEqual({ ok: true, value: 'accepted' })
  })

  it('generates CLI argv and preserves literals in Bash and PowerShell', () => {
    const input = {
      ...file, url: file.url + '&q=%24legacy',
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
    expect(buildCliCommand(input, 'curl', 'powershell')).toContain(
      String.raw`-FilePath 'curl.exe' -ArgumentList '-L -C - --globoff -o 课堂''$file&.bin -H "X-Value: 课堂 \"$(printf literal)\"" -- ${input.url}'`,
    )
    expect(buildCliCommand(input, 'aria2c', 'powershell')).toContain(
      String.raw`-FilePath 'aria2c' -ArgumentList '--out=课堂''$file&.bin "--header=X-Value: 课堂 \"$(printf literal)\"" -- ${input.url}'`,
    )
  })

  it('encodes empty arguments, typographic quotes and backslashes for Windows native programs', () => {
    const args = ['', 'a“b”’, $x & `', String.raw`a\"b`, 'end with slash\\', 'plain\\']
    expect(serializeCli(['tool.exe', ...args], 'powershell')).toBe(
      '$LASTEXITCODE = (Start-Process -FilePath \'tool.exe\' -ArgumentList \'"" "a“b”’’, $x & `" ' +
      String.raw`"a\\\"b" "end with slash\\" plain` + "\\' " +
      '-WorkingDirectory $PWD.ProviderPath -NoNewWindow -Wait -PassThru -ErrorAction Stop).ExitCode',
    )
  })

  it.each(['a'.repeat(255), '例'.repeat(85), '.hidden', "课堂'$file&.bin"])('accepts portable filename %s', (name) => {
    expect(buildCliArgv({ ...file, name }, 'curl')).toContain(name)
  })

  async function checkPowerShellExport(shell: string) {
    const args = ['', 'a“b”’, $x & `', String.raw`a\"b`, 'end with slash\\', 'plain\\']
    const native = serializeCli([process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...args], 'powershell')
    const curl = buildCliCommand({ ...file, relativePath: "Course\\Week [1]'s" }, 'curl', 'powershell')
    const script = [
      'function Start-Process {',
      '  [CmdletBinding()] param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$NoNewWindow, [switch]$Wait, [switch]$PassThru)',
      "  [IO.File]::WriteAllText([IO.Path]::Combine($WorkingDirectory, 'called'), $FilePath)",
      '  [pscustomobject]@{ ExitCode = 0 }',
      '}',
      curl,
      'Remove-Item Function:\\Start-Process',
      native,
      'exit $LASTEXITCODE',
    ].join('\n')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const cwd = await mkdtemp(join(tmpdir(), 'linkswift-powershell-'))
    try {
      const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { cwd })
      expect(JSON.parse(stdout)).toEqual(args)
      expect(await readFile(join(cwd, 'Course', "Week [1]'s", 'called'), 'utf8')).toBe('curl.exe')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }

  it.runIf(windows)('creates directories and passes literal native arguments through Windows PowerShell 5.1', async () => {
    await checkPowerShellExport('powershell.exe')
  })

  it.runIf(hasPwsh)('creates directories and passes literal native arguments through PowerShell 7', async () => {
    await checkPowerShellExport('pwsh.exe')
  })

  it.skipIf(process.platform === 'win32')('runs literal arguments and creates nested directories before curl in Bash', async () => {
    const argv = buildCliArgv({
      url: file.url + '&q=%24legacy',
      name: "课堂'$file&.bin", headers: { 'X-Value': '课堂 "$(printf literal)"' },
    }, 'aria2c')
    const script = 'printf "%s\\0" ' + serializeCli(argv.slice(1), 'bash')
    const execution = await run('/bin/bash', ['-c', script])
    expect(execution.stdout.split('\0').slice(0, -1)).toEqual(argv.slice(1))
    const cwd = await mkdtemp(join(tmpdir(), 'linkswift-cli-'))
    const input = {
      url: file.url, name: 'output.bin', headers: { 'X-Value': 'fixture cli' },
      relativePath: "Course\\Week '1",
    }
    try {
      const stub = 'curl() { printf "%s\\0" "$@" > output.bin; }\n'
      await run('/bin/bash', ['-c', stub + 'before=$PWD\n' + buildCliCommand(input, 'curl', 'bash') + '\n[[ "$before" == "$PWD" ]]'], { cwd, env: { ...process.env, CDPATH: '/' } })
      const recorded = await readFile(join(cwd, 'Course', "Week '1", input.name), 'utf8')
      expect(recorded.split('\0').slice(0, -1)).toEqual(buildCliArgv(input, 'curl').slice(1))
      await writeFile(join(cwd, 'blocked'), '')
      const blocked = buildCliCommand({ ...input, relativePath: 'blocked/nested' }, 'curl', 'bash')
      await expect(run('/bin/bash', ['-c', stub + blocked], { cwd })).rejects.toMatchObject({ code: 1 })
      await expect(readFile(join(cwd, input.name))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('rejects protocol-invalid field values on exporter-specific names', () => {
    for (const value of ['a\x01', '\x1f', '\x7f', '\ud800']) {
      expect(() => buildCliArgv({ ...file, headers: { 'X-Custom': value } }, 'curl')).toThrow()
    }
  })

  it('joins saveDir and relativePath cleanly across POSIX and Windows', () => {
    expect(joinSaveDirectory('/downloads', 'Course/Week 1')).toBe('/downloads/Course/Week 1')
    expect(joinSaveDirectory('D:\\Downloads\\', 'Course/Week 1')).toBe('D:\\Downloads\\Course\\Week 1')
    expect(joinSaveDirectory('/downloads', '../escape')).toBeNull()
    expect(joinSaveDirectory('relative', 'sub')).toBeNull()
    expect(joinSaveDirectory(undefined, 'Course\\Week 1')).toBe('Course/Week 1')
    expect(joinSaveDirectory('', 'Course/Week 1')).toBe('Course/Week 1')
    expect(joinSaveDirectory('', '../escape')).toBeNull()
    expect(joinSaveDirectory('', 'Course/\ud800')).toBeNull()
    expect(joinSaveDirectory('', '')).toBeUndefined()

    const nested: ExportFile = { ...file, saveDir: '/作业', relativePath: '数学/第一讲' }
    expect(buildCliCommand(nested, 'aria2c', 'bash')).toContain(`-d '/作业/数学/第一讲'`)
    expect(buildCliCommand(nested, 'curl', 'bash')).toMatch(/^mkdir -p -- '\/作业\/数学\/第一讲' && \(cd -- '\/作业\/数学\/第一讲' && curl /)
    const powershell = buildCliCommand({ ...nested, saveDir: 'D:\\Downloads [1]\\' }, 'curl', 'powershell')
    expect(powershell).toContain('} finally { Pop-Location }')
    expect(powershell).toContain(
      String.raw`::CreateDirectory($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('D:\Downloads [1]\数学\第一讲')); if ($?) { Push-Location -LiteralPath 'D:\Downloads [1]\数学\第一讲' -ErrorAction Stop; try { $LASTEXITCODE`,
    )
    for (const saveDir of ['', undefined]) {
      const relative = { ...nested, saveDir }
      expect(buildCliArgv(relative, 'aria2c').slice(0, 3)).toEqual(['aria2c', '-d', '数学/第一讲'])
      expect(buildCliCommand(relative, 'curl', 'powershell')).toContain("Push-Location -LiteralPath './数学/第一讲'")
    }
  })

  it('probes IDM and BitComet endpoints', async () => {
    const endpoint = 'http://127.0.0.1:8080'
    await expect(probeIdm({ endpoint, clientId: 'fixture-idm' }, async () =>
      new Response('', { status: 405 }))).resolves.toEqual({ ok: true, value: 'reachable' })
    await expect(probeBitComet({ endpoint }, async () =>
      new Response('ok', { status: 200 }))).resolves.toEqual({ ok: true, value: 'reachable' })
  })
})
