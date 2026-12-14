export type UUID = string
export type UInt = string
export type Sha256 = string

export const providers = [
  'baidu', 'aliyun', 'mcloud', 'tcloud', 'xunlei',
  'guangya', 'quark', 'uc', '123pan', 'mockdrive',
] as const
export type Provider = typeof providers[number]

const headerNames = ['user-agent', 'referer', 'authorization'] as const
export type HeaderName = typeof headerNames[number]
export type Header = [name: HeaderName, value: string]

export type Source = {
  url: string
  headers: Header[]
  cookies: { name: string; value: string }[]
}

export type Spec = {
  jobId: UUID
  provider: Provider
  fileId: string
  fileName: string
  expectedBytes: UInt | null
  expectedSha256: Sha256 | null
  saveDir?: string
  relativePath?: string
}

type Correlation = { v: 1; id: UUID }

export type Request = Correlation & (
  | { op: 'submit'; spec: Spec; source: Source }
  | { op: 'pause' | 'cancel' | 'get'; jobId: UUID }
  | { op: 'resume'; jobId: UUID; source: Source }
  | { op: 'subscribe'; jobId: UUID; afterSeq: UInt }
  | { op: 'chunks'; jobId: UUID; from: number; limit: number }
  | { op: 'pick_directory'; initialDir?: string; title?: string }
)

const phases = [
  'queued', 'probing', 'downloading', 'paused', 'needs_source',
  'verifying', 'completed', 'failed', 'canceled',
] as const
export type Phase = typeof phases[number]

const errorCodes = [
  'INVALID', 'DENIED', 'NOT_FOUND', 'CONFLICT', 'AUTH_EXPIRED',
  'SOURCE_CHANGED', 'RANGE_INVALID', 'RETRY_EXHAUSTED', 'IO', 'HASH_MISMATCH',
] as const
export type ErrorCode = typeof errorCodes[number]

const chunkStates = ['pending', 'in_flight', 'committed'] as const
export type Chunk = {
  index: number
  start: UInt
  end: UInt
  attempts: number
  state: typeof chunkStates[number]
}

const modes = ['unknown', 'range', 'stream'] as const
export type Snapshot = {
  jobId: UUID
  seq: UInt
  phase: Phase
  mode: typeof modes[number]
  committedBytes: UInt
  totalBytes: UInt | null
  bytesPerSecond: number
  etaSeconds: number | null
  chunkCounts: { pending: number; inFlight: number; committed: number }
  sha256: Sha256 | null
  error: ErrorCode | null
  saveDir?: string
  relativePath?: string
}

export type Reply = Correlation & (
  | { ok: true; snapshot: Snapshot }
  | { ok: true; chunks: Chunk[]; next: number | null }
  | { ok: true; path: string; cancelled: false }
  | { ok: true; path: null; cancelled: true }
  | { ok: false; error: ErrorCode; message?: string }
)

export type Event = { v: 1; event: 'progress'; snapshot: Snapshot }
export type Envelope = Request | Reply | Event

export const MAX_UINT = '9223372036854775807'
export const MAX_FRAME_BYTES = 1_048_576

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const uintPattern = /^(0|[1-9][0-9]*)$/
const sha256Pattern = /^[0-9a-f]{64}$/
// eslint-disable-next-line no-control-regex -- A source URL cannot contain literal ASCII controls.
const hostUrlPattern = /^https?:\/\/(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?(?:[/?#][^\\\u0000-\u0020\u007f]*)?$/i
// eslint-disable-next-line no-control-regex -- RFC 9110 permits HTAB but no other ASCII controls.
const invalidHeaderValue = /[\u0000-\u0008\u000a-\u001f\u007f]/
const cookieNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const cookieValuePattern = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/

type RecordValue = Record<string, unknown>

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasFields(value: RecordValue, ...keys: string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every(key => actual.includes(key))
}

function optionalFields(value: RecordValue, required: string[], optional: string[]): boolean {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function optional(value: RecordValue, key: string, check: (field: unknown) => boolean): boolean {
  return !Object.hasOwn(value, key) || check(value[key])
}

function pickerText(value: unknown): boolean {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

const pathSeparator = /[/\\]/
const posixAbsolute = /^\/(?![/\\])/
const windowsAbsolute = /^(?:[A-Za-z]:[/\\]|(?:\/\/|\\\\)[^/\\?:]+[/\\][^/\\?:]+(?:[/\\]|$))/
const reservedDevice = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i

export function isSaveDir(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192 || !value.isWellFormed() || /[\r\n\0]/.test(value)
    || (value.length > 4096 && Array.from(value).length > 4096)) return false
  const posix = posixAbsolute.test(value)
  return (posix || windowsAbsolute.test(value)) && value.split(pathSeparator).every(segment => {
    const name = posix ? segment : segment.replace(/ +$/, '')
    return name !== '.' && name !== '..'
  })
}

function isPortableComponent(segment: string): boolean {
  return segment.length > 0 && segment.length <= 255 && segment.isWellFormed() && utf8Length(segment) <= 255
    // eslint-disable-next-line no-control-regex -- Portable path components exclude Unicode controls.
    && !/[<>:"|?*\u0000-\u001f\u007f-\u009f]/.test(segment)
    && !segment.endsWith('.') && !segment.endsWith(' ')
    && !reservedDevice.test(segment.split('.', 1)[0]!.replace(/ +$/, ''))
}

// Mirrors the engine's ValidBasename, including its UTF-8 byte limit.
export function isPortableBasename(value: unknown): value is string {
  return typeof value === 'string' && !pathSeparator.test(value) && isPortableComponent(value)
}

export function isRelativePath(value: unknown): value is string {
  return typeof value === 'string' && !/^\.linkswift-parts(?:[/\\]|$)/iu.test(value)
    && value.split(pathSeparator).every(isPortableComponent)
}

function isOneOf<T>(value: unknown, choices: readonly T[]): value is T {
  return choices.some(choice => choice === value)
}

function isList<T>(value: unknown, check: (item: unknown) => item is T): value is T[] {
  if (!Array.isArray(value)) return false
  for (const item of value) {
    if (!check(item)) return false
  }
  return true
}

export function isUUID(value: unknown): value is UUID {
  return typeof value === 'string' && uuidPattern.test(value)
}

export function isUInt(value: unknown): value is UInt {
  return typeof value === 'string'
    && value.length <= MAX_UINT.length
    && uintPattern.test(value)
    && (value.length < MAX_UINT.length || value <= MAX_UINT)
}

export function isSha256(value: unknown): value is Sha256 {
  return typeof value === 'string' && sha256Pattern.test(value)
}

export function isProvider(value: unknown): value is Provider {
  return isOneOf(value, providers)
}

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isSourceUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !hostUrlPattern.test(value) || /%(?![\da-f]{2})/i.test(value)) return false
  try {
    return value.isWellFormed() && new URL(value).port !== '0'
  } catch {
    return false
  }
}

function isHeader(value: unknown): value is Header {
  return Array.isArray(value)
    && value.length === 2
    && isOneOf(value[0], headerNames)
    && typeof value[1] === 'string'
    && value[1].isWellFormed()
    && !invalidHeaderValue.test(value[1])
}

function isCookie(value: unknown): value is Source['cookies'][number] {
  return isRecord(value)
    && hasFields(value, 'name', 'value')
    && typeof value.name === 'string'
    && cookieNamePattern.test(value.name)
    && typeof value.value === 'string'
    && cookieValuePattern.test(value.value)
}

export function isSource(value: unknown): value is Source {
  return isRecord(value)
    && hasFields(value, 'url', 'headers', 'cookies')
    && isSourceUrl(value.url)
    && isList(value.headers, isHeader)
    && new Set(value.headers.map(([name]) => name)).size === value.headers.length
    && Array.isArray(value.cookies) && value.cookies.length <= 256 && isList(value.cookies, isCookie)
    // Cookie fields are ASCII. Count "=" in each pair and "; " between pairs.
    && value.cookies.reduce((n, c, i) => n + c.name.length + 1 + c.value.length + (i ? 2 : 0), 0) <= 32 * 1024
}

export function isSpec(value: unknown): value is Spec {
  return isRecord(value)
    && optionalFields(value, ['jobId', 'provider', 'fileId', 'fileName', 'expectedBytes', 'expectedSha256'],
      ['saveDir', 'relativePath'])
    && isUUID(value.jobId)
    && isProvider(value.provider)
    && typeof value.fileId === 'string' && value.fileId.isWellFormed()
    && typeof value.fileName === 'string' && value.fileName.isWellFormed()
    && (value.expectedBytes === null || isUInt(value.expectedBytes))
    && (value.expectedSha256 === null || isSha256(value.expectedSha256))
    && optional(value, 'saveDir', isSaveDir)
    && optional(value, 'relativePath', isRelativePath)
}

export function isRequest(value: unknown): value is Request {
  if (!isRecord(value) || value.v !== 1 || !isUUID(value.id)) return false
  switch (value.op) {
    case 'submit':
      return hasFields(value, 'v', 'id', 'op', 'spec', 'source')
        && isSpec(value.spec) && isSource(value.source)
    case 'pause':
    case 'cancel':
    case 'get':
      return hasFields(value, 'v', 'id', 'op', 'jobId') && isUUID(value.jobId)
    case 'resume':
      return hasFields(value, 'v', 'id', 'op', 'jobId', 'source')
        && isUUID(value.jobId) && isSource(value.source)
    case 'subscribe':
      return hasFields(value, 'v', 'id', 'op', 'jobId', 'afterSeq')
        && isUUID(value.jobId) && isUInt(value.afterSeq)
    case 'chunks':
      return hasFields(value, 'v', 'id', 'op', 'jobId', 'from', 'limit')
        && isUUID(value.jobId) && isSafeCount(value.from)
        && isSafeCount(value.limit) && value.limit >= 1 && value.limit <= 256
    case 'pick_directory':
      return optionalFields(value, ['v', 'id', 'op'], ['initialDir', 'title'])
        && optional(value, 'initialDir', pickerText) && optional(value, 'title', pickerText)
    default:
      return false
  }
}

function isChunk(value: unknown): value is Chunk {
  return isRecord(value)
    && hasFields(value, 'index', 'start', 'end', 'attempts', 'state')
    && isSafeCount(value.index)
    && isUInt(value.start)
    && isUInt(value.end) && BigInt(value.start) <= BigInt(value.end)
    && isSafeCount(value.attempts)
    && isOneOf(value.state, chunkStates)
}

function isChunkCounts(value: unknown): value is Snapshot['chunkCounts'] {
  return isRecord(value)
    && hasFields(value, 'pending', 'inFlight', 'committed')
    && isSafeCount(value.pending)
    && isSafeCount(value.inFlight)
    && isSafeCount(value.committed)
}

export function isSnapshot(value: unknown): value is Snapshot {
  return isRecord(value)
    && optionalFields(value, ['jobId', 'seq', 'phase', 'mode', 'committedBytes', 'totalBytes',
      'bytesPerSecond', 'etaSeconds', 'chunkCounts', 'sha256', 'error'], ['saveDir', 'relativePath'])
    && isUUID(value.jobId)
    && isUInt(value.seq)
    && isOneOf(value.phase, phases)
    && isOneOf(value.mode, modes)
    && isUInt(value.committedBytes)
    && (value.totalBytes === null || isUInt(value.totalBytes))
    && isNonNegativeNumber(value.bytesPerSecond)
    && (value.etaSeconds === null || isNonNegativeNumber(value.etaSeconds))
    && isChunkCounts(value.chunkCounts)
    && (value.sha256 === null || isSha256(value.sha256))
    && (value.error === null || isOneOf(value.error, errorCodes))
    && optional(value, 'saveDir', isSaveDir)
    && optional(value, 'relativePath', isRelativePath)
}

export function isChunkPage(chunks: unknown, next: unknown, from = 0, limit = 256): boolean {
  return isSafeCount(from) && isSafeCount(limit) && limit >= 1 && limit <= 256
    && Array.isArray(chunks) && chunks.length <= limit && isList(chunks, isChunk)
    && chunks.every((chunk, i) => i === 0 ? chunk.index >= from : chunk.index > chunks[i - 1].index)
    && (next === null || (isSafeCount(next) && chunks.length > 0 && next > chunks.at(-1)!.index))
}

export function isReply(value: unknown, request?: Extract<Request, { op: 'chunks' }>): value is Reply {
  if (request && (!isRecord(value) || value.id !== request.id)) return false
  if (!isRecord(value) || value.v !== 1 || !isUUID(value.id)) return false
  if (value.ok === false) {
    return optionalFields(value, ['v', 'id', 'ok', 'error'], ['message']) && isOneOf(value.error, errorCodes)
      && optional(value, 'message', field => typeof field === 'string' && field.length > 0 && field.isWellFormed())
  }
  if (value.ok !== true) return false
  if (request) {
    return hasFields(value, 'v', 'id', 'ok', 'chunks', 'next')
      && isChunkPage(value.chunks, value.next, request.from, request.limit)
  }
  return (hasFields(value, 'v', 'id', 'ok', 'snapshot') && isSnapshot(value.snapshot))
    || (hasFields(value, 'v', 'id', 'ok', 'chunks', 'next') && isChunkPage(value.chunks, value.next))
    || (hasFields(value, 'v', 'id', 'ok', 'path', 'cancelled')
      && ((value.cancelled === true && value.path === null)
        || (value.cancelled === false && isSaveDir(value.path))))
}

export function isEvent(value: unknown): value is Event {
  return isRecord(value) && hasFields(value, 'v', 'event', 'snapshot')
    && value.v === 1 && value.event === 'progress' && isSnapshot(value.snapshot)
}

export function isEnvelope(value: unknown): value is Envelope {
  return isRequest(value) || isReply(value) || isEvent(value)
}

const prefixBytes = 4
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function utf8Length(value: string): number {
  let length = 0
  for (const character of value) {
    const firstUnit = character.charCodeAt(0)
    if (character.length === 2) length += 4
    else if (firstUnit >= 0x800) length += 3
    else if (firstUnit >= 0x80) length += 2
    else length++
  }
  return length
}

export function encodeFrame(value: unknown): Uint8Array {
  if (!isEnvelope(value)) throw new TypeError('Invalid protocol envelope')
  const json = JSON.stringify(value)
  if (typeof json !== 'string') throw new TypeError('Invalid protocol envelope')
  if (json.length > MAX_FRAME_BYTES) throw new RangeError('Invalid frame length')
  const length = utf8Length(json)
  if (length < 1 || length > MAX_FRAME_BYTES) throw new RangeError('Invalid frame length')
  const frame = new Uint8Array(prefixBytes + length)
  new DataView(frame.buffer).setUint32(0, length, true)
  encoder.encodeInto(json, frame.subarray(prefixBytes))
  return frame
}

// JSON.parse validates the grammar but discards repeated keys. Scan the original
// tokens iteratively so escaped names compare by value and sibling scopes stay separate.
export function parseProtocolJson(text: string): unknown {
  const value: unknown = JSON.parse(text)
  const scopes: Set<string>[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') scopes.push(new Set())
    else if (text[i] === '}') scopes.pop()
    else if (text[i] === '"') {
      const start = i
      let escaped = false
      while (text[++i] !== '"') {
        if (text[i] === '\\') {
          escaped = true
          i++
        }
      }
      const end = i + 1
      while (/\s/.test(text[i + 1])) i++
      const token: string = escaped ? JSON.parse(text.slice(start, end)) : text.slice(start + 1, end - 1)
      if (!token.isWellFormed()) throw new SyntaxError('Unpaired surrogate')
      if (text[i + 1] !== ':') continue
      const keys = scopes.at(-1)!
      if (keys.has(token)) throw new SyntaxError('Duplicate JSON key')
      keys.add(token)
    }
  }
  return value
}

export function decodeFrame(frame: Uint8Array): Envelope {
  if (frame.byteLength < prefixBytes) throw new RangeError('Incomplete frame prefix')
  const length = new DataView(frame.buffer, frame.byteOffset, prefixBytes).getUint32(0, true)
  if (length < 1 || length > MAX_FRAME_BYTES) throw new RangeError('Invalid frame length')
  if (frame.byteLength !== prefixBytes + length) throw new RangeError('Frame length does not match payload')
  let value: unknown
  try {
    value = parseProtocolJson(decoder.decode(frame.subarray(prefixBytes)))
  } catch {
    throw new SyntaxError('Invalid UTF-8 JSON payload')
  }
  if (!isEnvelope(value)) throw new TypeError('Invalid protocol envelope')
  return value
}
