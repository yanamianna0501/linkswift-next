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

  it('rejects outbound non-envelopes', () => {
    expect(() => encodeFrame({ v: 1, op: 'get' })).toThrow(TypeError)
  })
})
