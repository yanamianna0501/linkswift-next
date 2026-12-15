import type { HashAlgorithm } from '@linkswift/protocol';

export const hashNames: Record<HashAlgorithm, string> = { sha256: 'SHA-256', sha1: 'SHA-1', md5: 'MD5' };
export const megabyte = 1024 * 1024;
export const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  let scaled = value;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit++;
  }
  return `${unit === 0 ? Math.round(scaled) : numberFormat.format(scaled)} ${units[unit]}`;
}
