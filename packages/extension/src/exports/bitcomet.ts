import { isPortableBasename } from '@linkswift/protocol'
import { base64, endpoint, fail, joinSaveDirectory, ok, postRpc, rpcRequest, validFile } from './common'
import type { ExportFile, Fetcher, RpcConfig, RpcResult } from './common'

export interface BitCometConfig extends RpcConfig {
  username?: string
  password?: string
  dir?: string
  fields?: Readonly<Record<string, string>>
}

const addPath = '/panel/task_add_httpftp_result'
const formPath = '/panel/task_add_httpftp'
const authorization = (config: BitCometConfig) =>
  'Basic ' + base64((config.username ?? '') + ':' + (config.password ?? ''))

export function probeBitComet(config: BitCometConfig, fetcher?: Fetcher): Promise<RpcResult<'reachable'>> {
  const url = endpoint(config.endpoint, formPath)
  if (url?.pathname.endsWith(addPath)) url.pathname = url.pathname.slice(0, -addPath.length) + formPath
  return rpcRequest(config, url, { method: 'GET', headers: { authorization: authorization(config) } },
    async () => ok('reachable'), fetcher)
}

function applyFields(params: URLSearchParams, file: ExportFile, fields?: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(file.headers ?? {})) {
    switch (name.toLowerCase()) {
      case 'referer': params.set('referrer', value); break
      case 'user-agent': params.set('user_agent', value); break
      case 'cookie': params.set('cookie', value); break
    }
  }
  for (const [key, value] of Object.entries(fields ?? {})) params.set(key, value)
}

export function buildBitCometLink(file: ExportFile, fields?: Readonly<Record<string, string>>): string {
  if (!validFile(file)) throw new RangeError('Invalid BitComet input')
  const params = new URLSearchParams()
  applyFields(params, file, fields)
  if (params.has('file_name') && !isPortableBasename(params.get('file_name'))) throw new RangeError('Invalid BitComet input')
  const extra = params.toString()
  const body = `AA/${encodeURIComponent(file.name)}/?url=${encodeURIComponent(file.url)}${extra ? '&' + extra : ''}ZZ`
  return 'bc://http/' + base64(body)
}

export async function sendBitComet(
  config: BitCometConfig, file: ExportFile, fetcher?: Fetcher,
): Promise<RpcResult<'accepted'>> {
  const dir = joinSaveDirectory(config.dir ?? file.saveDir, file.relativePath)
  if (dir === null || !validFile(file)) return fail('configuration')
  const url = endpoint(config.endpoint, addPath)
  if (!url) return fail('configuration')
  const params = new URLSearchParams({ url: file.url, file_name: file.name, connection: '200' })
  applyFields(params, file, config.fields)
  if (!isPortableBasename(params.get('file_name'))) return fail('configuration')
  if (dir) params.set('save_path', dir)
  return postRpc(config, url, {
    headers: {
      authorization: authorization(config),
      'content-type': 'application/x-www-form-urlencoded',
      'cache-control': 'max-age=0',
      origin: url.origin,
      referer: url.origin + formPath,
    },
    body: params,
  }, async (response) => {
    const reply = await response.text()
    if (reply.includes('Add task failed!')) return fail('rejected')
    if (/Add task success(?:fully)?!/iu.test(reply)) return ok('accepted')
    return fail('malformed')
  }, fetcher)
}
