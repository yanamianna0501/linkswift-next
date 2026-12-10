import { isPortableBasename, isRelativePath } from '@linkswift/protocol';
import type { Resolution } from '../adapters';
import type { ReplyData } from '../shared/messages';
import { profile, safeUrl } from '../shared/routes';
import type { Route } from '../shared/routes';
import { isDownload } from './provider';

export async function browserDownload(
  route: Route, rows: { id: string; result: Resolution }[], force: boolean,
): Promise<ReplyData> {
  const downloads: { id: string; url: string; filename: string }[] = [];
  let requiresCredentials = false;
  for (const { id, result: { file, source, requiredHeaders, exportHeaders } } of rows) {
    const url = source && safeUrl(source.url);
    if (!url || !isDownload(route, url, profile === 'classroom')) {
      return { ok: false, error: '下载地址无效，请重新解析文件。' };
    }
    const { name, relativePath } = file;
    if (!isPortableBasename(name) || (relativePath !== undefined &&
        (!isRelativePath(relativePath) || !relativePath.split(/[/\\]/).every(isPortableBasename)))) {
      return { ok: false, error: '文件名或相对目录无效，无法用浏览器下载。' };
    }
    const filename = relativePath ? relativePath.replaceAll('\\', '/') + '/' + name : name;
    downloads.push({ id, url: url.href, filename });
    // Adapters declare download-time credentials here, separately from their API requests.
    requiresCredentials ||= !!(source.headers.length || source.cookies.length ||
      requiredHeaders?.length || Object.keys(exportHeaders ?? {}).length);
  }
  if (requiresCredentials && !force) {
    return {
      ok: false, needsConfirmation: true, reason: 'custom_credentials', affectedProviders: [route.provider],
      error: '部分文件依赖自定义请求头或隔离的 Cookie，浏览器下载可能失败。建议使用本地下载引擎。',
    };
  }
  const failedRowIds: string[] = [];
  for (const { id, url, filename } of downloads) {
    try {
      await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
    } catch {
      failedRowIds.push(id);
    }
  }
  return { ok: true, browserDownloads: { failedRowIds } };
}
