import { endpoint, fail, headerLines, ok, postRpc, rpcRequest, safeAddress, validFile } from './common'
import type { ExportFile, Fetcher, RpcConfig, RpcResult } from './common'

export interface IdmConfig extends RpcConfig {
  clientId: string
  seq?: number
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  const suffix = name.slice(dot + 1)
  return dot > 0 && !name.startsWith('.') && /^\w+$/u.test(suffix) ? suffix.toUpperCase() : ''
}

function field(id: number, value: string): string {
  const bytes = new TextEncoder().encode(value).byteLength
  return bytes ? `${id}=${bytes}:${value}` : `${id}=0`
}

function validSequence(seq: number): boolean {
  return Number.isSafeInteger(seq) && seq > 0 && seq <= Number.MAX_SAFE_INTEGER - 1000
}

export function serializeIdm(file: ExportFile, seq: number, now = Date.now()): string {
  const origin = file.origin ? safeAddress(file.origin) : null
  const size = String(file.size ?? 0)
  if (!validFile(file) || !origin || !validSequence(seq) || !/^(0|[1-9]\d*)$/u.test(size) ||
      (typeof file.size === 'number' && !Number.isSafeInteger(file.size)) ||
      !Number.isSafeInteger(now) || now < 0) throw new RangeError('Invalid IDM input')
  const fields = [
    field(4, extension(file.name)),
    field(6, file.url),
    field(7, origin.origin),
    field(11, headerLines(file).join('\n') + '\n'),
    field(100, file.name),
    field(122, '4'),
  ]
  return `MSG#${seq}#13#1#10241:${seq + 1000}:0:${now}:0:1:2:${size}:0,${fields.join(',')};`
}

function clientUrl(config: IdmConfig) {
  if (!/^[A-Za-z0-9_-]+$/u.test(config.clientId)) return null
  const url = endpoint(config.endpoint, '/client/' + config.clientId, true)
  return url?.protocol === 'http:' && url.hostname === '127.0.0.1' ? url : null
}

export function probeIdm(config: IdmConfig, fetcher?: Fetcher): Promise<RpcResult<'reachable'>> {
  // IDM's task protocol uses POST. A method rejection still confirms reachability.
  return rpcRequest(config, clientUrl(config), { method: 'GET' }, async () => ok('reachable'), fetcher, 10_000, 405)
}

export async function sendIdm(config: IdmConfig, file: ExportFile, fetcher?: Fetcher): Promise<RpcResult<number>> {
  const seq = config.seq ?? 1
  const url = clientUrl(config)
  if (!url) return fail('configuration')
  url.searchParams.set('seq', String(seq))
  let body: string
  try {
    body = serializeIdm(file, seq)
  } catch {
    return fail('configuration')
  }
  return postRpc(config, url, { body }, async (response) => {
    const result = await response.text()
    const suffix = /(?:^|[^0-9])([0-9]+):3;$/u.exec(result)
    return suffix?.[1] === String(seq) ? ok(seq) : fail('malformed')
  }, fetcher, 15_000)
}

export function createIdmExporter(config: IdmConfig, fetcher?: Fetcher): (file: ExportFile) => Promise<RpcResult<number>> {
  let seq = config.seq ?? 1
  let queue = Promise.resolve()
  return (file) => {
    const result = queue.then(async () => {
      const sent = await sendIdm({ ...config, seq }, file, fetcher)
      if (sent.ok) seq++
      return sent
    })
    queue = result.then(() => undefined, () => undefined)
    return result
  }
}
