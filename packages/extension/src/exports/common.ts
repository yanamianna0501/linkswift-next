import { isSource, isPortableBasename, isRelativePath, isSaveDir } from '@linkswift/protocol'
import type { ConflictPolicy } from '@linkswift/protocol'

export interface ExportFile {
  conflictPolicy?: ConflictPolicy
  mirrors?: readonly string[]
  url: string
  name: string
  headers?: Readonly<Record<string, string>>
  origin?: string
  size?: string | number | bigint | null
  saveDir?: string
  relativePath?: string
}

export interface RpcConfig {
  endpoint: string
  timeoutMs?: number
}

export type RpcError = 'configuration' | 'timeout' | 'network' | 'http' | 'malformed' | 'rejected'
export type RpcResult<Value> = { ok: true; value: Value } | { ok: false; error: RpcError }

export type Fetcher = (input: URL, init: RequestInit) => Promise<Response>

export function ok<Value>(value: Value): RpcResult<Value> {
  return { ok: true, value }
}

export function fail(error: RpcError): RpcResult<never> {
  return { ok: false, error }
}

export function safeAddress(value: string): URL | null {
  // Reject URL characters that fetch or URL parsing could otherwise strip.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f]/u.test(value)) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

export function endpoint(value: string, path: string, exact = false): URL | null {
  const url = safeAddress(value)
  if (!url || url.hash) return null
  if (exact || url.pathname === '/') url.pathname = path
  return url
}

// Source exposes the protocol field-value validator under its own header allowlist.
function validHeaderValue(value: string) {
  return isSource({ url: 'https://example.invalid/', headers: [['referer', value]], cookies: [] })
}

export function validFile(file: ExportFile): boolean {
  return Boolean(safeAddress(file.url)) && isPortableBasename(file.name) &&
    Object.entries(file.headers ?? {}).every(([name, value]) =>
      /^[!#$%&'*+.^_`|~0-9a-z-]+$/iu.test(name) && validHeaderValue(value),
    )
}

export function header(file: ExportFile, name: string): string | undefined {
  return Object.entries(file.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1]
}

export function headerLines(file: ExportFile): string[] {
  return Object.entries(file.headers ?? {}).map(([name, value]) => name + ': ' + value)
}

export function joinSaveDirectory(saveDir?: string, relativePath?: string): string | undefined | null {
  const relative = relativePath || undefined
  if (relative && !isRelativePath(relative)) return null
  if (!saveDir) return relative?.replaceAll('\\', '/')
  if (!isSaveDir(saveDir)) return null
  if (!relative) return saveDir
  const windows = !/^\/(?![/\\])/u.test(saveDir)
  const separator = windows ? '\\' : '/'
  const base = windows ? saveDir.replaceAll('/', separator) : saveDir
  const path = base.replace(windows ? /\\+$/u : /\/+$/u, '') + separator +
    relative.split(/[/\\]/u).join(separator)
  return isSaveDir(path) ? path : null
}

export async function postRpc<Value>(
  config: RpcConfig, url: URL | null, init: Pick<RequestInit, 'body' | 'headers'>,
  read: (response: Response) => Promise<RpcResult<Value>>, fetcher: Fetcher = fetch,
  defaultTimeout = 10_000,
): Promise<RpcResult<Value>> {
  return rpcRequest(config, url, { ...init, method: 'POST' }, read, fetcher, defaultTimeout)
}

export async function rpcRequest<Value>(
  config: RpcConfig, url: URL | null, init: Pick<RequestInit, 'method' | 'body' | 'headers'>,
  read: (response: Response) => Promise<RpcResult<Value>>, fetcher: Fetcher = fetch,
  defaultTimeout = 10_000, acceptStatus?: number,
): Promise<RpcResult<Value>> {
  const timeout = config.timeoutMs ?? defaultTimeout
  if (!url || !Number.isInteger(timeout) || timeout < 1 || timeout > 300_000) return fail('configuration')
  const signal = AbortSignal.timeout(timeout)
  let response: Response
  try {
    response = await fetcher(url, { ...init, credentials: 'omit', redirect: 'error', signal })
  } catch {
    return fail(signal.aborted ? 'timeout' : 'network')
  }
  if (response.status === 401 || response.status === 403) return fail('rejected')
  if (!response.ok && response.status !== acceptStatus) return fail('http')
  try {
    return await read(response)
  } catch {
    return fail(signal.aborted ? 'timeout' : 'malformed')
  }
}

export function base64(value: string): string {
  const bytes = new TextEncoder().encode(value)
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
}
