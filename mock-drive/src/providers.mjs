import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getFixture, uiFixtureIds } from './files.mjs';
import { json, readBody, readJson, redirect, send } from './http.mjs';
import { fixtureToken } from './oauth.mjs';
import { aliyunShareBlocked, faultModes } from './faults.mjs';

export const providers = Object.freeze([
  'baidu', 'aliyun', 'mcloud', 'tcloud', 'xunlei', 'guangya', 'quark', 'uc', '123pan', 'mockdrive',
]);
const folder = Object.freeze({ id: 'folder', name: '课堂文件夹', size: null, sha256: null, folder: true });
const scopedProviders = new Set(['baidu', 'aliyun', 'quark', 'uc', 'mockdrive']);

function outputUrl(context, id, required, params = {}) {
  const url = new URL('/files/' + encodeURIComponent(id), context.origin);
  if (scopedProviders.has(required)) url.searchParams.set('requires', required);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return url.href;
}

export function providerFiles(provider, share = false) {
  return [...uiFixtureIds.map(getFixture), folder].map((file) => ({
    ...file,
    meta: {
      path: file.folder ? '/classroom' : '/classroom/' + file.name,
      driveId: 'classroom',
      contentID: file.id,
      contentName: file.name,
      contentSuffix: file.name.split('.').at(-1),
      fileId: file.id,
      ...(share ? { shareId: 'fixtureShare' } : {}),
      kind: file.folder ? 'drive#folder' : 'drive#file',
      resType: file.folder ? 2 : 1,
      fid: file.id,
      share_fid_token: 'fixture_fid_' + file.id,
      stoken: 'fixture_stoken',
      FileId: file.id,
      S3KeyFlag: 'fixture_key',
      Etag: file.sha256,
      Type: file.folder ? 1 : 0,
      Size: file.size,
      FileName: file.name,
      provider,
    },
  }));
}

function listIds(input) {
  return Array.isArray(input) ? input.slice(0, 100).map(String) : [];
}

export async function handleProviderApi(request, response, url, context, provider, method) {
  if (method === 'files' && request.method === 'GET') {
    return json(response, 200, { files: providerFiles(provider, url.searchParams.get('view') === 'share') });
  }
  if (method === 'resolve' && request.method === 'POST') {
    const body = readJson(await readBody(request));
    if (!Array.isArray(body?.ids) || body.ids.length > 100 ||
        body.ids.some((value) => typeof value !== 'string')) {
      return json(response, 400, { error: 'invalid_selection' });
    }
    const auth = url.searchParams.get('auth');
    const mode = url.searchParams.get('case') ?? body.case;
    const cookie = (request.headers.cookie ?? '').split(';').map((value) => value.trim());
    if ((auth === 'bearer' || auth === 'all') && request.headers.authorization !== 'Bearer ' + fixtureToken ||
        (auth === 'cookie' || auth === 'all') && !cookie.includes('mock_session=classroom')) {
      return json(response, 401, { error: 'missing_credentials' });
    }
    if (mode && !faultModes.includes(mode)) return json(response, 400, { error: 'invalid_mode' });
    const scenario = url.searchParams.get('scenario') ?? '';
    const job = url.searchParams.get('job') ?? '';
    const scope = url.searchParams.get('scope');
    const expiresAtMs = Date.now() + 60_000;
    const renew = mode === 'expired' && context.faults.renewals(scenario, response);
    const items = [...new Set(body.ids)].filter((id) => getFixture(id)).map((id) => {
      const key = JSON.stringify([provider, id, job]);
      const renewed = renew && renew(key);
      return {
        id, expiresAtMs, url: outputUrl(context, id, provider, { case: mode, auth, scenario, job, scope, ticket: renewed ? 'renewed' : '' }),
      };
    });
    return json(response, 200, { items });
  }
  return send(response, 405, '', undefined, { allow: method === 'files' ? 'GET' : 'POST' });
}

function baiduReplay(request, response, url, context, path, body) {
  if (path === '/rest/2.0/xpan/file' && request.method === 'GET') {
    if (url.searchParams.get('access_token') !== fixtureToken) return json(response, 200, { errno: 110 });
    const list = url.searchParams.get('dir') === '/classroom' ? uiFixtureIds.slice(0, 2).map((id) => {
      const fixture = getFixture(id);
      return { fs_id: id, server_filename: fixture.name, size: fixture.size, isdir: 0, path: '/classroom/' + fixture.name };
    }) : [];
    return json(response, 200, { errno: 0, list });
  }
  if (path === '/share/tplconfig' && request.method === 'GET') {
    return json(response, 200, { errno: 0, data: { sign: 'fixture_sign', timestamp: 1750000000 } });
  }
  const home = path === '/rest/2.0/xpan/multimedia' && request.method === 'GET';
  const share = path === '/api/sharedownload' && request.method === 'POST';
  if (!home && !share) return send(response, 404);
  const valid = home
    ? url.searchParams.get('access_token') === fixtureToken && url.searchParams.get('dlink') === '1'
    : url.searchParams.get('sign') === 'fixture_sign' && Boolean(body.primaryid && body.uk);
  if (!valid) return json(response, 200, { errno: 110 });
  const list = listIds(readJson(home ? url.searchParams.get('fsids') : body.fid_list))
    .filter((id) => getFixture(id)).reverse().map((id) => ({ fs_id: id, dlink: outputUrl(context, id, 'baidu') }));
  return json(response, 200, { errno: 0, list });
}


const aliyunDrives = new Set(['classroom', 'classroom-backup', 'classroom-resource']);
const aliyunShareToken = 'fixture-aliyun-share';

function aliyunFile(id) {
  const file = getFixture(id);
  return file ? { file_id: id, name: file.name, type: 'file', size: file.size, sha256: file.sha256 } : null;
}

function aliyunChildren(parent) {
  if (parent === 'folder') return [
    aliyunFile('one'), { file_id: 'subfolder', name: '子目录', type: 'folder' },
  ];
  if (parent === 'subfolder') return [aliyunFile('unicode')];
  if (parent === 'root') return [
    ...uiFixtureIds.map(aliyunFile), { file_id: folder.id, name: folder.name, type: 'folder' },
  ];
  return [];
}

async function aliyunReplay(request, response, url, context, path, body) {
  if (request.method !== 'POST') return json(response, 405, { code: 'MethodNotAllowed' });
  const shareRequest = path === '/v2/file/get_share_link_download_url' ||
    path === '/adrive/v2/file/list_by_share' || path === '/adrive/v2/file/copy';
  let page;
  if (shareRequest) {
    try { page = new URL(request.headers.referer); } catch { /* A missing referrer fails the share check. */ }
    const shareId = page?.pathname.match(/^\/s\/([^/]+)/)?.[1] ??
      (page?.pathname === '/ui/aliyun/share' ? 'fixtureShare' : undefined);
    if (request.headers['x-share-token'] !== aliyunShareToken) {
      return json(response, 403, { code: 'ShareLinkTokenInvalid' });
    }
    if (page?.origin !== context.origin || !shareId || body.share_id !== shareId) {
      return json(response, 404, { code: 'ShareLinkNotFound' });
    }
  }

  const { drive_id: drive, parent_file_id: parent, file_id: fileId } = body;
  const entries = context.aliyunFiles;
  const saved = entries.get(fileId);
  switch (path) {
    case '/v2/user/get':
      return json(response, 200, { default_drive_id: 'classroom' });
    case '/adrive/v3/file/list':
    case '/adrive/v2/file/list_by_share': {
      if (!shareRequest && !aliyunDrives.has(drive)) return json(response, 400, { code: 'InvalidDriveId' });
      const items = [
        ...aliyunChildren(parent),
        ...(!shareRequest ? [...entries.values()].filter((item) => item.drive_id === drive && item.parent_file_id === parent) : []),
      ];
      const offset = Number(body.marker ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return json(response, 400, { code: 'InvalidMarker' });
      const limit = 1;
      return json(response, 200, { items: items.slice(offset, offset + limit), next_marker: offset + limit < items.length ? String(offset + limit) : '' });
    }
    case '/adrive/v2/file/createWithFolders': {
      if (drive !== 'classroom' || body.type !== 'folder' || !body.name || body.check_name_mode !== 'refuse' ||
        (parent !== 'root' && entries.get(parent)?.type !== 'folder')) {
        return json(response, 400, { code: 'InvalidDestination' });
      }
      if ([...entries.values()].some((item) => item.parent_file_id === parent && item.name === body.name)) {
        return json(response, 409, { code: 'AlreadyExist.File' });
      }
      const item = { drive_id: drive, file_id: randomUUID(), parent_file_id: parent, name: body.name, type: 'folder' };
      entries.set(item.file_id, item);
      return json(response, 200, item);
    }
    case '/adrive/v2/file/copy': {
      const source = aliyunFile(fileId);
      const target = entries.get(body.to_parent_file_id);
      if (!source || body.to_drive_id !== 'classroom' || target?.type !== 'folder' || body.auto_rename !== true) {
        return json(response, 400, { code: 'InvalidCopy' });
      }
      const item = {
        ...source, drive_id: target.drive_id, file_id: randomUUID(), parent_file_id: target.file_id, fixtureId: fileId,
      };
      entries.set(item.file_id, item);
      return json(response, 200, item);
    }
    case '/v2/recyclebin/trash':
      if (saved?.drive_id !== drive || !saved.fixtureId) return json(response, 404, { code: 'FileNotFound' });
      entries.delete(fileId);
      return json(response, 200, { drive_id: drive, file_id: fileId });
    case '/v2/file/get_share_link_download_url':
      if ((url.searchParams.get('case') ?? page?.searchParams.get('case')) === aliyunShareBlocked) {
        return json(response, 403, { code: 'ShareLinkDownloadNotAllowed' });
      }
      break;
    case '/v2/file/get_download_url':
      if (!aliyunDrives.has(drive) || (saved && saved.drive_id !== drive)) {
        return json(response, 400, { code: 'InvalidDriveId' });
      }
      break;
    default:
      return json(response, 404, { code: 'unknown_replay_request' });
  }

  const fixtureId = saved?.fixtureId ?? fileId;
  if (!getFixture(fixtureId) || fileId === url.searchParams.get('fail')) {
    return json(response, 404, { code: 'FileNotFound' });
  }
  if (fixtureId === 'unicode') await delay(35);
  return json(response, 200, {
    file_id: fileId, ...(shareRequest ? { share_id: body.share_id } : { drive_id: drive }),
    url: outputUrl(context, fixtureId, 'aliyun', { saved: saved?.file_id }),
    expiration: new Date(Date.now() + 60_000).toISOString(),
  });
}

function replayAuth(provider, request, body, url) {
  const headers = request.headers;
  if (provider === 'aliyun') return headers.authorization === 'Bearer fixture-aliyun' && Boolean(headers['x-canary']);
  if (provider === 'mcloud') return headers.authorization === 'fixture-mcloud' &&
    /^.{19},[A-Za-z0-9]{16},[A-F0-9]{32}$/.test(headers['mcloud-sign'] ?? '');
  if (provider === 'tcloud' && url.pathname.endsWith('getFileDownloadUrl.action')) {
    return headers.accesstoken === 'fixture_tcloud' && /^[a-f0-9]{32}$/.test(headers.signature ?? '');
  }
  if (provider === 'xunlei' && url.pathname.endsWith('/captcha/init')) {
    return /^1\.[a-f0-9]{32}$/.test(body.meta?.captcha_sign ?? '');
  }
  if (provider === 'xunlei' || provider === 'guangya') {
    return headers.authorization === 'Bearer fixture-provider' &&
      headers['x-device-id'] === '0123456789abcdefghijklmnopqrstuv' &&
      (provider === 'guangya' ? headers['x-captcha-token'] === 'fixture_captcha' :
        ['fixture_captcha', 'fixture_renewed_captcha'].includes(headers['x-captcha-token']));
  }
  if (provider === '123pan') {
    return headers.authorization === 'Bearer fixture-123pan' && headers.loginuuid === 'fixture-uuid';
  }
  return true;
}

export async function handleReplay(request, response, url, context, provider, path) {
  const body = request.method === 'POST'
    ? request.headers['content-type']?.includes('application/json')
      ? readJson(await readBody(request)) ?? {}
      : Object.fromEntries(new URLSearchParams(await readBody(request)))
    : {};
  context.records.replay.push({
    provider, path, method: request.method, headers: { ...request.headers },
    query: Object.fromEntries(url.searchParams), body,
  });
  if (!replayAuth(provider, request, body, url)) return json(response, 401, { code: 'invalid_credentials' });
  if (context.pagination) await context.pagination.wait(provider, path, body, response);
  if (response.destroyed) return;
  if (provider === 'baidu') return baiduReplay(request, response, url, context, path, body);
  const method = request.method;
  const urlFor = (id) => typeof id === 'string' && getFixture(id) ? outputUrl(context, id, provider) : null;
  let id;
  let download;
  switch (provider) {
    case 'aliyun':
      return aliyunReplay(request, response, url, context, path, body);
    case 'mcloud':
      if (method === 'POST' && path === '/hcy/file/getDownloadUrl' && (download = urlFor(body.fileId))) {
        return json(response, 200, { success: true, data: { url: download } });
      }
      break;
    case 'tcloud':
      if (method === 'GET' && path === '/open/oauth2/ssoH5.action') {
        return redirect(response, '/replay/tcloud/sso-callback?accessToken=fixture_tcloud');
      }
      if (method === 'GET' && path === '/sso-callback') return send(response, 200, 'OK');
      if (method === 'GET' && path === '/open/file/getFileDownloadUrl.action' &&
          (download = urlFor(url.searchParams.get('fileId')))) {
        return json(response, 200, { res_code: 0, fileDownloadUrl: download });
      }
      break;
    case 'xunlei':
      if (method === 'POST' && path === '/v1/shield/captcha/init') {
        return json(response, 200, { captcha_token: 'fixture_renewed_captcha', expires_in: 3600 });
      }
      id = path.match(/^\/drive\/v1\/files\/([^/]+)$/)?.[1];
      if (method === 'GET' && (download = urlFor(id))) {
        return json(response, 200, { web_content_link: download, id });
      }
      break;
    case 'guangya':
      if (method === 'POST' && path === '/nd.bizuserres.s/v1/get_share_access_token' && body.shareId) {
        return json(response, 200, { data: { accessToken: 'fixture_share_token' } });
      }
      if (method === 'POST' && /^\/nd\.bizuserres\.s\/v1\/get_(res|share)_download_url$/.test(path) &&
          (download = urlFor(body.fileId))) {
        if (path.includes('_share_') && body.accessToken !== 'fixture_share_token') break;
        return json(response, 200, { data: { signedURL: download } });
      }
      break;
    case 'quark':
    case 'uc': {
      if (!(request.headers.cookie ?? '').split(';').map((value) => value.trim()).includes('mock_session=classroom')) {
        return json(response, 200, { code: 31001 });
      }
      if (provider === 'quark' && method === 'POST' && path === '/1/clouddrive/chat/conv/file/acquire_dl_token') {
        return json(response, 200, { code: 0, data: { token: 'fixture_social_token', expired_timestamp: Date.now() + 120_000 } });
      }
      if (method === 'POST' && path === '/1/clouddrive/file/download' &&
          Array.isArray(body.fids) && body.fids.length <= 15) {
        if (body.pwd_id && (!body.stoken || !Array.isArray(body.fids_token))) break;
        if (provider === 'quark' && !body.pwd_id && body.token !== 'fixture_social_token') break;
        const data = listIds(body.fids).filter((fid) => urlFor(fid)).map((fid) => ({ fid, download_url: urlFor(fid) }));
        return json(response, 200, { code: 0, data });
      }
      break;
    }
    case '123pan':
      id = body.fileId ?? body.FileID;
      if (method === 'POST' && ['/api/v2/file/download_info', '/api/v2/share/download/info'].includes(path) &&
          (download = urlFor(id))) {
        const params = Buffer.from(download).toString('base64');
        return json(response, 200, {
          code: 0, data: { dispatchList: [{ prefix: context.origin }], downloadPath: '/dispatch?params=' + encodeURIComponent(params) },
        });
      }
      break;
    default:
      break;
  }
  return json(response, 404, { code: 'unknown_replay_request' });
}
