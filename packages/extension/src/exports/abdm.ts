import { endpoint, fail, header, joinSaveDirectory, ok, postRpc, validFile } from './common'
import type { ExportFile, Fetcher, RpcConfig, RpcResult } from './common'

export interface AbdmConfig extends RpcConfig {
  key?: string
  dir?: string
}

export function pingAbdm(config: AbdmConfig, fetcher?: Fetcher): Promise<RpcResult<'pong'>> {
  return postRpc(config, endpoint(config.endpoint, '/ping', true), {
    headers: { 'X-Api-Key': config.key ?? '' }, body: String(Date.now()),
  }, async (response) => await response.text() === 'pong' ? ok('pong') : fail('malformed'), fetcher)
}

export async function sendAbdm(config: AbdmConfig, file: ExportFile, fetcher?: Fetcher): Promise<RpcResult<'OK'>> {
  const folder = joinSaveDirectory(config.dir ?? file.saveDir, file.relativePath)
  if (folder === null || !validFile(file)) return fail('configuration')
  const referer = header(file, 'referer')
  const body = {
    downloadSource: {
      name: file.name, description: 'LinkSwift', link: file.url, headers: file.headers ?? {},
      ...(referer ? { downloadPage: referer } : {}),
    },
    name: file.name,
    startDownload: true,
    ...(folder ? { folder } : {}),
  }
  return postRpc(config, endpoint(config.endpoint, '/start-headless-download', true), {
    headers: { 'content-type': 'application/json;charset=UTF-8', 'X-Api-Key': config.key ?? '' },
    body: JSON.stringify(body),
  }, async (response) => await response.text() === 'OK' ? ok('OK') : fail('malformed'), fetcher)
}
