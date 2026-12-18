// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Provider } from '@linkswift/protocol';
import { projectPage } from '../../src/bridge/project';
import { detectRoute } from '../../src/shared/routes';
import { isDownload, selections } from '../../src/worker/provider';

const project = (provider: Provider, selection = true) =>
  projectPage({ href: location.href, provider, classroom: false, selection })!;

function mount(className: string, state: Record<string, unknown>) {
  const node = document.createElement('div');
  node.className = className;
  Object.assign(node, state);
  document.body.append(node);
}

beforeEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState({}, '', '/');
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('live provider selection projection', () => {
  it('bounds the Baidu share walk and stops early at a selectable list', () => {
    history.replaceState({}, '', '/s/link');
    const root = document.createElement('div');
    root.id = 'app';
    root.innerHTML = '<span>text</span>'.repeat(4100);
    document.body.append(root);
    const fullScan = vi.spyOn(root, 'querySelectorAll');
    const create = document.createTreeWalker.bind(document);
    const visit = vi.fn();
    vi.spyOn(document, 'createTreeWalker').mockImplementation((node, mask, filter) => {
      const walker = create(node, mask, filter);
      if (node === root) {
        const next = walker.nextNode.bind(walker);
        walker.nextNode = () => { visit(); return next(); };
      }
      return walker;
    });
    const list = { __vueParentComponent: { type: { name: 'ListView' }, props: {
      files: [{ fs_id: 'hit', filename: 'inside' }], isSelected: () => true,
    } } };
    Object.assign(root.children[4096], list);
    expect(project('baidu').files).toEqual([]);
    expect(visit).toHaveBeenCalledTimes(4095);
    expect(fullScan).not.toHaveBeenCalled();
    visit.mockClear();
    Object.assign(root.children[1], list);
    expect(project('baidu').files).toMatchObject([{ id: 'hit' }]);
    expect(visit).toHaveBeenCalledTimes(2);
    visit.mockClear();
    Object.assign(root, list);
    expect(project('baidu').files).toHaveLength(1);
    expect(visit).not.toHaveBeenCalled();
  });

  it('only falls back to a single Baidu file', () => {
    const files = [{ fs_id: 1, filename: 'first' }, { fs_id: 2, filename: 'second' }];
    vi.stubGlobal('yunData', { FILEINFO: files });
    expect(project('baidu').files).toEqual([]);
    files.pop();
    expect(project('baidu').files).toMatchObject([{ id: '1' }]);
  });

  it('falls through empty Aliyun models and matches the underlying file ID', () => {
    const rawList = [{ id: 'wrapper', rawFile: { file_id: 'file', name: 'real.txt' } }];
    mount('node-list--fixture', { __reactProps$test: { listModel: { list: [], rawList, selectedIds: ['file'] } } });
    expect(project('aliyun').files).toMatchObject([{ id: 'file', name: 'real.txt' }]);
  });

  it('reports selection overflow without returning a truncated batch', () => {
    const selectedList = Array.from({ length: 257 }, (_, fs_id) => ({ fs_id, filename: 'file' }));
    mount('file-list', { __vue__: { allFileList: [] } });
    mount('list-view', { __vue__: { selectedList } });
    expect(project('baidu')).toMatchObject({ selectionOverflow: true, files: [] });
    selectedList.pop();
    expect(project('baidu').files).toHaveLength(256);
  });

  it.each(['uc', 'quark'] as const)('finds fresh %s share tokens by file ID after deselection', (provider) => {
    const list = [{ fid: 'id', file_name: 'f', share_fid_token: 'fresh' }];
    mount('file-list', { __reactProps$test: { list, selectedRowKeys: [], stoken: 'new' } });
    const page = projectPage({ href: location.href, provider, classroom: false, selection: true, fileIds: ['id'] });
    expect(page?.files).toMatchObject([{ id: 'id', meta: { stoken: 'new', share_fid_token: 'fresh' } }]);
  });

  it('preserves Baidu legacy filenames and share controls', () => {
    history.replaceState({}, '', '/s/link');
    vi.stubGlobal('yunData', { primaryid: '11', baiduid: 'cookie-id', uk: '22', secret: 'unused' });
    mount('module-share-file-list', {
      __vue__: { selectedList: [{ fs_id: '9007199254740993', filename: 'legacy.txt', size: 1 }] },
    });
    const result = project('baidu');
    expect(result.share).toEqual({ primaryid: '11', baiduid: 'cookie-id', uk: '22' });
    expect(selections(result.files)).toMatchObject([{ id: '9007199254740993', name: 'legacy.txt', size: '1' }]);
  });

  it('finds the Aliyun grid and React ancestor with both selection props', () => {
    mount('node-list-table-view--fixture', { __reactProps$test: { dataSource: [] } });
    mount('node-list-grid-view--fixture', {
      __reactFiber$test: {
        pendingProps: { selectedKeys: ['other'] },
        return: {
          memoizedProps: {
            dataSource: [{ fileId: 'chosen', name: 'ali.txt', driveId: 'disk' }, { fileId: 'other', name: 'other.txt' }],
            selectedKeys: ['chosen'],
            listModel: { selectedItems: [{ fileId: 'modern', name: 'modern.txt' }] },
          },
        },
      },
    });
    expect(selections(project('aliyun').files)).toMatchObject([
      { id: 'chosen', name: 'ali.txt', meta: { driveId: 'disk' } },
    ]);
  });

  it('projects Aliyun listModel selected items with their own drive IDs and raw file fields', () => {
    history.replaceState({}, '', '/drive/file/all');
    const sha256 = 'a'.repeat(64);
    const rawFile = Object.freeze({ drive_id: '369900113', file_id: 'backup', name: 'raw.txt', type: 'file', size: 12 });
    const backup = Object.freeze(Object.defineProperty({ rawFile, name: 'backup.txt', size: undefined, sha256 }, 'driveId', {
      get: () => '594454521',
    }));
    mount('node-list--fixture', { __reactFiber$test: { memoizedProps: { listModel: {
      driveId: '369900113',
      selectedItems: [backup, { fileId: 'resource', driveId: '369900113', name: 'resource.txt', type: 'file', size: 4 }],
      selectedIds: ['other'],
      list: [{ fileId: 'other', name: 'other.txt' }],
    } } } });

    const result = project('aliyun');
    expect(result.share).toEqual({ driveId: '369900113' });
    expect(selections(result.files)).toEqual([
      { id: 'backup', name: 'backup.txt', size: '12', sha256, folder: false, meta: { driveId: '594454521', drive_id: '369900113' } },
      { id: 'resource', name: 'resource.txt', size: '4', sha256: null, folder: false, meta: { driveId: '369900113' } },
    ]);
    expect(project('aliyun', false)).toEqual({ storage: {}, files: [], share: { driveId: '369900113' } });
  });

  it.each([
    ['listModel', ['7', 'raw', 'wrapped', 'generic']],
    ['localStore.listModel', new Set(['7', 'raw', 'wrapped', 'generic'])],
  ])('matches Aliyun selected IDs against the list from %s', (source, selectedIds) => {
    const listModel = {
      driveId: '594454521',
      selectedIds,
      selectedItems: [],
      list: [{ fileId: 'other', name: 'other.txt' }, { fileId: 7, name: 'numeric.txt' },
        { file_id: 'raw', name: 'raw.txt' }, { rawFile: { file_id: 'wrapped', name: 'wrapped.txt' } },
        { id: 'generic', name: 'generic.txt' }],
    };
    const props = source === 'listModel' ? { listModel } : { localStore: { listModel } };
    mount('node-list-grid-view--fixture', { __reactFiber$test: { pendingProps: props } });

    const result = project('aliyun');
    expect(result.share).toEqual({ driveId: '594454521' });
    expect(selections(result.files)).toMatchObject([
      { id: '7', name: 'numeric.txt' }, { id: 'raw', name: 'raw.txt' },
      { id: 'wrapped', name: 'wrapped.txt' }, { id: 'generic', name: 'generic.txt' },
    ]);
  });

  it('matches Aliyun selectModel IDs against localStore.rawList and recognizes backup folders', () => {
    mount('node-list-table-view--fixture', { __reactFiber$test: { memoizedProps: { localStore: {
      drive_id: '594454521',
      selectModel: { selected: new Set(['direct', 'wrapped']) },
      rawList: [
        { file_id: 'direct', name: 'Direct folder', type: 'backupfolder' },
        { rawFile: { file_id: 'wrapped', drive_id: '594454521', name: 'Wrapped folder', type: 'backupfolder' } },
        { file_id: 'other', name: 'Unselected folder', type: 'backupfolder' },
      ],
    } } } });

    const result = project('aliyun');
    expect(result.share).toEqual({ driveId: '594454521' });
    expect(selections(result.files)).toMatchObject([
      { id: 'direct', name: 'Direct folder', folder: true },
      { id: 'wrapped', name: 'Wrapped folder', folder: true, meta: { drive_id: '594454521' } },
    ]);
  });

  it('projects an Aliyun single-file share from banner props', () => {
    history.replaceState({}, '', '/s/shared');
    mount('banner--fixture', { __reactProps$test: { fileInfo: { file_id: 'single', name: 'shared.txt', size: 8 } } });

    const result = project('aliyun');
    expect(result.share).toEqual({ shareId: 'shared' });
    expect(selections(result.files)).toMatchObject([{ id: 'single', name: 'shared.txt', size: '8', folder: false }]);
  });

  it('projects Mcloud Vue 2 coName, coSize, and both folder markers', () => {
    mount('main_file_list', {
      __vue__: { selectList: [
        { item: { contentID: 1, coName: 'file.txt', coSize: 24, caName: 'parent' } },
        { item: { contentID: 2, caName: 'directory' } },
        { item: { contentID: 3, coName: 'etag directory', dirEtag: 'dir' } },
      ] },
    });
    expect(selections(project('mcloud').files)).toMatchObject([
      { id: '1', name: 'file.txt', size: '24', folder: false },
      { id: '2', name: 'directory', size: null, folder: true },
      { id: '3', name: 'etag directory', size: null, folder: true },
    ]);
  });

  it('projects only the requested Tianyi files with their own share IDs', () => {
    history.replaceState({}, '', '/web/share');
    mount('c-file-list', { __vue__: { shareId: 'page', selectedList: [], allFileList: [
      { id: 1, name: 'first', shareId: 'one' }, { fileId: 2, fileName: 'second', shareId: 'two' },
    ] } });
    const page = projectPage({ href: location.href, provider: 'tcloud', classroom: false, selection: true, fileIds: ['2'] });
    expect(page?.files).toMatchObject([{ id: '2', meta: { shareId: 'two' } }]);
  });

  it.each(['share-content', 'c-file-list', 'info-detail'])('reads the Tcloud share ID from Vue on .%s', className => {
    history.replaceState({}, '', '/web/share');
    mount(className, { __vue__: { shareId: 42 } });
    expect(project('tcloud', false)).toMatchObject({ files: [], share: { shareId: 42 } });
  });

  it.each(['alipan.com', 'www.alipan.com', 'aliyundrive.com', 'www.aliyundrive.com'])(
    'detects all Aliyun drive variants and shares on %s', (host) => {
      for (const path of ['/drive', '/drive/file/backup', '/drive/file/resource']) {
        expect(detectRoute(`https://${host}${path}`, 'live')).toMatchObject({ provider: 'aliyun', mode: 'home' });
      }
      expect(detectRoute(`https://${host}/s/key/folder/xyz`, 'live')).toMatchObject({ provider: 'aliyun', mode: 'share' });
      expect(detectRoute(`https://${host}/s/`, 'live')).toBeNull();
    },
  );

  it.each([1, '2001-01-01T00:00:00Z', Date.now() - 1])('ignores an expired scoped token (%s)', expiry => {
    history.replaceState({}, '', '/s/current');
    sessionStorage.setItem('share_token_current', JSON.stringify({ token: 'expired', expires_at: expiry }));
    localStorage.setItem('share_token_current', JSON.stringify({ token: 'valid', expires_at: Date.now() + 60_000 }));
    expect(project('aliyun', false).share.shareToken).toBe('valid');
  });

  it('preserves mixed selection size and item validation failures', () => {
    mount('list-view', { __vue__: { selectedList: [
      { fs_id: 1, filename: 'ok' }, { fs_id: Number.MAX_SAFE_INTEGER + 1, filename: 'unsafe' },
      { fs_id: 3, filename: 'x'.repeat(1025) },
    ] } });
    expect(project('baidu')).toMatchObject({ selectionCount: 3, selectionErrors: [
      { index: 1, field: 'id' }, { index: 2, field: 'name' },
    ] });
  });

  it('projects Aliyun share tokens by ID, including when selection is disabled', () => {
    history.replaceState({}, '', '/s/current/folder/example');
    localStorage.setItem('shareToken', JSON.stringify({ share_id: 'old', share_token: 'stale' }));
    sessionStorage.setItem('shareToken', JSON.stringify({ current: {
      share_token: 'session-ticket', expire_time: '2030-01-01T00:00:00Z',
    } }));
    mount('node-list-table-view--test', { __reactProps$test: {
      dataSource: [{ file_id: 'x', name: 'Folder', type: 'folder' }, { file_id: 'y', name: 'Other' }],
      selectedRowKeys: ['x'],
    } });
    expect(project('aliyun', false)).toEqual({
      storage: {}, files: [],
      share: { shareId: 'current', shareToken: 'session-ticket', shareTokenExpiry: '2030-01-01T00:00:00Z' },
    });
    expect(selections(project('aliyun').files)).toMatchObject([{ id: 'x', name: 'Folder', folder: true }]);
    sessionStorage.clear();
    expect(project('aliyun', false).share).toEqual({ shareId: 'current' });
    localStorage.setItem('share_token_current', 'local-ticket');
    expect(project('aliyun', false).share).toEqual({ shareId: 'current', shareToken: 'local-ticket' });
  });

  it('projects Aliyun drive context from a selected resource drive', () => {
    history.replaceState({}, '', '/drive/file/resource');
    localStorage.setItem('token', '{"access_token":"token","resource_drive_id":"resource"}');
    mount('node-list-grid-view--test', { __reactProps$test: {
      dataSource: [{ file_id: 'x', file_name: 'report.pdf', file_size: 8 }],
      selectedKeys: new Set(['x']),
      drive_id: 'resource',
    } });
    expect(project('aliyun').share).toEqual({ driveId: 'resource' });
    expect(selections(project('aliyun').files)).toMatchObject([{ id: 'x', name: 'report.pdf' }]);
  });

  it('reads the Tcloud global share ID on its share route', () => {
    vi.stubGlobal('shareId', 'page-share');
    expect(project('tcloud', false).share).toEqual({});
    history.replaceState({}, '', '/web/share');
    expect(project('tcloud', false).share).toEqual({ shareId: 'page-share' });
  });

  it.each(['quark', 'uc'] as const)('finds %s selection props and keeps the camel-case share file token', provider => {
    mount('file-list', {
      __reactFiber$test: {
        pendingProps: { list: [], stoken: 'page-token' },
        return: { memoizedProps: {
          list: [{ fid: 'picked', file_name: 'share.txt', shareFidToken: 'file-token', private: 'unused' }],
          selectedRowKeys: ['picked'],
        } },
      },
    });
    const result = project(provider);
    expect(result.share).toEqual({ stoken: 'page-token' });
    expect(selections(result.files)).toMatchObject([{ id: 'picked', name: 'share.txt' }]);
    expect(selections(result.files)[0]?.meta).toEqual({ shareFidToken: 'file-token', stoken: 'page-token' });
  });

  it('accepts HTTPS downloads from UC’s ucweb.com domain and subdomains', () => {
    const route = detectRoute('https://drive.uc.cn/share/link', 'live')!;
    expect(isDownload(route, new URL('https://ucweb.com/file'), false)).toBe(true);
    expect(isDownload(route, new URL('https://cdn.ucweb.com/file'), false)).toBe(true);
    expect(isDownload(route, new URL('https://ucweb.com.example/file'), false)).toBe(false);
    expect(isDownload(route, new URL('http://cdn.ucweb.com/file'), false)).toBe(false);
  });

  it.each(['dataSource', 'loadedFileList', 'files', 'file'])('projects lowercase 123pan metadata from %s', key => {
    const row = { FileId: 7, FileName: '123.txt', Size: 2, s3keyFlag: 'flag', etag: 'digest', private: 'unused' };
    mount('ant-table-wrapper', {
      __reactProps$test: { [key]: key === 'file' ? row : [row], rowSelection: { selectedRowKeys: ['7'] } },
    });
    expect(selections(project('123pan').files)).toMatchObject([
      { id: '7', name: '123.txt', meta: { FileId: 7, s3keyFlag: 'flag', etag: 'digest' } },
    ]);
  });

  it('matches Xunlei string selections with numeric file IDs', () => {
    mount('SourceListItem__item--fixture', { __vue__: { selected: ['7'], info: { id: 7, name: 'x.txt' } } });
    expect(selections(project('xunlei').files)).toMatchObject([{ id: '7', name: 'x.txt' }]);
  });

  it('projects Guangya selections and reads the extract code after the search box', () => {
    document.body.innerHTML = '<input type="text" class="ant-input" placeholder="搜索文件" value="query">' +
      '<input type="text" class="ant-input" placeholder="提取码" value=" code ">';
    const list = document.createElement('div');
    list.className = 'swangpan-file-list__root';
    list.dataset.ui = 'file-list';
    Object.assign(list, { __reactProps$test: { model: { items: [
      { selected: true, record: { resId: 'selected', resName: 'g.txt' } },
    ] } } });
    document.body.append(list);
    const result = project('guangya');
    expect(result.share).toEqual({ code: 'code' });
    expect(selections(result.files)).toMatchObject([{ id: 'selected', name: 'g.txt' }]);
  });
});

describe('projected integrity metadata', () => {
  it('normalizes Baidu MD5 and ignores opaque ETags and invalid lengths', () => {
    mount('list-view', { __vue__: { selectedList: [
      { fs_id: 1, filename: 'one', md5: 'AB'.repeat(16) },
      { fs_id: 2, filename: 'two', md5: 'f'.repeat(31), Etag: '1'.repeat(32) },
    ] } });
    const [first, second] = selections(project('baidu').files);
    expect(first.expectedHash).toEqual({ algorithm: 'md5', value: 'ab'.repeat(16) });
    expect(second.expectedHash).toBeUndefined();
    expect(selections([{ ...first, expectedHash: { ...first.expectedHash, extra: true } }])[0].expectedHash).toBeUndefined();
  });

  it.each([['sha1', 40], ['sha256', 64]] as const)('projects Aliyun %s from raw models', (algorithm, size) => {
    const rawFile = { file_id: 'file', name: 'real.txt', content_hash_name: algorithm.toUpperCase(),
      content_hash: 'A'.repeat(size), sha256: 'a'.repeat(64) };
    mount('node-list--fixture', { __reactProps$test: { listModel: { rawList: [{ rawFile }], selectedIds: ['file'] } } });
    expect(selections(project('aliyun').files)).toMatchObject([{
      sha256: rawFile.sha256, expectedHash: { algorithm, value: 'a'.repeat(size) },
    }]);
    rawFile.content_hash_name = 'etag';
    expect(selections(project('aliyun').files)[0].expectedHash).toBeUndefined();
  });
});
