import { expect, it } from 'vitest'
import { MAX_UINT, isEnvelope, isRelativePath, isReply, isSource, parseProtocolJson, type Reply, type Request } from '../../src/index'
import { validateV1 } from '../../schema/validate'

const id = 'be80ef74-3591-4235-b9b5-8af5e295dbd0'
const request = { v: 1, id, jobId: id, op: 'chunks', from: 4, limit: 1 } as const
const chunk = { index: 4, start: '9', end: '10', attempts: 0, state: 'pending' }

it('checks cursor, ordering, UInt offsets and correlated limits', () => {
  const page = { v: 1, id, ok: true, chunks: [chunk], next: 5 }
  expect(validateV1(page, request)).toBe(true)
  expect(validateV1({ ...page, chunks: [], next: null }, request)).toBe(true)
  for (const invalid of [
    { ...page, next: 4 },
    { ...page, chunks: [{ ...chunk, start: '11' }] },
    { ...page, chunks: [chunk, chunk], next: null },
    { ...page, chunks: [], next: 1 },
    { ...page, chunks: Array.from({ length: 257 }, (_, index) => ({ ...chunk, index })), next: null },
  ]) {
    expect(isReply(invalid)).toBe(false)
    expect(validateV1(invalid)).toBe(false)
  }
  expect(validateV1(page, { ...request, from: 5 })).toBe(false)
  const two = { ...page, chunks: [chunk, { ...chunk, index: 5 }], next: 6 }
  expect(validateV1(two)).toBe(true)
  expect(validateV1(two, request)).toBe(false)
})

it('rejects isolated surrogates in keys and values while preserving literal escapes', () => {
  for (const text of ['"\\ud800"', '{"\\udc00":0}', '"\ud800"', '"\\ud800\\ud800"']) {
    expect(() => parseProtocolJson(text)).toThrow(SyntaxError)
  }
  expect(parseProtocolJson('"\\ud83d\\ude00"')).toBe('😀')
  expect(parseProtocolJson('"\\\\ud800"')).toBe('\\ud800')
})

it('counts mixed UTF-8 segments and serialized cookie bytes', () => {
  const path = 'dir/' + '界'.repeat(83) + '😀é'
  expect(isRelativePath(path)).toBe(true)
  expect(isRelativePath(path + 'a')).toBe(false)
  const source = { url: 'https://example.org/', headers: [], cookies: [{ name: 'a', value: 'x'.repeat(32766) }] }
  expect(isSource(source)).toBe(true)
  source.cookies[0].value += 'x'
  expect(isSource(source)).toBe(false)
  expect(isSource({ ...source, cookies: Array(257).fill({ name: 'a', value: 'b' }) })).toBe(false)
})

it('applies byte limits to mixed-width segments and cookie separators on the wire', () => {
  const source = { url: 'https://example.org', headers: [], cookies: [{ name: 'a', value: 'x'.repeat(32761) }, { name: 'b', value: 'y' }] }
  const spec = { jobId: id, provider: 'quark', fileId: 'abc', fileName: 'file.bin', expectedBytes: null, expectedSha256: null }
  const request = { v: 1, id, op: 'submit', spec, source }
  const path = 'folder/' + 'a界'.repeat(63) + 'éz'
  expect(validateV1({ ...request, spec: { ...spec, relativePath: path } })).toBe(true)
  expect(validateV1({ ...request, spec: { ...spec, relativePath: path + 'a' } })).toBe(false)
  source.cookies[1].value += 'x'
  expect(validateV1(request)).toBe(false)
})

const base = { v: 1, id } as const
const success = { ...base, ok: true } as const
const jobId = 'e74381f7-1d14-49bc-bc52-a22eb377d0d9'
const config = { maxBytesPerSec: '0', concurrencyPreset: 'balanced', proxyUrl: 'system' } as const
const info = {
  engineVersion: '1.2.3', protocolVersion: 1, platform: 'linux', arch: 'amd64',
  capabilities: ['mirrors', 'set_priority'], config,
} as const
const snapshot = {
  jobId, seq: '1', phase: 'queued', mode: 'unknown', committedBytes: '0', totalBytes: null,
  bytesPerSecond: 0, etaSeconds: null, chunkCounts: { pending: 0, inFlight: 0, committed: 0 },
  sha256: null, error: null, priority: 'high',
} as const
const source = { url: 'https://origin.example/file', headers: [], cookies: [] }
const spec = {
  jobId, provider: 'quark', fileId: 'abc', fileName: 'file.bin', expectedBytes: null, expectedSha256: 'a'.repeat(64),
} as const

function check(value: unknown, valid: boolean) {
  expect(isEnvelope(value), JSON.stringify(value)).toBe(valid)
  expect(validateV1(value), JSON.stringify(value)).toBe(valid)
}

const exchanges: [Request, Reply][] = [
  [{ ...base, op: 'get_info' }, { ...success, info }],
  [{ ...base, op: 'get_config' }, { ...success, config }],
  [{ ...base, op: 'set_config', config: { proxyUrl: 'system' } }, { ...success, config }],
  [{ ...base, op: 'reveal_in_folder', jobId }, { ...success, revealed: true, path: '/tmp/file.bin' }],
  [{ ...base, op: 'set_priority', jobId, priority: 'high' }, { ...success, snapshot }],
  [{ ...base, op: 'pause_all' }, { ...success, affected: 0 }],
  [{ ...base, op: 'clear_history' }, { ...success, cleared: Number.MAX_SAFE_INTEGER }],
  [{ ...base, op: 'pick_directory' }, { ...success, cancelled: false, path: '/tmp' }],
]

const cases = exchanges.map(([command, reply]) => ({ op: command.op, command, reply }))
it.each(cases)('correlates $op requests with only the corresponding success shape', ({ command, reply }) => {
  check(command, true)
  check(reply, true)
  check({ ...command, extra: 1 }, false)
  check({ ...reply, extra: 1 }, false)
  expect(validateV1({ ...reply, id: jobId }, command)).toBe(false)
  expect(validateV1({ ...base, ok: false, error: 'DISK_FULL' }, command)).toBe(true)
  for (const [, candidate] of exchanges) {
    const matches = candidate === reply || ('config' in candidate && 'config' in reply)
    expect(isReply(candidate, command)).toBe(matches)
    expect(validateV1(candidate, command)).toBe(matches)
  }
})

it('requires job IDs and priority, and rejects mismatched jobs', () => {
  for (const fields of [
    { op: 'reveal_in_folder' }, { op: 'reveal_in_folder', jobId: 'bad' },
    { op: 'set_priority', jobId }, { op: 'set_priority', priority: 'high' },
    { op: 'set_priority', jobId: 'bad', priority: 'normal' }, { op: 'set_priority', jobId, priority: 'low' },
    { op: 'set_config' },
  ]) check({ ...base, ...fields }, false)
  const command = { ...base, op: 'set_priority', jobId, priority: 'normal' } as const
  check(command, true)
  expect(validateV1({ ...success, snapshot: { ...snapshot, jobId: id } }, command)).toBe(false)
})

it('distinguishes nonempty patches from full configurations and validates nested engine info', () => {
  for (const patch of [
    { maxBytesPerSec: MAX_UINT }, { concurrencyPreset: 'conservative' }, { proxyUrl: '' },
    { maxBytesPerSec: '1', concurrencyPreset: 'aggressive' },
  ]) {
    check({ ...base, op: 'set_config', config: patch }, true)
    check({ ...success, config: patch }, false)
    check({ ...success, info: { ...info, config: patch } }, false)
  }
  check({ ...base, op: 'set_config', config }, true)
  for (const patch of [
    {}, null, [], { ...config, extra: 1 }, { maxBytesPerSec: 1 }, { maxBytesPerSec: '01' },
    { maxBytesPerSec: '9223372036854775808' }, { concurrencyPreset: 'fast' }, { proxyUrl: null },
  ]) check({ ...base, op: 'set_config', config: patch }, false)
  for (const fields of [
    { protocolVersion: 2 }, { engineVersion: 1 }, { platform: null }, { arch: '\ud800' },
    { capabilities: 'a' }, { capabilities: ['a', 1] }, { extra: true }, { config: { ...config, proxyUrl: 'ftp://x' } },
  ]) check({ ...success, info: { ...info, ...fields } }, false)
})

it('allows only credential-free proxy URLs, with a 512-code-point limit', () => {
  const prefix = 'https://proxy.example/'
  const limit = prefix + '😀'.repeat(512 - prefix.length)
  for (const proxyUrl of ['', 'system', 'http://localhost:8080', 'https://proxy.example/a@b', 'SOCKS5://[::1]:1080', limit]) {
    check({ ...success, config: { ...config, proxyUrl } }, true)
  }
  for (const proxyUrl of [
    limit + 'a', 'SYSTEM', 'socks4://localhost', 'proxy.example:8080', 'http://', 'https:///path',
    'http://user@host', 'https://user:pass@host', 'socks5://:pass@host', 'http://@host',
    'http://[oops]', 'socks5://host:65536', 'https://host:0', 'http://host/%zz',
    ' https://host', 'https://host/a b', prefix + '\t', prefix + '\n', prefix + '\0',
    prefix + '\u0085', prefix + '\u00a0', prefix + '\u3000',
  ]) check({ ...base, op: 'set_config', config: { proxyUrl } }, false)
})

it('requires nonnegative safe integer counts and literal reveal success', () => {
  for (const key of ['affected', 'cleared']) {
    for (const count of [0, Number.MAX_SAFE_INTEGER]) check({ ...success, [key]: count }, true)
    for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, '0', null]) {
      check({ ...success, [key]: count }, false)
    }
  }
  for (const fields of [
    { revealed: false, path: '/tmp' }, { revealed: true }, { revealed: true, path: null },
    { path: '/tmp' }, { path: '/tmp', revealed: true, cancelled: false }, { info, config },
    { affected: 0, cleared: 0 }, { error: 'DISK_FULL' },
  ]) check({ ...success, ...fields }, false)
  check({ ...base, ok: false, error: 'DISK_FULL' }, true)
  check({ ...base, ok: false, error: 'DISK_FULLL' }, false)
})

it.each([['sha256', 64], ['sha1', 40], ['md5', 32]] as const)('checks %s in specs and snapshots', (algorithm, size) => {
  const value = 'a'.repeat(size)
  function checkHash(hash: unknown, valid: boolean) {
    check({ ...base, op: 'submit', source, spec: { ...spec, expectedHash: hash } }, valid)
    check({ ...success, snapshot: { ...snapshot, verifiedHash: hash } }, valid)
  }
  checkHash(null, true)
  checkHash({ algorithm, value }, true)
  for (const invalid of [
    { algorithm, value: value.slice(1) }, { algorithm, value: value + '0' }, { algorithm, value: value.toUpperCase() },
    { algorithm, value: 'g' + value.slice(1) }, { algorithm, value, extra: true }, { algorithm: 'sha512', value },
    { algorithm }, { value }, { algorithm, value: 0 }, value,
  ]) checkHash(invalid, false)
})

it('requires agreement only when both SHA-256 values are present', () => {
  const expectedHash = { algorithm: 'sha256', value: 'b'.repeat(64) }
  const submit = { ...base, op: 'submit', source }
  check({ ...submit, spec: { ...spec, expectedHash } }, false)
  check({ ...submit, spec: { ...spec, expectedHash, expectedSha256: null } }, true)
})

it('checks mirrors with the source URL rules on both submit and resume', () => {
  const eight = Array.from({ length: 8 }, (_, i) => 'https://mirror.example/' + i)
  for (const command of [{ ...base, op: 'submit', spec }, { ...base, op: 'resume', jobId }]) {
    for (const mirrors of [[], eight, ['http://[::1]:8080/file', 'https://backup.example/%25']]) {
      check({ ...command, source: { ...source, mirrors } }, true)
    }
    for (const mirrors of [
      null, 'https://a', [1], [...eight, 'https://ninth.example'], [eight[0], eight[0]],
      ['ftp://host'], ['socks5://host'], ['http://user@host'], ['http://[bad]'], ['https://host/%'],
    ]) check({ ...command, source: { ...source, mirrors } }, false)
  }
})

it('checks conflict policy and priority in jobs and progress, including skipped files and disk errors', () => {
  for (const [fields, valid] of [
    [{ conflictPolicy: 'skip', priority: 'high' }, true], [{ conflictPolicy: 'overwrite' }, true],
    [{ conflictPolicy: 'rename', priority: 'normal' }, true], [{ priority: 'normal' }, true],
    [{ conflictPolicy: 'replace' }, false], [{ priority: null }, false],
    [{ priority: 'urgent' }, false], [{ conflictPolicy: null }, false],
  ] as const) {
    check({ ...base, op: 'submit', source, spec: { ...spec, ...fields } }, valid)
    check({ v: 1, event: 'progress', snapshot: { ...snapshot, ...fields } }, valid)
  }
  for (const skippedExisting of [true, false, 0, null, 'true']) {
    check({ ...success, snapshot: { ...snapshot, skippedExisting } }, typeof skippedExisting === 'boolean')
  }
  check({ ...success, snapshot: { ...snapshot, error: 'DISK_FULL' } }, true)
  check({ ...success, snapshot: { ...snapshot, error: 'FULL' } }, false)
})
