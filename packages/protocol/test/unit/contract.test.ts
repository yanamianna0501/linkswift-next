import { expect, it } from 'vitest'
import { isRelativePath, isReply, isSource, parseProtocolJson } from '../../src/index'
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
