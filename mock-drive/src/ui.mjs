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

const root = document.querySelector('main');
const nav = document.querySelector('nav');
const darkMode = document.querySelector('#fixture-theme');
let revision = 0;

function node(tag, text, classes) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (classes) element.className = classes;
  return element;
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

function button(icon, classes) {
  const item = node('button', '', 'ant-btn ' + classes);
  item.type = 'button';
  const wrapper = node('span', '', 'ant-btn-icon');
  wrapper.append(node('span', '', icon));
  item.append(wrapper);
  return item;
}

function createToolbar(provider, share) {
  const toolbar = node('div', '', mountClasses[provider][Number(share)]);
  toolbar.dataset.linkswiftMount = '';
  const wrapper = node('div');
  switch (provider) {
    case 'baidu':
      if (share) {
        wrapper.className = 'module-share-top-bar';
        toolbar.append(node('button', '分享', 'g-dropdown-button tools-more'));
      }
      break;
    case 'aliyun':
      wrapper.className = share ? 'banner--fixture' : 'header--fixture';
      break;
    case 'guangya': {
      const app = node('div');
      app.id = 'app';
      const inner = node('div');
      if (share) toolbar.append(button('swangpan-icon-download', 'ant-btn-lg'));
      else toolbar.append(
        button('swangpan-icon-upload', 'ant-btn-primary ant-btn-color-primary'),
        button('swangpan-icon-addfolder', 'ant-btn-default ant-btn-color-default'),
      );
      inner.append(toolbar);
      app.append(inner);
      wrapper.id = 'root';
      wrapper.append(app);
      return wrapper;
    }
    case 'quark':
    case 'uc':
      if (!share) wrapper.className = 'btn-operate';
      break;
    case '123pan':
      if (!share) wrapper.className = 'home-operator';
      break;
    default:
      break;
  }
  wrapper.append(toolbar);
  return wrapper;
}

function populateNav(provider, current, native, shareId) {
  const all = Object.keys(labels).map((id) => {
    const option = node('option', labels[id]);
    option.value = id;
    return option;
  });
  const select = node('select');
  select.setAttribute('aria-label', '模拟网盘');
  select.append(...all);
  select.value = provider;
  select.addEventListener('change', () => {
    history.pushState(null, '', '/ui/' + select.value + '/' + current + location.search);
    void mount();
  });
  const links = [['home', '首页'], ['share', '分享页']].map(([route, label]) => {
    const link = node('a', label);
    const path = native ? (route === 'home' ? '/drive' : '/s/' + shareId) : '/ui/' + provider + '/' + route;
    link.href = path + location.search;
    link.dataset.fixtureRoute = route;
    if (route === current) link.setAttribute('aria-current', 'page');
    return link;
  });
  nav.replaceChildren(select, ...links);
}

function createList(files, provider, share, shareId, projectionOnly) {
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
      if (!projectionOnly) row.dataset.selected = String(select.checked);
      publishSelection();
    });
    row.append(select, node('span', file.name));
    if (file.size !== null) {
      const size = Number(file.size);
      const sizeLabel = size >= 1024 * 1024 ? (size / (1024 * 1024)).toFixed(1) + ' MiB' :
        size >= 1024 ? (size / 1024).toFixed(1) + ' KiB' : size + ' B';
      row.append(node('small', sizeLabel));
    }
    rows.push(row);
    container.append(row);
  }

  if (provider === 'uc' && share) {
    window.factStat = { ut: { baseParams: { pwd_id: shareData.pwd_id } }, wa: { customStatParams: {} } };
  } else {
    delete window.factStat;
  }
  publishSelection();
  return container;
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
  root.replaceChildren(node('p', '正在加载文件…'));
  const pause = Number(root.dataset.delay);
  await new Promise((resolve) => setTimeout(resolve, pause));
  try {
    const response = await fetch('/api/' + provider + '/files?view=' + view);
    if (!response.ok) throw new Error('Fixture unavailable');
    const { files } = await response.json();
    if (mountId !== revision) return;
    const heading = node('h1', labels[provider] + (share ? ' · 分享文件' : ' · 我的文件'));
    const driveKind = /^\/drive\/(?:file\/)?(backup|resource)(?:\/|$)/.exec(location.pathname)?.[1];
    if (driveKind) for (const file of files) file.meta.driveId = 'classroom-' + driveKind;
    const list = createList(files, provider, share, shareId, projectionOnly);
    root.replaceChildren(heading, createToolbar(provider, share), list);
  } catch {
    if (mountId === revision) root.replaceChildren(node('p', '无法加载模拟文件。'));
  }
}

nav.addEventListener('click', (event) => {
  const link = event.target.closest('a[data-fixture-route]');
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  history.pushState(null, '', link.href);
  void mount();
});
darkMode.addEventListener('click', () => {
  const dark = document.documentElement.classList.toggle('dark');
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  darkMode.setAttribute('aria-pressed', String(dark));
});
window.addEventListener('popstate', () => void mount());
void mount();
