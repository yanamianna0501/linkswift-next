import { isExpectedHash } from '@linkswift/protocol'
import type { Header, Source } from '@linkswift/protocol'
import type { AdapterCode, AdapterContext, RequiredHeader, Resolution, Selection } from './types'

export type { Adapter, AdapterCode, AdapterContext, Resolution, Selection } from './types'

const codes: readonly AdapterCode[] = [
  'AUTH_REQUIRED', 'FOLDER', 'INVALID_SELECTION', 'NOT_FOUND', 'PROVIDER_ERROR', 'QUOTA',
  'SHARE_SAVE_REQUIRED', 'UNSUPPORTED_REFRESH', 'UNSUPPORTED_SHARE',
]

export class AdapterError extends Error {
  constructor(readonly code: AdapterCode, readonly retryable = false, readonly retryAfterMs?: number) {
    super(code)
  }
}

export function transientHttpError(response: Response) {
  const { status } = response
  if (status !== 408 && status !== 429 && (status < 500 || status >= 600)) return
  const header = response.headers.get('Retry-After')?.trim()
  let delay: number | undefined
  if (header) {
    const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
    if (Number.isFinite(ms)) delay = Math.max(0, ms)
  }
  return new AdapterError(status === 429 ? 'QUOTA' : 'PROVIDER_ERROR', true, delay)
}

export async function providerRequest(ctx: AdapterContext, url: URL, init?: RequestInit) {
  try {
    return await ctx.request(url, init)
  } catch (error) {
    if (error instanceof AdapterError) throw error
    throw new AdapterError('PROVIDER_ERROR', true)
  }
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

export function parseRecord(value: string | undefined): Record<string, unknown> {
  if (!value) return {}
  try { return record(JSON.parse(value)) }
  catch { return {} }
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function id(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return str(value)
}

export function expectedHash(algorithm: string, value: unknown) {
  const hash = { algorithm, value: str(value)?.toLowerCase() }
  return isExpectedHash(hash) ? { expectedHash: hash } : {}
}

export function uint(value: unknown): string | null {
  const size = id(value)
  return size && /^(0|[1-9]\d*)$/.test(size) && size.length <= 19 && BigInt(size) <= 9223372036854775807n
    ? size : null
}

export function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : []
}

export function isShare(ctx: AdapterContext): boolean {
  if (ctx.mode) return ctx.mode === 'share'
  const route = ctx.page.pathname
  const classroom = route.match(/^\/ui\/[^/]+\/(home|share)\/?$/)?.[1]
  if (classroom) return classroom === 'share'
  return ctx.share?.isShare === true || /(?:^|\/)(?:s|share|link|shareweb|123pan|embed|aipan)(?:\/|$)/.test(route)
}

export function shareId(ctx: AdapterContext): string | undefined {
  return id(ctx.share?.pwd_id ?? ctx.share?.shareId) ??
    str(ctx.page.searchParams.get('shareId')) ??
    ctx.page.pathname.match(/\/(?:s|share|123pan)\/([^/]+)/)?.[1]
}

export function urlWith(endpoint: string, query: Record<string, string | undefined>): URL {
  const url = new URL(endpoint)
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(name, value)
  }
  return url
}

export function hasAsciiWhitespaceOrControl(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code <= 32 || code === 127) return true
  }
  return false
}

const reservedDevice = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i

export function pathSegment(name: string) {
  // eslint-disable-next-line no-control-regex -- Match the portable components accepted by the engine.
  const clean = name.toWellFormed().replace(/[/\\<>:"|?*\u0000-\u001f\u007f-\u009f]/g, '_').replace(/[ .]+$/, '') || '_'
  return reservedDevice.test(clean.split('.', 1)[0]!.trimEnd()) ? '_' + clean : clean
}

export function downloadUrl(value: unknown, base?: URL): URL | undefined {
  const address = str(value)
  if (!address || hasAsciiWhitespaceOrControl(address)) return undefined
  try {
    const url = new URL(address, base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined
    url.hash = ''
    return url
  } catch {
    return undefined
  }
}

export async function readJsonResponse(
  response: Response, parse: (response: Response) => Promise<unknown> = response => response.json(),
): Promise<Record<string, unknown>> {
  const transient = transientHttpError(response)
  if (transient) throw transient
  if ([401, 403].includes(response.status)) throw new AdapterError('AUTH_REQUIRED')
  if (!response.ok) throw new AdapterError(response.status === 404 ? 'NOT_FOUND' : 'PROVIDER_ERROR')
  try { return record(await parse(response)) }
  catch { throw new AdapterError('PROVIDER_ERROR', true) }
}

export async function json(ctx: AdapterContext, url: URL, init?: RequestInit): Promise<Record<string, unknown>> {
  return readJsonResponse(await providerRequest(ctx, url, init))
}

export function post(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }
}

export async function cookieHeader(ctx: AdapterContext, url: URL): Promise<Record<string, string>> {
  const cookies = await ctx.cookies?.(url)
  return cookies?.length ? { Cookie: cookies.map(({ name, value }) => name + '=' + value).join('; ') } : {}
}

export function success(file: Selection, url: URL, headers: Header[] = [], cookies: Source['cookies'] = []): Resolution {
  const requiredHeaders: RequiredHeader[] = []
  if (headers.some(([name]) => name === 'referer')) requiredHeaders.push('referer')
  if (cookies.length) requiredHeaders.push('cookie')
  if (headers.some(([name]) => name === 'user-agent')) requiredHeaders.push('userAgent')
  return {
    file, source: { url: url.href, headers, cookies },
    ...(requiredHeaders.length ? { requiredHeaders } : {}),
  }
}

export function failure(file: Selection, reason: AdapterCode | unknown): Resolution {
  const code = codes.find(code => code === reason) ?? 'PROVIDER_ERROR'
  return { file, source: null, error: reason instanceof AdapterError ? reason.code : code,
    ...(reason instanceof AdapterError && reason.retryable && { retryAfterMs: reason.retryAfterMs ?? 1000 }) }
}

export function failAll(files: Selection[], code: AdapterCode): Resolution[] {
  return files.map(file => failure(file, file.folder ? 'FOLDER' : code))
}

export async function resolveEach(
  files: Selection[],
  resolve: (file: Selection) => Promise<Resolution>,
  batchSize = 3,
  intervalMs = 0,
): Promise<Resolution[]> {
  const resolutions: Resolution[] = []
  for (let offset = 0; offset < files.length; offset += batchSize) {
    if (offset && intervalMs) await new Promise(resolve => setTimeout(resolve, intervalMs))
    resolutions.push(...await Promise.all(files.slice(offset, offset + batchSize).map(async file => {
      if (file.folder) return failure(file, 'FOLDER')
      try { return await resolve(file) }
      catch (error) { return failure(file, error) }
    })))
  }
  return resolutions
}

export function authHeader(value: Record<string, unknown>): string | undefined {
  const access = str(value.access_token)
  const scheme = str(value.token_type) ?? 'Bearer'
  return access && /^[A-Za-z][A-Za-z0-9_-]*$/.test(scheme) && !hasAsciiWhitespaceOrControl(access)
    ? scheme + ' ' + access : undefined
}

export function expirationMs(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') return 0
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric < 10_000_000_000 ? numeric * 1000 : numeric
  return typeof value === 'string' ? Date.parse(value) || 0 : 0
}

export function deviceCredentials(ctx: AdapterContext) {
  const candidates = Object.entries(ctx.storage ?? {})
    .filter(([key]) => /^credentials_[\w-]+$/.test(key))
    .map(([key, value]) => ({ clientId: key.slice('credentials_'.length), credentials: parseRecord(value) }))
  const credential = candidates.find(({ credentials }) => authHeader(credentials)) ?? candidates[0]
  const deviceId = ctx.storage?.deviceid?.split(',')[0]?.match(/\w{32}/)?.[0]
  const captchaKeys = Object.keys(ctx.storage ?? {}).filter(key => /^captcha_[\w-]+$/.test(key))
  const clientId = credential?.clientId
  const captchaKey = captchaKeys.find(key => key === 'captcha_' + clientId) ??
    captchaKeys.find(key => key.startsWith('captcha_' + clientId + '_')) ??
    (captchaKeys.length === 1 ? captchaKeys[0] : undefined)
  const captcha = parseRecord(captchaKey ? ctx.storage?.[captchaKey] : undefined)
  return { ...credential, deviceId, captcha }
}
