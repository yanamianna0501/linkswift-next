import { isProvider } from '@linkswift/protocol';
import type { Provider } from '@linkswift/protocol';

export type Profile = 'classroom' | 'live';
export type Route = {
  provider: Provider;
  mode: 'home' | 'share';
  page: URL;
  mount: string;
  placement: 'prepend' | 'append';
};
declare const __LINKSWIFT_PROFILE__: Profile;

export const profile: Profile = typeof __LINKSWIFT_PROFILE__ === 'undefined' ? 'classroom' : __LINKSWIFT_PROFILE__;

const pan123 = ['123pan.com', '123pan.cn', '123684.com', '123865.com', '123952.com', '123912.com'];
export const livePages = {
  baidu: ['pan.baidu.com', 'yun.baidu.com'],
  aliyun: ['alipan.com', 'www.alipan.com', 'aliyundrive.com', 'www.aliyundrive.com'],
  mcloud: ['yun.139.com', 'caiyun.139.com'],
  tcloud: ['cloud.189.cn'],
  xunlei: ['pan.xunlei.com'],
  guangya: ['www.guangyapan.com'],
  quark: ['pan.quark.cn'],
  uc: ['drive.uc.cn'],
  '123pan': pan123.flatMap((host) => [host, `www.${host}`]),
} as const;
export const liveApis = {
  baidu: ['pan.baidu.com'],
  aliyun: ['api.aliyundrive.com', 'api.alipan.com'],
  mcloud: ['personal-kd-njs.yun.139.com'],
  tcloud: ['api.cloud.189.cn'],
  xunlei: ['api-pan.xunlei.com', 'xluser-ssl.xunlei.com'],
  guangya: ['api.guangyapan.com'],
  quark: ['drive-pc.quark.cn', 'drive-social-api.quark.cn'],
  uc: ['pc-api.uc.cn'],
  '123pan': ['api.123pan.cn'],
} as const;

type LiveProvider = keyof typeof livePages;
const routes: Record<LiveProvider, {
  home: RegExp;
  share: RegExp;
  mount: [string, string];
  sharePrepend?: boolean;
}> = {
  baidu: {
    home: /^\/(?:disk\/(?:home|main|base|timeline)|youth\/pan\/main|pfile)(?:\/|$)/,
    share: /^\/(?:s|share|embed|aipan)\//,
    mount: [
      '.frame-main>div>div>div>div:has(.g-dropdown-button.g-new-create), .wp-s-agile-tool-bar__header',
      '.module-share-top-bar .x-button-box .g-dropdown-button.tools-more, .module-share-bottom-bar.share-bottom-btns > .bar > .x-button-box',
    ],
  },
  aliyun: {
    home: /^\/drive(?:\/|$)/, share: /^\/s\/[^/]+(?:\/|$)/,
    mount: ['[class^="header--"]>[class^="actions--"]', '[class^="banner--"]>[class^="right--"]'],
  },
  mcloud: {
    home: /^\/w/, share: /^\/(?:link|shareweb)/,
    mount: ['.top_button', '.top-btns'], sharePrepend: true,
  },
  tcloud: {
    home: /^\/web\/main/, share: /^\/web\/share/,
    mount: ['[class*="FileHead_file-head-left"]', '.nav-opea'], sharePrepend: true,
  },
  xunlei: {
    home: /^\/$/, share: /^\/(?:s|share)\//,
    mount: ['[class*="FileMenu__menus--"], [class*="FileMenu__menu--"]', '[class^="Share__batchActionBox--"]'],
  },
  guangya: {
    home: /^\/$/, share: /^\/(?:s|share)\//,
    mount: [
      '#root #app div > div:has(> .ant-btn.ant-btn-primary.ant-btn-color-primary .ant-btn-icon > .swangpan-icon-upload):has(> .ant-btn.ant-btn-default.ant-btn-color-default .ant-btn-icon > .swangpan-icon-addfolder)',
      '#root #app div > div:has(> .ant-btn.ant-btn-lg .ant-btn-icon > .swangpan-icon-download)',
    ],
  },
  quark: { home: /^\/list(?:\/|$)/, share: /^\/(?:s|share)\//, mount: ['.btn-operate .btn-main', '.share-btns'] },
  uc: { home: /^\/list(?:\/|$)/, share: /^\/(?:s|share)\//, mount: ['.btn-operate .btn-main', '.file-info-share-buttom'] },
  '123pan': {
    home: /^\/$/, share: /^\/(?:s|123pan)\//,
    mount: [
      '.home-operator .home-operator-button-group',
      '.content .content-header-container-wrap .rightInfo, .single-file-sharing-container-content-file-operate',
    ],
  },
};

export function safeUrl(value: string): URL | null {
  if (/[\r\n\0]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function loopback(value: string): URL | null {
  const url = safeUrl(value);
  return url?.protocol === 'http:' && url.hostname === '127.0.0.1' ? url : null;
}

export function rpcAddress(value: string, remote: boolean) {
  if (!/^https?:\/\/(?:[\w.-]+|\[[a-f\d:.]+\])(?::\d{1,5})?(?:\/[^\s\\?#]*)?$/i.test(value) ||
      /%(?![\da-f]{2})|\p{Cc}/iu.test(value)) return null;
  if (!remote && !/^http:\/\/127\.0\.0\.1(?=[:/]|$)/i.test(value)) return null;
  const url = safeUrl(value);
  return url && url.port !== '0' ? url : null;
}

export function detectRoute(value: string, mode: Profile = profile): Route | null {
  const page = safeUrl(value);
  if (!page) return null;
  if (mode === 'classroom') {
    const [, provider, view] = /^\/ui\/([^/]+)\/(home|share)\/?$/.exec(page.pathname) ?? [];
    if (!loopback(value)) return null;
    const aliMode = /^\/s\/[^/]+(?:\/|$)/.test(page.pathname) ? 'share' : /^\/drive(?:\/|$)/.test(page.pathname) ? 'home' : null;
    if (aliMode) return { page, provider: 'aliyun', mode: aliMode, mount: '[data-linkswift-mount]', placement: 'prepend' };
    if (!isProvider(provider) || (view !== 'home' && view !== 'share')) return null;
    return { page, provider, mode: view, mount: '[data-linkswift-mount]', placement: 'prepend' };
  }
  if (page.protocol !== 'https:' || page.port) return null;
  const provider = (Object.keys(livePages) as LiveProvider[]).find(
    (candidate) => (livePages[candidate] as readonly string[]).includes(page.hostname),
  );
  if (!provider) return null;
  const config = routes[provider];
  const view = config.share.test(page.pathname) ? 'share' : config.home.test(page.pathname) ? 'home' : null;
  if (!view) return null;
  return {
    page, provider, mode: view, mount: config.mount[view === 'home' ? 0 : 1],
    placement: view === 'home' || config.sharePrepend ? 'prepend' : 'append',
  };
}

export function providerApi(provider: Provider, url: URL): boolean {
  return provider !== 'mockdrive' && url.protocol === 'https:' && !url.port &&
    (liveApis[provider] as readonly string[]).includes(url.hostname);
}
