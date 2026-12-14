import type { Provider } from '@linkswift/protocol';
import type { Selection } from '../adapters';

export function identifier(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^[\w.@-]{1,256}$/.test(value)) return value;
}

export function owner(meta: Selection['meta'] = {}) {
  const accountId = identifier(meta.accountId ?? meta.userId);
  const driveId = identifier(meta.driveId ?? meta.drive_id);
  return { ...(accountId && { accountId }), ...(driveId && { driveId }) };
}

export async function pageDigest(href: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(href));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Only the digest crosses a storage boundary. Raw identifiers come from the bound page.
export async function shareDigest(meta: Selection['meta'] = {}) {
  const raw = meta.pwd_id ?? meta.shareId ?? meta.ShareKey;
  if (typeof raw === 'string' || typeof raw === 'number') return pageDigest(String(raw));
  return typeof meta.shareDigest === 'string' ? meta.shareDigest : undefined;
}

export function fileIdentity(provider: Provider, file: Pick<Selection, 'id' | 'meta'>) {
  const { accountId, driveId } = owner(file.meta);
  return JSON.stringify([provider, accountId, driveId, file.meta?.shareDigest, file.id]);
}
