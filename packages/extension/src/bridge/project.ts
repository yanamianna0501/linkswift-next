import type { SelectionError } from '../shared/messages';
import type { Provider } from '@linkswift/protocol';

export type ProjectionOptions = {
  href: string;
  provider: Provider;
  classroom: boolean;
  selection: boolean;
  exactPage?: boolean;
  fileIds?: string[];
};

export type Projection = {
  files: unknown[];
  listingPending?: boolean;
  selectionOverflow?: boolean;
  selectionCount?: number;
  selectionErrors?: SelectionError[];
  storage: Record<string, string>;
  share: Record<string, unknown>;
};

// Chrome serializes this function to run in MAIN. Keep all dependencies inside it.
export function projectPage(options: ProjectionOptions): Projection | null {
  // Chrome can omit the fragment on ordinary list pages.
  if (location.href !== options.href &&
      (options.exactPage || location.href.split('#', 1)[0] !== options.href)) return null;
  const { provider } = options;
  type Bag = Record<string, unknown>;
  const record = (value: unknown): Bag => value && typeof value === 'object' ? value as Bag : {};
  const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
  const scalar = (value: unknown) => typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
  const fields = (value: unknown, allowed: readonly string[]) => {
    const source = record(value);
    const result: Bag = {};
    for (const key of allowed) {
      const item = source[key];
      if (scalar(item) && (typeof item !== 'string' || item.length <= 8192)) result[key] = item;
    }
    return result;
  };
  const hashes = (row: Bag) => {
    const supplied = record(row.expectedHash);
    const name = provider === 'baidu' ? 'md5' : provider === 'aliyun' ? row.content_hash_name : undefined;
    const raw = provider === 'baidu' ? row.md5 : provider === 'aliyun' ? row.content_hash : undefined;
    const algorithm = typeof name === 'string' && raw != null ? name.toLowerCase() : supplied.algorithm;
    const value = raw ?? supplied.value;
    if (algorithm !== 'sha256' && algorithm !== 'sha1' && algorithm !== 'md5') return {};
    if (raw != null && provider === 'aliyun' && algorithm === 'md5') return {};
    if (typeof value !== 'string' || value.length !== { sha256: 64, sha1: 40, md5: 32 }[algorithm] ||
        !/^[a-f0-9]+$/i.test(value)) return {};
    return { expectedHash: { algorithm, value: value.toLowerCase() } };
  };
  const validate = (files: Bag[], count: number) => {
    if (!options.selection) return { files: [] };
    const selectionErrors: SelectionError[] = [];
    files.forEach(({ id, name }, index) => {
      if (typeof id !== 'string' || !id || id.length > 256 || /[\r\n\0]/.test(id) || !id.isWellFormed()) {
        selectionErrors.push({ index, field: 'id' });
      } else if (typeof name !== 'string' || !name || name.length > 1024 || name.includes('\0') || !name.isWellFormed()) {
        selectionErrors.push({ index, field: 'name' });
      }
    });
    return { files, selectionCount: count, selectionErrors, ...(count > 256 && { selectionOverflow: true }) };
  };
  const vue = (selector: string) => record(record(document.querySelector(selector)).__vue__);
  const react = (selector: string, ...keySets: string[][]) => {
    const findProps = (source: unknown) => {
      const value = record(source);
      return keySets.some((keys) => keys.every((key) => value[key] !== undefined)) ? value : null;
    };
    for (const match of document.querySelectorAll(selector)) {
      let node: Element | null = match;
      for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
        const own = record(node);
        const ownKeys = Object.keys(own);
        const key = ownKeys.find((name) => /^__react(?:Fiber|InternalInstance)\$/.test(name));
        let fiber = key ? record(own[key]) : {};
        const legacy = record(record(fiber._currentElement)._owner);
        const legacyProps = findProps(record(legacy._instance).props);
        if (legacyProps) return legacyProps;
        for (let level = 0; level < 16 && Object.keys(fiber).length; level++) {
          const props = findProps(fiber.pendingProps) ?? findProps(fiber.memoizedProps) ??
            findProps(record(fiber.stateNode).props);
          if (props) return props;
          fiber = record(fiber.return);
        }
        const propKey = ownKeys.find((name) => name.startsWith('__reactProps$'));
        const ownProps = propKey ? findProps(own[propKey]) : null;
        if (ownProps) return ownProps;
      }
    }
    return {};
  };
  const matches = (rows: unknown, keys: unknown, column: string) => {
    const selected = new Set((typeof keys === 'string' ? keys.split(',') : list(keys)).map(String));
    return list(rows).filter((row) => selected.has(String(record(row)[column])));
  };
  const aliyunId = (row: Bag) => {
    const raw = record(row.rawFile);
    return row.fileId ?? row.file_id ?? raw.fileId ?? raw.file_id ?? raw.id ?? row.id;
  };
  const aliyunFile = (row: Bag) => {
    const rawFile = row.rawFile;
    if (!rawFile || typeof rawFile !== 'object') return row;
    const raw = record(rawFile);
    const file = { ...raw, ...row };
    // MobX accessors can be non-enumerable or leave fields unset on the model.
    for (const key of ['accountId', 'userId', 'driveId', 'drive_id', 'fileId', 'file_id', 'name', 'size', 'type', 'sha256', 'content_hash', 'content_hash_name']) {
      file[key] = row[key] ?? raw[key];
    }
    return file;
  };
  const storage: Record<string, string> = {};
  const exact: Record<string, string[]> = {
    aliyun: ['token'],
    tcloud: ['accessToken'],
    xunlei: ['deviceid'],
    guangya: ['deviceid'],
    '123pan': ['authorToken', 'LoginUuid'],
    mockdrive: ['mock_access_token'],
  };
  const storageKeys = new Set(exact[provider] ?? []);
  if (provider === 'xunlei' || provider === 'guangya') {
    for (let i = 0; i < Math.min(localStorage.length, 1000); i++) {
      const key = localStorage.key(i);
      if (key && /^credentials_[\w-]+$|^captcha_[\w-]+$/.test(key)) storageKeys.add(key);
    }
  }
  for (const key of storageKeys) {
    const value = localStorage.getItem(key) ?? (provider === 'aliyun' ? sessionStorage.getItem(key) : null);
    if (value !== null && value.length <= 16384) storage[key] = value;
  }

  const shareFields = [
    'pwd_id', 'surl', 'bdstoken', 'uk', 'shareId', 'code', 'jsToken', 'sekey', 'sign', 'timestamp', 'stoken',
    'primaryid', 'baiduid', 'accountId', 'userId', 'shareToken', 'shareTokenExpiry', 'driveId',
  ];
  const metadata = [
    'path', 'drive_id', 'driveId', 'contentID', 'contentSuffix', 'downloadUrl', 'shareId', 'kind',
    'resType', 'FileId', 'share_fid_token', 'shareFidToken', 'stoken', 'S3KeyFlag', 's3keyFlag', 'Etag', 'etag',
    'Type', 'ShareKey',
  ];
  const fileMetadata = (value: unknown) => {
    const meta = fields(value, metadata);
    const source = record(value);
    for (const key of ['accountId', 'userId']) {
      const id = source[key];
      if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) meta[key] = String(id);
      if (typeof id === 'string' && /^[\w.@-]{1,256}$/.test(id)) meta[key] = id;
    }
    return meta;
  };
  const aliyunShare: Bag = {};
  if (provider === 'aliyun') {
    const shareId = /^\/s\/([^/]+)/.exec(location.pathname)?.[1] ??
      (options.classroom && /^\/ui\/aliyun\/share\/?$/.test(location.pathname) ? 'fixtureShare' : undefined);
    if (shareId) {
      aliyunShare.shareId = shareId;
      const readToken = (raw: string | null, scoped: boolean) => {
        if (!raw || raw.length > 16384) return;
        let parsed: unknown;
        try { parsed = JSON.parse(raw); }
        catch { parsed = raw; }
        const stored = record(parsed);
        const match = stored[shareId] ?? record(stored.tokens)[shareId];
        const entry = record(match ?? parsed);
        const bound = entry.share_id ?? entry.shareId;
        if (bound !== undefined && bound !== shareId) return;
        const token = entry.share_token ?? entry.shareToken ?? entry.token ??
          (typeof match === 'string' ? match : typeof parsed === 'string' ? parsed : undefined);
        if (typeof token !== 'string' || !token || token.length > 8192 || (/\s/.test(token) || token.includes('\0'))) return;
        const expiry = entry.expire_time ?? entry.expires_at ?? entry.expiration ?? entry.expiresAtMs ?? entry.expireTime;
        const numeric = Number(expiry);
        const until = Number.isFinite(numeric) ? (numeric < 1e10 ? numeric * 1000 : numeric) : Date.parse(String(expiry));
        if (expiry != null && !(until > Date.now())) return;
        return { token, expiry, until: until || 0, scoped: scoped || Boolean(match) || bound === shareId };
      };
      const bases = ['shareToken', 'share_token', 'shareTokenInfo', 'share_token_info'];
      const candidates = [sessionStorage, localStorage].flatMap((store) => bases.flatMap((base) => [
        ...['_', ':', '-'].map((separator) => readToken(store.getItem(base + separator + shareId), true)),
        readToken(store.getItem(base), false),
      ])).filter((candidate) => candidate !== undefined);
      const current = candidates.sort((a, b) => Number(b.scoped) - Number(a.scoped) || b.until - a.until)[0];
      if (current) {
        aliyunShare.shareToken = current.token;
        aliyunShare.shareTokenExpiry = current.expiry;
      }
    }
  }
  if (options.classroom) {
    const fixture = vue('[data-fixture-selection]');
    // A reopened page mounts its listing asynchronously and starts with no checked rows.
    if (options.fileIds && !Array.isArray(fixture.files)) {
      return { listingPending: true, files: [], storage, share: {} };
    }
    const files = options.fileIds
      ? matches(fixture.files, options.fileIds, 'id')
      : list(fixture.selection);
    return {
      storage,
      share: fields({ ...record(fixture.share), ...aliyunShare }, shareFields),
      ...validate(options.selection && files.length <= 256 ? files.map((file) => ({
        ...fields(file, ['id', 'name', 'size', 'sha256', 'folder']),
        ...hashes(record(file)), meta: fileMetadata(record(file).meta),
      })) : [], files.length),
    };
  }

  const global = record(window);
  const share: Bag = { ...aliyunShare };
  let rows: unknown[] = [];
  if (provider === 'baidu') {
    const locals = record(global.locals);
    const context = record(global.yunData ?? locals);
    let dump: Bag = {};
    if (/^\/(?:s|share|embed|aipan)\//.test(location.pathname) && typeof locals.dump === 'function') {
      try { dump = record(locals.dump()); } catch { /* The share runtime may still be loading. */ }
    }
    Object.assign(share, fields(context, shareFields), fields(global, shareFields));
    share.shareId ??= record(dump.shareid).value ?? context.shareid ?? context.SHARE_ID;
    share.uk ??= record(dump.share_uk).value ?? context.share_uk ?? context.SHARE_UK;
    share.bdstoken ??= record(dump.bdstoken).value;
    const cache = record(record(record(global.cache).list).config);
    share.sekey ??= global.currentSekey ?? record(cache.params).sekey;
    if (options.selection) {
      const core = vue('.wp-s-core-pan');
      const files = vue('.file-list');
      const source = vue('.list-view, .module-share-file-list');
      rows = [source.selectedList, core.selectedList, list(files.allFileList).filter((row) => record(row).selected)]
        .map(list).find((set) => set.length > 0) ?? [];
      const info = list(context.FILEINFO);
      if (options.fileIds && list(files.allFileList).length) rows = matches(files.allFileList, options.fileIds, 'fs_id');
      let multiple = info.length > 1 || list(files.allFileList).length > 1;
      const root = document.querySelector('#app');
      if (/^\/(?:s|share|embed|aipan)\//.test(location.pathname) && root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let single: unknown;
        for (let i = 0; i < 4096; i++) {
          const node = i === 0 ? root : walker.nextNode();
          if (!node) break;
          const host = record(node);
          const component = record(host.__vueParentComponent ?? host.__vue__);
          const type = record(component.type);
          const name = type.name ?? type.__name ?? record(component.$options).name;
          const props = record(component.props ?? component.$props);
          if (name === 'ListView') {
            const files = list(record(props.files).value ?? props.files);
            multiple ||= files.length > 1;
            if (typeof props.isSelected === 'function') {
              const isSelected = props.isSelected;
              rows = files.filter((file) => {
                const id = record(file).fs_id;
                try { return isSelected(file) || isSelected(String(id)) || isSelected(id); }
                catch { return false; }
              });
              break;
            }
          }
          if (name === 'ShareHeader' && record(props.context).pageKind === 'single') {
            const source = record(props.context).files;
            const candidates = list(record(source).value ?? source);
            multiple ||= candidates.length > 1;
            if (candidates.length === 1) single = candidates[0];
          }
          if (['DocViewer', 'FileInfoPreview', 'PicturePreview', 'AudioPreview', 'VideoPreview'].includes(String(name))) {
            single ??= props.file;
          }
        }
        if (rows.length === 0 && !multiple && single) rows = [single];
      }
      if (rows.length === 0 && !/^\/(?:s|share|embed|aipan)\//.test(location.pathname) &&
          typeof global.require === 'function') {
        try {
          const system = record(global.require('system-core:context/context.js'));
          const fileList = record(record(system.instanceForSystem).list);
          if (typeof fileList.getSelected === 'function') rows = list(fileList.getSelected());
        } catch { /* Modern pages expose the selection through Vue. */ }
      }
      if (rows.length === 0 && !multiple) {
        const single = record(context.file ?? info[0]);
        if (single.fs_id !== undefined) rows = [single];
      }
    }
  } else if (provider === 'aliyun') {
    const selector = '[class*="node-list-table-view--"], [class*="node-list-grid-view--"], [class*="node-list--"], [class^="banner--"]';
    const state = react(selector, ['dataSource', 'selectedKeys'], ['dataSource', 'selectedRowKeys'],
      ['items', 'selectedKeys'], ['files', 'selectedKeys'], ['selectedItems']);
    const view = react(selector, ['driveId'], ['drive_id']);
    const modelState = react(selector, ['listModel'], ['localStore']);
    const model = record(modelState.listModel ?? record(modelState.localStore).listModel ?? modelState.localStore);
    const drive = state.driveId ?? state.drive_id ?? view.driveId ?? view.drive_id ?? model.driveId ?? model.drive_id;
    if (typeof drive === 'string') share.driveId = drive;
    if (options.selection) {
      const matchFiles = (files: unknown, selected: unknown) => {
        const ids = Object.prototype.toString.call(selected) === '[object Set]' ? Array.from(selected as Set<unknown>) :
          typeof selected === 'string' ? selected.split(',') : list(selected);
        const keys = new Set(ids.map(String));
        if (!keys.size) return [];
        return list(files).filter((item) => keys.has(String(aliyunId(record(item)))));
      };
      for (const files of [state.dataSource, state.items, state.files]) {
        rows = matchFiles(files, options.fileIds ?? state.selectedKeys ?? state.selectedRowKeys);
        if (rows.length) break;
      }
      if (!rows.length) rows = list(state.selectedItems);
      if (!rows.length) rows = list(model.selectedItems);
      for (const files of [model.list, model.rawList]) {
        if (rows.length) break;
        rows = matchFiles(files, options.fileIds ?? model.selectedIds ?? record(model.selectModel).selected);
      }
      if (!rows.length && share.shareId) {
        const banner = react('[class^="banner--"]', ['file'], ['fileInfo']);
        const single = record(banner.file ?? banner.fileInfo);
        if (single.fileId ?? single.file_id) rows = [single];
      }
    }
  } else if (provider === 'mcloud' && options.selection) {
    rows = list(vue('.main_file_list').selectList).map((row) => record(row).item);
    if (rows.length === 0) {
      const home = vue('.home-page');
      const watchers = record(home._computedWatchers);
      const files = list(record(watchers.fileList).value);
      const dirs = list(record(watchers.dirList).value);
      rows = [...list(home.selectedFile).map((index) => files[Number(index)]),
        ...list(home.selectedDir).map((index) => ({ ...record(dirs[Number(index)]), folder: true }))];
    }
  } else if (provider === 'tcloud') {
    const fileList = vue('.c-file-list');
    const info = vue('.info-detail');
    const detail = info.fileDetail;
    if (/^\/web\/share(?:\/|$)/.test(location.pathname)) {
      const content = vue('.share-content');
      share.shareId = [content.shareId, record(content.shareInfo).shareId, fileList.shareId,
        info.shareId, record(detail).shareId, global.shareId]
        .find((value) => typeof value === 'string' && value.length > 0 || typeof value === 'number' && Number.isSafeInteger(value));
    }
    if (options.selection) {
      rows = list(fileList.selectedList);
      if (!rows.length && detail) rows = [detail];
      if (options.fileIds) {
        const wanted = new Set(options.fileIds);
        const listing = [fileList.allFileList, fileList.fileList, fileList.list, fileList.files,
          record(fileList.fileListAO).fileList, record(vue('.share-content').fileListAO).fileList]
          .map(list).find(items => items.length);
        rows = (listing ?? rows).filter((item) => {
          const row = record(item);
          return wanted.has(String(row.fileId ?? row.file_id ?? row.id));
        });
      }
    }
  } else if (provider === 'xunlei' && options.selection) {
    for (const node of document.querySelectorAll('[class*="SourceListItem__item--"]')) {
      const state = record(record(node).__vue__);
      if (list(state.selected).map(String).includes(String(record(state.info).id))) rows.push(state.info);
    }
  } else if (provider === 'guangya') {
    const input = document.querySelector<HTMLInputElement>('input.ant-input[type=text]:not([placeholder*="搜索"])');
    if (input?.value.trim()) share.code = input.value.trim();
    if (options.selection) rows = list(record(react('.swangpan-file-list__root[data-ui="file-list"]', ['model']).model).items)
      .filter((row) => record(row).selected === true).map((row) => record(row).record);
  } else if (provider === 'quark' || provider === 'uc') {
    let state = react('.file-list', ['list', 'selectedRowKeys']);
    if (options.fileIds && !list(state.list).length) state = react('.file-list', ['list']);
    const fact = record(global.factStat);
    const stoken = state.stoken ?? react('.file-list', ['stoken']).stoken;
    share.stoken = stoken;
    share.pwd_id = record(record(fact.ut).baseParams).pwd_id ?? record(record(fact.wa).customStatParams).pwd_id;
    if (options.selection) rows = matches(state.list, options.fileIds ?? state.selectedRowKeys, 'fid')
      .map((row) => ({ ...record(row), stoken: stoken ?? record(row).stoken }));
  } else if (provider === '123pan' && options.selection) {
    const state = react('.ant-table-wrapper, .tiled-list, .file-list, .single-file-sharing-container-content, .custom-table-wrapper, [class^="mfy_h-table-module__shell__"]',
      ['dataSource'], ['loadedFileList'], ['files'], ['file']);
    const set = state.dataSource ?? state.loadedFileList ?? state.files;
    const selected = new Set(matches(set, record(state.rowSelection).selectedRowKeys, 'FileId'));
    rows = options.fileIds ? matches(set, options.fileIds, 'FileId') :
      list(set).filter((row) => selected.has(row) || record(row).checked === true);
    const single = record(state.file);
    if (single.S3KeyFlag ?? single.s3keyFlag) rows.push(state.file);
  }
  return {
    ...validate((rows.length > 256 ? [] : rows).map((item) => {
      const source = record(item);
      const row = provider === 'aliyun' ? aliyunFile(source) : source;
      const id = provider === 'aliyun' ? aliyunId(source) : row.fs_id ?? row.fileId ?? row.file_id ?? row.contentID ?? row.fid ?? row.FileId ?? row.resId ?? row.id;
      const name = row.server_filename ?? row.filename ?? row.fileName ?? row.contentName ??
        row.file_name ?? row.FileName ?? row.resName ?? row.coName ?? row.caName ?? row.name;
      const size = row.size ?? row.contentSize ?? row.Size ?? row.fileSize ?? row.file_size ?? row.coSize;
      const mcloudFolder = provider === 'mcloud' &&
        (row.dirEtag !== undefined || (row.caName !== undefined && row.coName === undefined));
      const file = {
        id: typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id,
        name,
        sha256: provider === 'aliyun' ? row.sha256 : undefined,
        size: typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? String(size) : size ?? null,
        folder: row.folder === true || row.isdir === 1 || row.isdir === '1' || row.isFolder === true ||
          row.type === 'folder' || row.kind === 'drive#folder' || row.resType === 2 || row.Type === 1 ||
          row.file === false || mcloudFolder || (provider === 'aliyun' && row.type === 'backupfolder'),
      };
      return { ...fields(file, ['id', 'name', 'size', 'sha256', 'folder']), ...hashes(row), meta: fileMetadata(row) };
    }), rows.length),
    storage,
    share: fields(share, shareFields),
  };
}
