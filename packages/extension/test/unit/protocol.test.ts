import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import {
  MAX_FRAME_BYTES,
  MAX_UINT,
  decodeFrame,
  encodeFrame,
  isEnvelope,
  isEvent,
  isReply,
  isRequest,
  isSource,
  isUInt,
} from '@linkswift/protocol'
import type { Request } from '@linkswift/protocol'

const schemaDir = new URL('../../../protocol/schema/', import.meta.url)
const fixtureDir = new URL('../../../protocol/fixtures/', import.meta.url)
const guards = { request: isRequest, reply: isReply, event: isEvent }
type Kind = keyof typeof guards

const envelopes: { name: string; kind: Kind; valid: boolean; value: unknown }[] =
  JSON.parse(readFileSync(new URL('envelopes.json', fixtureDir), 'utf8'))
const frames: { name: string; kind: Kind; valid: boolean; file: string }[] =
  JSON.parse(readFileSync(new URL('frames.json', fixtureDir), 'utf8'))
const schema = JSON.parse(readFileSync(new URL('v1.json', schemaDir), 'utf8'))
const ajv = new Ajv2020({ strict: true })
const validate = ajv.compile(schema)
const validateUInt = ajv.compile({ $ref: `${schema.$id}#/$defs/UInt` })

describe('protocol envelopes', () => {
  it.each(envelopes)('$name', ({ kind, valid, value }) => {
    expect(guards[kind](value)).toBe(valid)
    expect(isEnvelope(value)).toBe(valid)
    expect(validate(value), JSON.stringify(validate.errors)).toBe(valid)
  })

  it('matches the schema on either side of each signed 64-bit boundary prefix', () => {
    const maximum = BigInt(MAX_UINT)
    for (let digits = 0; digits < MAX_UINT.length; digits++) {
      const step = 10n ** BigInt(digits)
      const prefix = (maximum / step) * step
      for (const value of [prefix - 1n, prefix, prefix + 1n, prefix + step]) {
        const inRange = value >= 0n && value <= maximum
        expect(isUInt(String(value))).toBe(inRange)
        expect(validateUInt(String(value))).toBe(inRange)
      }
    }
  })

  it('checks that a syntactically absolute source URL can be parsed', () => {
    expect(isSource({ url: 'http://[not-ipv6]/file', headers: [], cookies: [] })).toBe(false)
    expect(isSource({ url: 'https://[::1]:443/file', headers: [], cookies: [] })).toBe(true)
  })

  it.each(['%', '%a', '%zz', '%0g'])('rejects malformed percent escape %s in a source URL', escape => {
    const source = { url: 'https://example.org/a' + escape, headers: [], cookies: [] }
    expect(isSource(source)).toBe(false)
    expect(isSource({ ...source, url: 'https://example.org/%25%2F%FF' })).toBe(true)
  })

  it('counts Unicode code points in the saveDir limit', () => {
    const submit = envelopes.find(item => item.name === 'submit')?.value
    if (!isRequest(submit) || submit.op !== 'submit') throw new Error('Missing submit fixture')
    const boundary = '/' + '🍃'.repeat(4095)
    for (const [saveDir, valid] of [[boundary, true], [boundary + 'a', false]] as const) {
      const request = { ...submit, spec: { ...submit.spec, saveDir } }
      expect(isRequest(request)).toBe(valid)
      expect(validate(request), JSON.stringify(validate.errors)).toBe(valid)
    }
  })
})

describe('native messaging frames', () => {
  it.each(frames)('$name', ({ name, kind, valid, file }) => {
    const bytes = readFileSync(new URL(file, fixtureDir))
    if (!valid) {
      expect(() => decodeFrame(bytes)).toThrow()
      return
    }

    const value = decodeFrame(bytes)
    expect(guards[kind](value)).toBe(true)
    expect(value).toEqual(envelopes.find(item => item.name === name)?.value)
    expect(Buffer.from(encodeFrame(value))).toEqual(bytes)
  })

  it.each([
    ['"v":1', '"v":2,"v":1'],
    ['"fileId":', '"fileId":0,"fileId":'],
    ['"url":', '"u\\u0072l":null,"url":'],
    ['"name":', '"name":false, "\\u006eame":'],
  ])('rejects duplicate raw keys at %s even when JSON.parse would produce a valid envelope', (key, repeated) => {
    const submit = envelopes.find(item => item.name === 'submit')!.value
    const body = Buffer.from(JSON.stringify(submit).replace(key, repeated))
    const frame = Buffer.alloc(body.length + 4)
    frame.writeUInt32LE(body.length)
    body.copy(frame, 4)
    expect(JSON.parse(body.toString())).toEqual(submit)
    expect(() => decodeFrame(frame)).toThrow(SyntaxError)
  })

  it('encodes and decodes exactly the UTF-8 byte limit', () => {
    const submit = envelopes.find(item => item.name === 'submit')?.value
    if (!isRequest(submit) || submit.op !== 'submit') throw new Error('Missing submit fixture')

    const request: Request = { ...submit, spec: { ...submit.spec, fileName: '' } }
    const remainingBytes = MAX_FRAME_BYTES - (encodeFrame(request).byteLength - 4)
    request.spec.fileName = '🍃'.repeat(Math.floor(remainingBytes / 4)) + 'a'.repeat(remainingBytes % 4)
    const encoded = encodeFrame(request)
    expect(encoded.byteLength).toBe(MAX_FRAME_BYTES + 4)
    expect(encoded.subarray(0, 4)).toEqual(new Uint8Array([0, 0, 16, 0]))
    expect(decodeFrame(encoded)).toEqual(request)

    request.spec.fileName += 'é'
    expect(() => encodeFrame(request)).toThrow(RangeError)
  })

  it('matches Go at the escaped separator boundary and rejects one extra byte', () => {
    const { id, token, repeat, padding, payloadSha256 } =
      JSON.parse(readFileSync(new URL('frame-boundary.json', fixtureDir), 'utf8'))
    const request = { v: 1, id, op: 'pick_directory', title: token.repeat(repeat) + padding }
    const frame = encodeFrame(request)
    expect(frame.byteLength).toBe(MAX_FRAME_BYTES + 4)
    expect(createHash('sha256').update(frame.subarray(4)).digest('hex')).toBe(payloadSha256)
    expect(decodeFrame(frame)).toEqual(request)
    expect(() => encodeFrame({ ...request, title: request.title + 'a' })).toThrow(RangeError)
  })

  it('rejects outbound non-envelopes', () => {
    expect(() => encodeFrame({ v: 1, op: 'get' })).toThrow(TypeError)
  })
})

describe('v1 extensions on the wire', () => {
  const submit = envelopes.find(item => item.name === 'submit')?.value
  const progress = envelopes.find(item => item.name === 'progress')?.value
  if (!isRequest(submit) || submit.op !== 'submit' || !isEvent(progress)) throw new Error('Missing v1 fixtures')
  const { id, source, spec } = submit
  const { jobId } = spec
  const { snapshot } = progress
  const base = { v: 1, id } as const
  const success = { ...base, ok: true } as const
  const config = { maxBytesPerSec: MAX_UINT, concurrencyPreset: 'aggressive', proxyUrl: 'socks5://[::1]:1080' }
  const info = { engineVersion: '1.2.3', protocolVersion: 1, platform: 'darwin', arch: 'arm64', capabilities: [], config }

  function checkWire(value: unknown, valid: boolean) {
    expect(validate(value), JSON.stringify(value)).toBe(valid)
    expect(isEnvelope(value), JSON.stringify(value)).toBe(valid)
    if (valid) expect(decodeFrame(encodeFrame(value))).toEqual(value)
    else expect(() => encodeFrame(value)).toThrow(TypeError)
  }

  it('round-trips strict requests and rejects extraneous or missing fields', () => {
    for (const fields of [
      { op: 'get_info' }, { op: 'get_config' }, { op: 'pause_all' }, { op: 'clear_history' },
      { op: 'reveal_in_folder', jobId }, { op: 'set_priority', jobId, priority: 'normal' },
      { op: 'set_config', config }, { op: 'set_config', config: { proxyUrl: 'system' } },
    ]) {
      checkWire({ ...base, ...fields }, true)
      checkWire({ ...base, ...fields, path: '/tmp' }, false)
    }
    for (const fields of [
      { op: 'get_info', jobId }, { op: 'get_config', config }, { op: 'set_config', config: {} },
      { op: 'reveal_in_folder', jobId: 'invalid' }, { op: 'set_priority', jobId, priority: 'low' },
      { op: 'set_priority', jobId }, { op: 'pause_all', jobId }, { op: 'clear_history', cleared: 0 },
    ]) checkWire({ ...base, ...fields }, false)
  })

  it('keeps new success replies distinct from each other and existing replies', () => {
    const payloads = [
      { info }, { config }, { revealed: true, path: '/tmp/test.bin' }, { affected: 3 }, { cleared: 0 },
      { path: '/tmp', cancelled: false }, { snapshot }, { chunks: [], next: null },
    ]
    for (const payload of payloads) {
      checkWire({ ...success, ...payload }, true)
      for (const other of payloads) {
        if (payload !== other) checkWire({ ...success, ...payload, ...other }, false)
      }
    }
    for (const payload of [
      { info: { ...info, protocolVersion: '1' } }, { info: { ...info, capabilities: [1] } },
      { config: { proxyUrl: '' } }, { config: { ...config, extra: 1 } },
      { affected: -1 }, { cleared: 0.1 }, { affected: Number.MAX_SAFE_INTEGER + 1 },
      { revealed: false, path: '/tmp' }, { revealed: true, path: null },
    ]) checkWire({ ...success, ...payload }, false)
    checkWire({ ...base, ok: false, error: 'DISK_FULL' }, true)
    checkWire({ ...base, ok: false, error: 'disk_full' }, false)
  })

  it('checks proxy, concurrency and bandwidth constraints in both patches and full replies', () => {
    const prefix = 'https://proxy.example/'
    const boundary = prefix + 'a'.repeat(512 - prefix.length)
    for (const proxyUrl of ['', 'system', 'http://localhost:3128', boundary, config.proxyUrl]) {
      checkWire({ ...base, op: 'set_config', config: { proxyUrl } }, true)
    }
    for (const patch of [
      { proxyUrl: boundary + 'a' }, { proxyUrl: 'http://user:pass@localhost' }, { proxyUrl: 'socks5://user@localhost' },
      { proxyUrl: 'ftp://localhost' }, { proxyUrl: 'https://host:65536' }, { proxyUrl: prefix + '\u00a0' },
      { proxyUrl: prefix + '\u0080' }, { proxyUrl: prefix + '\n' }, { concurrencyPreset: 'auto' },
      { maxBytesPerSec: '9223372036854775808' }, { maxBytesPerSec: 1 },
    ]) {
      checkWire({ ...base, op: 'set_config', config: patch }, false)
      checkWire({ ...success, config: { ...config, ...patch } }, false)
    }
  })

  it('extends the original submit and progress fixtures without relaxing their field checks', () => {
    for (const [algorithm, size] of [['sha256', 64], ['sha1', 40], ['md5', 32]] as const) {
      const hash = { algorithm, value: 'a'.repeat(size) }
      const policy = { priority: 'high', conflictPolicy: 'skip' }
      checkWire({ ...submit, spec: { ...spec, ...policy, expectedHash: hash } }, true)
      checkWire({ ...progress, snapshot: { ...snapshot, ...policy, verifiedHash: hash, skippedExisting: true } }, true)
      for (const invalid of [{ algorithm, value: 'A'.repeat(size) }, { algorithm, value: hash.value + '0' }, { ...hash, extra: 0 }]) {
        checkWire({ ...submit, spec: { ...spec, expectedHash: invalid } }, false)
        checkWire({ ...progress, snapshot: { ...snapshot, verifiedHash: invalid } }, false)
      }
    }
    const mismatch = { algorithm: 'sha256', value: 'b'.repeat(64) }
    expect(() => encodeFrame({ ...submit, spec: { ...spec, expectedHash: mismatch } })).toThrow(TypeError)
    checkWire({ ...progress, snapshot: { ...snapshot, verifiedHash: null, skippedExisting: false, error: 'DISK_FULL' } }, true)
    checkWire({ ...progress, snapshot: { ...snapshot, skippedExisting: 1 } }, false)
    for (const fields of [{ priority: 'urgent' }, { conflictPolicy: 'ask' }]) {
      checkWire({ ...submit, spec: { ...spec, ...fields } }, false)
      checkWire({ ...progress, snapshot: { ...snapshot, ...fields } }, false)
    }
    const eight = Array.from({ length: 8 }, (_, index) => 'https://mirror.example/' + index)
    checkWire({ ...submit, source: { ...source, mirrors: eight } }, true)
    for (const mirrors of [[...eight, 'http://ninth'], [eight[1], eight[1]], ['socks5://host'], ['https://host/%zz']]) {
      checkWire({ ...submit, source: { ...source, mirrors } }, false)
    }
  })
})
