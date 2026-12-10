import { isPortableBasename, isRelativePath } from '@linkswift/protocol';
import type { Resolution } from '../adapters';
import { profile, safeUrl } from '../shared/routes';
import type { Route } from '../shared/routes';
import { isDownload } from './provider';

export function requiresDownloadHeaders({ source, requiredHeaders, exportHeaders }: Resolution) {
  // Adapters declare download-time credentials separately from their API requests.
  return !!(source?.headers.length || source?.cookies.length ||
    requiredHeaders?.length || Object.keys(exportHeaders ?? {}).length);
}

export async function browserDownload(
  route: Route, rows: { id: string; result: Resolution }[], force: boolean,
) {
  const downloads: { id: string; url: string; filename: string }[] = [];
  let requiresCredentials = false;
  for (const { id, result } of rows) {
    const { file, source } = result;
    const url = source && safeUrl(source.url);
    if (!url || !isDownload(route, url, profile === 'classroom')) {
      return { ok: false, error: '下载地址无效，请重新解析文件。' } as const;
    }
    const { name, relativePath } = file;
    if (!isPortableBasename(name) || (relativePath !== undefined &&
        (!isRelativePath(relativePath) || !relativePath.split(/[/\\]/).every(isPortableBasename)))) {
      return { ok: false, error: '文件名或相对目录无效，无法用浏览器下载。' } as const;
    }
    const filename = relativePath ? relativePath.replaceAll('\\', '/') + '/' + name : name;
    downloads.push({ id, url: url.href, filename });
    requiresCredentials ||= requiresDownloadHeaders(result);
  }
  if (requiresCredentials && !force) {
    return {
      ok: false, needsConfirmation: true, reason: 'custom_credentials', affectedProviders: [route.provider],
      error: '文件依赖自定义请求头或隔离的 Cookie，浏览器下载可能失败。',
    } as const;
  }
  const failedRowIds: string[] = [];
  for (const { id, url, filename } of downloads) {
    try {
      await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
    } catch {
      failedRowIds.push(id);
    }
  }
  return { ok: true, failedRowIds } as const;
}
