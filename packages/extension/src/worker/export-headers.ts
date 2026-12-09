import type { RequiredHeader, Resolution } from '../adapters';
import type { CredentialMode } from './settings';

const requiredNames: Record<RequiredHeader, string> = {
  referer: 'referer',
  userAgent: 'user-agent',
  cookie: 'cookie',
};

export function exportHeaders(entry: Resolution, mode: CredentialMode): Record<string, string> {
  if (!entry.source || mode === 'never') return {};
  const required = new Set(entry.requiredHeaders?.map((name) => requiredNames[name]));
  const headers = new Map<string, string>();
  for (const [name, value] of [...entry.source.headers, ...Object.entries(entry.exportHeaders ?? {})]) {
    const key = name.toLowerCase();
    if (key !== 'cookie' && (mode === 'always' || required.has(key))) headers.set(key, value);
  }
  if ((mode === 'always' || required.has('cookie')) && entry.source.cookies.length) {
    headers.set('cookie', entry.source.cookies.map(({ name, value }) => name + '=' + value).join('; '));
  }
  return Object.fromEntries(headers);
}
