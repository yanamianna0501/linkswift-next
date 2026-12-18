import type { Resolution, Selection } from '../adapters';
import { pageDrive } from '../adapters/aliyun';
import { parseRecord } from '../adapters/common';
import type { Projection } from '../bridge/project';
import { fileIdentity, owner, shareDigest } from '../shared/identity';
import type { Route } from '../shared/routes';
import { loadProjection, resolveProvider, selections } from './provider';
import type { StoredJob } from './job-store';

export async function withIdentity(file: Selection): Promise<Selection> {
  const digest = await shareDigest(file.meta);
  return digest ? { ...file, meta: { ...file.meta, shareDigest: digest } } : file;
}

export function projected(route: Route, projection: Projection, file: Selection) {
  const meta = { ...file.meta };
  const page = projection.share;
  if (route.mode === 'share') {
    if (route.provider === 'uc' || route.provider === 'quark') {
      meta.pwd_id = page.pwd_id;
      meta.stoken ||= page.stoken;
    } else {
      if (route.provider === 'tcloud' && meta.shareId != null) meta.perFileShare = true;
      meta.shareId ??= page.shareId;
    }
  }
  if (meta.driveId === undefined && meta.drive_id === undefined && page.driveId !== undefined) meta.driveId = page.driveId;
  if (route.provider === 'aliyun') {
    const account = parseRecord(projection.storage.token);
    const user = owner({ userId: account.user_id ?? account.userId }).accountId;
    if (user && !owner(meta).accountId) meta.accountId = user;
    if (route.mode === 'home' && !owner(meta).driveId) meta.driveId = pageDrive(route.page, account);
  }
  const accountId = owner(page).accountId;
  if (accountId && !owner(meta).accountId) meta.accountId = accountId;
  return withIdentity({ ...file, meta });
}

export async function matchFiles(route: Route, projection: Projection, files: Selection[]) {
  const byKey = new Map<string, Selection | null>();
  const listed = new Set<string>();
  const candidates = await Promise.all(selections(projection.files).map(file => projected(route, projection, file)));
  for (const file of candidates) {
    listed.add(file.id);
    const key = fileIdentity(route.provider, file);
    byKey.set(key, byKey.has(key) ? null : file);
  }
  return Promise.all(files.map(async raw => {
    const file = await withIdentity(raw);
    const key = fileIdentity(route.provider, file);
    const fresh = listed.has(file.id) ? byKey.get(key) : await projected(route, projection, { ...file, meta: {} });
    if (!fresh || fileIdentity(route.provider, fresh) !== key) return;
    if (file.meta?.perFileShare && !fresh.meta?.perFileShare) return;
    const meta = { ...file.meta, ...fresh.meta };
    if (route.mode === 'share' && (route.provider === 'uc' || route.provider === 'quark')) {
      meta.stoken = fresh.meta?.stoken || projection.share.stoken || file.meta?.stoken;
      meta.share_fid_token = fresh.meta?.share_fid_token ?? fresh.meta?.shareFidToken ??
        file.meta?.share_fid_token ?? file.meta?.shareFidToken;
    }
    return { ...file, meta };
  }));
}

export type VerifiedProjection = { route: Route; tab: number; fileId: string; projection: Projection };

export async function verifySourceTab(route: Route, tab: number, job: StoredJob): Promise<{ verified?: VerifiedProjection } | undefined> {
  const { fileMeta: meta, spec } = job;
  if (!owner(meta).accountId && !owner(meta).driveId && !meta.shareDigest) return {};
  const projection = await loadProjection(route, tab, undefined, true, [spec.fileId]);
  const [match] = await matchFiles(route, projection, [{ id: spec.fileId, name: spec.fileName, size: null, meta }]);
  return match ? { verified: { route, tab, fileId: spec.fileId, projection } } : undefined;
}

export async function refreshFiles(route: Route, tab: number, document: string | undefined, files: Selection[],
  fetcher: typeof fetch, refresh = true, verified?: VerifiedProjection): Promise<Resolution[]> {
  const projection = verified && verified.route === route && verified.tab === tab && document === undefined &&
    files.length === 1 && files[0].id === verified.fileId
    ? verified.projection : await loadProjection(route, tab, document, true, files.map(file => file.id));
  const matched = await matchFiles(route, projection, files);
  const valid = matched.filter(file => file !== undefined);
  const results = valid.length ? await resolveProvider(route, tab, projection, valid, fetcher, { refresh }) : [];
  const key = (file: Selection) => JSON.stringify([fileIdentity(route.provider, file), file.relativePath]);
  const byKey = new Map<string, Resolution[]>();
  for (const result of results) {
    if (!result) continue;
    const identity = key(await withIdentity(result.file));
    const group = byKey.get(identity) ?? [];
    group.push(result);
    byKey.set(identity, group);
  }
  return files.map((file, index) => {
    const match = matched[index];
    const result = match && byKey.get(key(match))?.shift();
    if (!result || !match) return { file, source: null, error: 'INVALID_SELECTION' };
    return { ...result, file: { ...match, expectedHash: match.expectedHash ?? result.file.expectedHash } };
  });
}
