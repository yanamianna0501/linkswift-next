import type { ConflictPolicy } from '@linkswift/protocol';
import { Destinations } from './destination';
import type { Resolution } from '../adapters';
import { profile, safeUrl } from '../shared/routes';
import type { Route } from '../shared/routes';
import { isDownload } from './provider';

export function requiresDownloadHeaders({ source, requiredHeaders, exportHeaders }: Resolution) {
  // Adapters declare download-time credentials separately from their API requests.
  return !!(source?.headers.length || source?.cookies.length ||
    requiredHeaders?.length || Object.keys(exportHeaders ?? {}).length);
}

type Row = { id: string; result: Resolution };

export async function browserDownload(
  route: Route, rows: Row[], force: boolean, prepare: (row: Row) => Promise<Resolution | undefined>,
  conflictPolicy: ConflictPolicy = 'rename', destinations = new Destinations(),
) {
  const downloads: { row: Row; filename: string }[] = [];
  const invalid: { id: string; error: string }[] = [];
  let requiresCredentials = false;
  for (const row of rows) {
    const { id, result } = row;
    const { file, source } = result;
    const url = source && safeUrl(source.url);
    if (!url || !isDownload(route, url, profile === 'classroom')) {
      invalid.push({ id, error: '下载地址无效，请重新解析文件。' });
      continue;
    }
    const destination = destinations.allocate(file);
    if (!destination) {
      invalid.push({ id, error: '文件名或相对目录无效，无法用浏览器下载。' });
      continue;
    }
    const { name, relativePath } = destination;
    const filename = relativePath ? relativePath.replaceAll('\\', '/') + '/' + name : name;
    downloads.push({ row, filename });
    requiresCredentials ||= requiresDownloadHeaders(result);
  }
  if (requiresCredentials && !force) {
    return {
      ok: false, invalid, needsConfirmation: true, reason: 'custom_credentials', affectedProviders: [route.provider],
      error: '文件依赖自定义请求头或隔离的 Cookie，浏览器下载可能失败。',
    } as const;
  }
  const failedRowIds: string[] = [];
  for (const { row, filename } of downloads) {
    const { id } = row;
    try {
      const result = await prepare(row);
      const url = result?.source && safeUrl(result.source.url);
      if (!url || !isDownload(route, url, profile === 'classroom') || (!force && requiresDownloadHeaders(result))) {
        invalid.push({ id, error: '下载地址或请求头已更改，请重新解析文件。' });
        continue;
      }
      await chrome.downloads.download({ url: url.href, filename, conflictAction: conflictPolicy === 'overwrite' ? 'overwrite' : 'uniquify' });
    } catch {
      failedRowIds.push(id);
    }
  }
  return { ok: true, failedRowIds, invalid } as const;
}
