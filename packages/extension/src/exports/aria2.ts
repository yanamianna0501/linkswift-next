import { endpoint, fail, header, headerLines, joinSaveDirectory, ok, postRpc, safeAddress, validFile } from './common'
import type { ExportFile, Fetcher, RpcConfig, RpcResult } from './common'

export interface Aria2Config extends RpcConfig {
  token?: string
  dir?: string
}

export interface Aria2Version {
  version: string
  enabledFeatures: string[]
}

async function call<Value>(
  config: Aria2Config, method: 'aria2.getVersion' | 'aria2.addUri', params: unknown[],
  decode: (result: unknown) => Value | null, fetcher?: Fetcher,
): Promise<RpcResult<Value>> {
  const id = Date.now()
  const body = {
    jsonrpc: '2.0', id, method,
    params: config.token ? ['token:' + config.token, ...params] : params,
  }
  return postRpc(config, endpoint(config.endpoint, '/jsonrpc'), {
    headers: { accept: 'application/json', 'content-type': 'application/json;charset=UTF-8' },
    body: JSON.stringify(body),
  }, async (response) => {
    const reply = await response.json()
    if (reply?.jsonrpc !== '2.0' || reply.id !== id) return fail('malformed')
    if ('error' in reply) {
      return Number.isInteger(reply.error?.code) && !('result' in reply) ? fail('rejected') : fail('malformed')
    }
    const value = decode(reply.result)
    return value === null ? fail('malformed') : ok(value)
  }, fetcher)
}

export function getAria2Version(config: Aria2Config, fetcher?: Fetcher): Promise<RpcResult<Aria2Version>> {
  return call(config, 'aria2.getVersion', [], (candidate) => {
    if (!candidate || typeof candidate !== 'object' || !('version' in candidate) || typeof candidate.version !== 'string') {
      return null
    }
    const features = 'enabledFeatures' in candidate ? candidate.enabledFeatures : []
    if (!Array.isArray(features) || !features.every((name) => typeof name === 'string')) return null
    return { version: candidate.version, enabledFeatures: features }
  }, fetcher)
}

export async function sendAria2(config: Aria2Config, file: ExportFile, fetcher?: Fetcher): Promise<RpcResult<string>> {
  const dir = joinSaveDirectory(config.dir ?? file.saveDir, file.relativePath)
  if (dir === null || !validFile(file)) return fail('configuration')
  const options: Record<string, string | string[]> = { out: file.name, header: headerLines(file) }
  if (file.conflictPolicy) {
    options['allow-overwrite'] = String(file.conflictPolicy === 'overwrite')
    options['auto-file-renaming'] = String(file.conflictPolicy === 'rename')
  }
  const mirrors = file.mirrors ?? []
  if (mirrors.length > 8 || mirrors.some(url => !safeAddress(url))) return fail('configuration')
  const userAgent = header(file, 'user-agent')
  const origin = file.origin ? safeAddress(file.origin) : null
  const referer = header(file, 'referer') ?? (origin ? origin.origin + '/' : undefined)
  if (dir) options.dir = dir
  if (userAgent) options['user-agent'] = userAgent
  if (referer) options.referer = referer
  return call(config, 'aria2.addUri', [[file.url, ...mirrors], options], (value) =>
    typeof value === 'string' && /^(?!0{16}$)[\da-f]{16}$/i.test(value) ? value : null, fetcher)
}
