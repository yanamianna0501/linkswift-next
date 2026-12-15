const labels = {
  baidu: '百度网盘', aliyun: '阿里云盘', mcloud: '中国移动云盘', tcloud: '天翼云盘', xunlei: '迅雷云盘',
  guangya: '光鸭云盘', quark: '夸克网盘', uc: 'UC 网盘', '123pan': '123 云盘', mockdrive: 'MockDrive',
};

const mountClasses = {
  baidu: ['wp-s-agile-tool-bar__header', 'x-button-box'],
  aliyun: ['actions--fixture', 'right--fixture'],
  mcloud: ['top_button', 'top-btns'],
  tcloud: ['FileHead_file-head-left_fixture', 'nav-opea'],
  xunlei: ['FileMenu__menus--fixture', 'Share__batchActionBox--fixture'],
  guangya: ['swangpan-toolbar', 'swangpan-toolbar'],
  quark: ['btn-main', 'share-btns'],
  uc: ['btn-main', 'file-info-share-buttom'],
  '123pan': ['home-operator-button-group', 'single-file-sharing-container-content-file-operate'],
  mockdrive: ['mockdrive-toolbar', 'mockdrive-toolbar'],
};

const deviceCredentials = {
  credentials_fixtureclient123: JSON.stringify({
    token_type: 'Bearer', access_token: 'fixture-provider', user_id: 'fixture-user',
  }),
  captcha_fixtureclient123: JSON.stringify({
    captcha_token: 'fixture_captcha', token: 'fixture_captcha',
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  }),
  deviceid: '0123456789abcdefghijklmnopqrstuv',
};

const seeds = {
  aliyun: { token: JSON.stringify({
    token_type: 'Bearer', access_token: 'fixture-aliyun', default_drive_id: 'classroom',
    backup_drive_id: 'classroom-backup', resource_drive_id: 'classroom-resource',
  }) },
  tcloud: { accessToken: 'fixture_tcloud' },
  xunlei: deviceCredentials,
  guangya: deviceCredentials,
  '123pan': { authorToken: 'fixture-123pan', LoginUuid: 'fixture-uuid' },
};

const themeStorageKey = 'linkswift.mockdrive.theme';
function requiredElement(selector) {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLElement)) throw new Error(`Missing fixture element ${selector}`);
  return element;
}
const root = requiredElement('main');
const nav = requiredElement('nav');
const darkMode = requiredElement('#fixture-theme');
let revision = 0;

function node(tag, text, classes) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (classes) element.className = classes;
  return element;
}

const svgNamespace = 'http://www.w3.org/2000/svg';
function lineIcon(size, viewSize, pathData) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', `0 0 ${viewSize} ${viewSize}`);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', pathData);
  svg.append(path);
  return svg;
}

function entryIcon(isFolder) {
  const wrapper = node('span', '', isFolder ? 'fixture-icon folder' : 'fixture-icon');
  wrapper.setAttribute('aria-hidden', 'true');
  wrapper.append(lineIcon(22, 24, isFolder
    ? 'M2 6.5A2.5 2.5 0 0 1 4.5 4H9l2.5 2.5h8A2.5 2.5 0 0 1 22 9v8.5a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 17.5ZM2 10h20'
    : 'M14 2.5H7A2.5 2.5 0 0 0 4.5 5v14A2.5 2.5 0 0 0 7 21.5h10a2.5 2.5 0 0 0 2.5-2.5V8ZM14 2.5V7a1 1 0 0 0 1 1h4.5M8.5 12h7m-7 4h5'));
  return wrapper;
}

function fileRecord(file) {
  const { meta, folder, ...canonical } = file;
  return {
    ...meta,
    ...canonical,
    fs_id: file.id,
    isdir: folder ? 1 : 0,
    server_filename: file.name,
    name: file.name,
    file_name: file.name,
    file: !folder,
    isFolder: Boolean(folder),
  };
}

function button(icon, classes, label) {
  const item = node('button', '', 'ant-btn ' + classes);
  item.type = 'button';
  const wrapper = node('span', '', 'ant-btn-icon');
  wrapper.setAttribute('aria-hidden', 'true');
  wrapper.append(node('span', '', icon));
  item.append(wrapper, node('span', label));
  return item;
}

function createToolbar(provider, share) {
  const toolbar = node('div', '', mountClasses[provider][Number(share)]);
  toolbar.dataset.linkswiftMount = '';
  const wrapper = node('div', '', 'drive-toolbar-row');
  switch (provider) {
    case 'baidu':
      if (share) {
        wrapper.className = 'module-share-top-bar drive-toolbar-row';
        toolbar.append(node('button', '分享', 'g-dropdown-button tools-more'));
      }
      break;
    case 'aliyun':
      wrapper.className = (share ? 'banner--fixture' : 'header--fixture') + ' drive-toolbar-row';
      break;
    case 'guangya': {
      const app = node('div');
      app.id = 'app';
      const inner = node('div');
      if (share) toolbar.append(button('swangpan-icon-download', 'ant-btn-lg', '下载'));
      else toolbar.append(
        button('swangpan-icon-upload', 'ant-btn-primary ant-btn-color-primary', '上传'),
        button('swangpan-icon-addfolder', 'ant-btn-default ant-btn-color-default', '新建文件夹'),
      );
      inner.append(toolbar);
      app.append(inner);
      wrapper.id = 'root';
      wrapper.append(app);
      return wrapper;
    }
    case 'quark':
    case 'uc':
      if (!share) wrapper.className = 'btn-operate drive-toolbar-row';
      break;
    case '123pan':
      if (!share) wrapper.className = 'home-operator drive-toolbar-row';
      break;
    default:
      break;
  }
  wrapper.append(toolbar);
  return wrapper;
}

let navSelect = null;
const navLinks = new Map();
let currentView = 'home';

function populateNav(provider, current, native, shareId) {
  currentView = current;
  if (!navSelect) {
    navSelect = node('select');
    navSelect.setAttribute('aria-label', '模拟网盘');
    for (const id of Object.keys(labels)) {
      const option = node('option', labels[id]);
      option.value = id;
      navSelect.append(option);
    }
    navSelect.addEventListener('change', () => {
      history.pushState(null, '', '/ui/' + navSelect.value + '/' + currentView + location.search);
      void mount();
    });
    const links = [['home', '首页'], ['share', '分享页']].map(([route, label]) => {
      const link = node('a', label);
      link.dataset.fixtureRoute = route;
      navLinks.set(route, link);
      return link;
    });
    const routes = node('div', '', 'drive-routes');
    routes.append(...links);
    const picker = node('div', '', 'provider-picker');
    // Keep the chevron in the DOM since the fixture CSP disallows data URLs.
    picker.append(navSelect, lineIcon(14, 14, 'm3 5 4 4 4-4'));
    nav.replaceChildren(routes, picker);
  }
  if (navSelect.value !== provider) navSelect.value = provider;
  for (const [route, link] of navLinks) {
    const path = native ? (route === 'home' ? '/drive' : '/s/' + shareId) : '/ui/' + provider + '/' + route;
    link.href = path + location.search;
    if (route === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function createList(files, provider, share, shareId, projectionOnly, onSelectionChange) {
  const container = node('section', '', [
    'file-list', 'fixture-files', 'main_file_list', 'c-file-list', 'ant-table-wrapper', 'swangpan-file-list__root',
  ].join(' '));
  if (provider === 'aliyun') container.classList.add('node-list-table-view--fixture');
  container.dataset.ui = 'file-list';
  container.dataset.fixtureSelection = '';
  const records = files.map(fileRecord);
  const rows = [];
  const checked = new Set();
  const shareData = share ? {
    isShare: true, shareId, pwd_id: shareId,
    uk: '300', primaryid: '301', surl: 'fixtureShare', bdstoken: 'fixture_bds_token', code: 'fixture_code',
  } : { isShare: false };

  function publishSelection() {
    const selection = files.filter((file) => checked.has(file.id));
    const selected = records.filter((file) => checked.has(file.id));
    container.__vue__ = {
      files,
      selection,
      share: shareData,
      selectList: selected.map((item) => ({ item })),
      selectedList: selected,
      linkID: 'fixtureShare',
    };
    const props = {
      selection,
      share: shareData,
      list: records,
      selectedRowKeys: [...checked],
      selectedKeys: [...checked],
      dataSource: records,
      rowSelection: { selectedRowKeys: [...checked] },
      stoken: 'fixture_stoken',
      model: { items: records.map((record) => ({ selected: checked.has(record.id), record })) },
    };
    container['__reactProps$fixture'] = props;
    container['__reactFiber$fixture'] = { pendingProps: props, memoizedProps: props };
    for (const [index, row] of rows.entries()) {
      row.__vue__ = { info: records[index], selected: [...checked] };
    }
    onSelectionChange(checked.size);
  }

  for (const file of files) {
    const row = node('label', '', 'fixture-file SourceListItem__item--fixture');
    if (!projectionOnly) {
      row.dataset.fileId = file.id;
      row.dataset.fileName = file.name;
      if (file.size !== null) row.dataset.fileSize = file.size;
      if (file.sha256) row.dataset.fileSha256 = file.sha256;
      if (file.folder) row.dataset.folder = 'true';
      row.dataset.fileMeta = JSON.stringify(file.meta);
    }
    const select = node('input');
    select.type = 'checkbox';
    select.addEventListener('change', () => {
      if (select.checked) checked.add(file.id);
      else checked.delete(file.id);
      row.dataset.selected = String(select.checked);
      publishSelection();
    });
    row.append(select, entryIcon(Boolean(file.folder)), node('span', file.name, 'fixture-name'));
    if (file.size !== null) {
      const size = Number(file.size);
      const sizeLabel = size >= 1024 * 1024 ? (size / (1024 * 1024)).toFixed(1) + ' MiB' :
        size >= 1024 ? (size / 1024).toFixed(1) + ' KiB' : size + ' B';
      row.append(node('small', sizeLabel));
    }
    rows.push(row);
    container.append(row);
  }

  /** @type {Window & { factStat?: object }} */
  const fixtureWindow = window;
  if (provider === 'uc' && share) {
    fixtureWindow.factStat = { ut: { baseParams: { pwd_id: shareData.pwd_id } }, wa: { customStatParams: {} } };
  } else {
    delete fixtureWindow.factStat;
  }
  publishSelection();
  return container;
}

function stateBox(text, tone = '', retry) {
  const box = node('div', '', 'drive-state');
  if (tone) box.dataset.tone = tone;
  const message = node('p', text);
  message.setAttribute('role', 'status');
  box.append(message);
  if (retry) {
    const action = node('button', '重试');
    action.type = 'button';
    action.addEventListener('click', retry);
    box.append(action);
  }
  return box;
}

async function mount() {
  const mountId = ++revision;
  const nativeShare = /^\/s\/([^/]+)/.exec(location.pathname)?.[1];
  const native = Boolean(nativeShare) || /^\/drive(?:\/|$)/.test(location.pathname);
  const [, provider, view] = native ? ['', 'aliyun', nativeShare ? 'share' : 'home']
    : /^\/ui\/([^/]+)\/(home|share)\/?$/.exec(location.pathname) ?? [];
  if (!provider || !Object.hasOwn(labels, provider)) return;
  const share = view === 'share';
  const shareId = nativeShare ?? 'fixtureShare';
  if (provider === 'aliyun' && share) {
    sessionStorage.setItem('shareToken:' + shareId, JSON.stringify({ share_id: shareId, share_token: 'fixture-aliyun-share' }));
  }
  const projectionOnly = new URLSearchParams(location.search).get('projection') === '1';
  for (const [key, value] of Object.entries(seeds[provider] ?? {})) {
    localStorage.setItem(key, value);
  }
  populateNav(provider, view, native, shareId);
  root.replaceChildren(stateBox('正在加载文件…'));
  const pause = Number(root.dataset.delay);
  await new Promise((resolve) => setTimeout(resolve, pause));
  try {
    // SPA transitions skip the document response that normally sets HttpOnly cookies.
    const response = await fetch('/api/' + provider + '/files?view=' + view + '&session=1');
    if (!response.ok) throw new Error('Fixture unavailable');
    const { files } = await response.json();
    if (mountId !== revision) return;
    const headerRow = node('div', '', 'drive-heading');
    const heading = node('h1', labels[provider] + (share ? ' · 分享文件' : ' · 我的文件'));
    const selectionBadge = node('span', '', 'selection-badge');
    selectionBadge.hidden = true;
    selectionBadge.setAttribute('role', 'status');
    headerRow.append(heading, selectionBadge, createToolbar(provider, share));

    const driveKind = /^\/drive\/(?:file\/)?(backup|resource)(?:\/|$)/.exec(location.pathname)?.[1];
    if (driveKind) for (const file of files) file.meta.driveId = 'classroom-' + driveKind;
    if (!files.length) {
      root.replaceChildren(headerRow, stateBox('当前目录暂无文件。'));
      return;
    }
    const list = createList(files, provider, share, shareId, projectionOnly, (count) => {
      selectionBadge.hidden = count === 0;
      selectionBadge.textContent = count ? `已选 ${count} 项` : '';
    });
    root.replaceChildren(headerRow, list);
  } catch {
    if (mountId === revision) root.replaceChildren(stateBox('无法加载模拟文件。', 'error', () => void mount()));
  }
}

function applyTheme(dark, persist = false) {
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  darkMode.setAttribute('aria-pressed', String(dark));
  if (persist) {
    try {
      localStorage.setItem(themeStorageKey, dark ? 'dark' : 'light');
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }
}

try {
  if (localStorage.getItem(themeStorageKey) === 'dark') applyTheme(true);
} catch {
  // Ignore storage errors in restricted contexts.
}

nav.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  const link = event.target.closest('a[data-fixture-route]');
  if (!(link instanceof HTMLAnchorElement) || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  history.pushState(null, '', link.href);
  void mount();
});
darkMode.addEventListener('click', () => {
  applyTheme(!document.documentElement.classList.contains('dark'), true);
});
window.addEventListener('popstate', () => void mount());
void mount();
