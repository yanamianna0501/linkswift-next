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
          },
        },
      },
    });
    expect(selections(project('aliyun').files)).toMatchObject([
      { id: 'chosen', name: 'ali.txt', meta: { driveId: 'disk' } },
    ]);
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
