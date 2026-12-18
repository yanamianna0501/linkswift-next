import { getFixture } from '../../../../mock-drive/src/server.mjs';
import { clickToolbar, expect, outsideHost, test, toolbar } from './fixtures';

const malicious = '<img src=x onerror=window.__xss=1>';
const unicode = getFixture('unicode')!;

test('renders filenames literally in a closed toolbar and remounts across SPA routes', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`${drive.origin}/ui/mockdrive/home`);
  const host = page.locator('linkswift-toolbar');
  await expect(host).toHaveCount(1);
  expect(await host.evaluate((node) => node.shadowRoot)).toBeNull();
  expect(await toolbar(worker, page, 'button.primary')).toMatchObject({
    text: 'LinkSwift', background: 'rgb(230, 238, 248)', color: 'rgb(35, 71, 117)', border: 'rgb(195, 212, 234)',
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => toolbar(worker, page, 'button.primary')).toMatchObject({
    background: 'rgb(43, 61, 84)', color: 'rgb(213, 229, 248)', border: 'rgb(68, 95, 130)',
  });

  await page.locator('[data-file-id=unicode]').getByRole('checkbox').check();
  await page.locator('[data-file-id=malicious]').getByRole('checkbox').check();
  await expect(page.getByText(malicious, { exact: true })).toBeVisible();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(() => toolbar(worker, page, 'dialog[open] h2')).toMatchObject({ text: '批量下载（2 个文件）' });
  expect(await toolbar(worker, page, 'dialog select, dialog input:not([type=checkbox]), dialog .engine-guide, dialog .directory-control'))
    .toBeNull();
  expect(await toolbar(worker, page, '.batch-bar button:nth-of-type(2)')).toBeNull();
  expect(await toolbar(worker, page, '.mode button')).toMatchObject({ text: '打开设置' });
  expect(await toolbar(worker, page, '.batch-bar label')).toMatchObject({ text: '全选' });
  await expect.poll(() => toolbar(worker, page, 'li:nth-child(1) .file-label')).toMatchObject({ text: unicode.name });
  await expect.poll(() => toolbar(worker, page, 'li:nth-child(2) .file-label')).toMatchObject({
    text: malicious, images: 0,
  });
  expect(await page.evaluate(() => Reflect.get(window, '__xss'))).toBeUndefined();

  await clickToolbar(worker, page, 'dialog header button');
  await page.evaluate(() => Reflect.set(window, '__linkswiftSpa', true));
  const first = await host.elementHandle();
  await page.getByRole('link', { name: '分享页' }).click();
  await expect(page).toHaveURL(`${drive.origin}/ui/mockdrive/share`);
  await expect(host).toHaveCount(1);
  await expect.poll(() => first.evaluate((node) => node.isConnected)).toBe(false);
  await first.dispose();
  await expect.poll(() => toolbar(worker, page, 'dialog:not([open])')).not.toBeNull();
  const second = await host.elementHandle();
  await page.goBack();
  await expect(page).toHaveURL(`${drive.origin}/ui/mockdrive/home`);
  await expect(host).toHaveCount(1);
  await expect.poll(() => second.evaluate((node) => node.isConnected)).toBe(false);
  await second.dispose();
  expect(await page.evaluate(() => Reflect.get(window, '__linkswiftSpa'))).toBe(true);
});

test('resolves Quark using the HttpOnly cookie visible only to the extension', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const page = await context.newPage();
  await page.goto(`${drive.origin}/ui/quark/home?projection=1`);
  expect(await page.evaluate(() => document.cookie)).not.toContain('mock_session');
  expect(await worker.evaluate((url) => chrome.cookies.get({ url, name: 'mock_session' }), page.url()))
    .toMatchObject({ httpOnly: true, value: 'classroom' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: drive.origin });
  await page.getByRole('checkbox', { name: /课堂资料-示例\.bin/ }).check();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text)
    .toContain('已自动复制下载链接：课堂资料-示例.bin');
  expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
  expect(drive.records.replay).toEqual(expect.arrayContaining([expect.objectContaining({
    provider: 'quark', path: '/1/clouddrive/file/download',
    headers: expect.objectContaining({ cookie: 'mock_session=classroom' }),
  })]));
});

test('initializes the mobile drive HttpOnly session on SPA navigation and history traversal', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const page = await context.newPage();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: drive.origin });
  await page.goto(`${drive.origin}/ui/aliyun/home`);
  const picker = page.getByLabel('模拟网盘');
  await page.evaluate(() => Reflect.set(window, '__linkswiftSpa', true));
  await picker.selectOption('mcloud');
  await expect(page.getByRole('heading', { name: '中国移动云盘 · 我的文件' })).toBeVisible();
  const session = () => worker.evaluate((url) => chrome.cookies.get({ url, name: 'authorization' }), page.url());
  expect(await session()).toMatchObject({ httpOnly: true, value: 'fixture-mcloud' });
  expect(await page.evaluate(() => document.cookie)).not.toContain('authorization');
  await page.locator('[data-file-id=one]').getByRole('checkbox').check();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toContain('已自动复制下载链接');
  expect(drive.records.replay).toContainEqual(expect.objectContaining({
    provider: 'mcloud', headers: expect.objectContaining({ authorization: 'fixture-mcloud' }),
  }));
  await picker.selectOption('quark');
  await expect(page.getByRole('heading', { name: '夸克网盘 · 我的文件' })).toBeVisible();
  await context.clearCookies();
  expect(await session()).toBeNull();
  await page.goBack();
  await expect(page.getByRole('heading', { name: '中国移动云盘 · 我的文件' })).toBeVisible();
  expect(await session()).toMatchObject({ httpOnly: true, value: 'fixture-mcloud' });
  expect(await page.evaluate(() => Reflect.get(window, '__linkswiftSpa'))).toBe(true);
});

for (const scenario of ['denied', 'state mismatch', 'expired request', 'expired token'] as const) {
  test(`requires fresh Baidu consent after ${scenario}`, async ({ drive, extension }) => {
    const { context, worker } = extension;
    const page = await context.newPage();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: drive.origin });
    await page.goto(`${drive.origin}/ui/baidu/home`);
    const storeId = await worker.evaluate(async url => {
      const [tab] = await chrome.tabs.query({ url });
      return (await chrome.cookies.getAllCookieStores()).find(store => store.tabIds.includes(tab.id!))?.id;
    }, page.url());
    expect(storeId).toBeDefined();
    const tokenKey = `linkswift.oauth.token.baidu.${drive.origin}.${storeId}`;
    const token = () => worker.evaluate(async (key) => {
      const data = await chrome.storage.session.get<Record<string, { token: string; expires: number }>>(key);
      return data[key];
    }, tokenKey);
    await page.locator('[data-file-id=unicode]').getByRole('checkbox').check();

    async function begin() {
      await page.bringToFront();
      await clickToolbar(worker, page, 'button.primary');
      await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toContain('需要登录或重新授权');
      expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
      expect(await toolbar(worker, page, '.feedback .actions button')).toMatchObject({ text: '前往授权' });
      const [consent] = await Promise.all([
        context.waitForEvent('page'),
        clickToolbar(worker, page, '.feedback .actions button'),
      ]);
      await expect(consent.getByRole('heading', { name: 'Authorize LinkSwift' })).toBeVisible();
      expect(drive.records.replay).toHaveLength(0);
      return consent;
    }

    const first = await begin();
    const state = new URL(first.url()).searchParams.get('state');
    expect(state).toBeTruthy();
    const pending = await worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return `linkswift.oauth.pending.${tab.id}`;
    }, first.url());
    await expect.poll(() => worker.evaluate((key) => chrome.storage.session.get(key), pending))
      .toMatchObject({ [pending]: { state } });
    if (scenario === 'state mismatch' || scenario === 'expired request') {
      // Keep the provider's nonce and callback intact. Exercise validation in the worker.
      await worker.evaluate(async ({ key, scenario }) => {
        const record = (await chrome.storage.session.get(key))[key] as object;
        const patch = scenario === 'state mismatch' ? { state: crypto.randomUUID() } : { expires: Date.now() - 1 };
        await chrome.storage.session.set({ [key]: { ...record, ...patch } });
      }, { key: pending, scenario });
    }
    const deny = scenario === 'denied';
    await first.getByRole('button', { name: deny ? 'Deny' : 'Allow', exact: true }).click();
    await expect(first).toHaveURL(/\/oauth\/callback#/);
    await expect(first.getByRole('heading')).toBeVisible();
    if (deny) {
      await expect(first.getByRole('heading', { name: 'Authorization denied' })).toBeVisible();
      await expect(first.getByRole('heading', { name: 'Authorization completed' })).toHaveCount(0);
      expect(new URLSearchParams(new URL(first.url()).hash.slice(1)).get('error')).toBe('access_denied');
      expect(await context.cookies(drive.origin)).toEqual([]);
    }
    if (scenario === 'expired token') {
      await expect.poll(token).toMatchObject({ token: 'mock_access_token' });
      await worker.evaluate(async (key) => {
        const saved = (await chrome.storage.session.get(key))[key] as object;
        await chrome.storage.session.set({ [key]: { ...saved, expires: Date.now() - 1 } });
      }, tokenKey);
    } else {
      if (scenario !== 'expired request') {
        await expect.poll(() => worker.evaluate((key) => chrome.storage.session.get(key), pending)).toEqual({});
      }
      expect(await token()).toBeUndefined();
    }
    await first.close();

    const retry = await begin();
    expect(new URL(retry.url()).searchParams.get('state')).not.toBe(state);
    await retry.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(retry.getByRole('heading', { name: 'Authorization completed' })).toBeVisible();
    await expect.poll(token).toMatchObject({ token: 'mock_access_token', expires: expect.any(Number) });
    await expect.poll(async () => (await token())?.expires).toBeGreaterThan(Date.now());
    await retry.close();
    await page.bringToFront();
    await page.evaluate(() => navigator.clipboard.writeText('unchanged'));
    await clickToolbar(worker, page, 'button.primary');
    await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toContain('直链包含访问令牌');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('unchanged');
    await clickToolbar(worker, page, '.feedback .actions button:first-child');
    await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text)
      .toContain('已复制下载链接：课堂资料-示例.bin');
    expect(new URL(await page.evaluate(() => navigator.clipboard.readText())).searchParams.get('access_token')).toBe('mock_access_token');
    expect(drive.records.replay).toContainEqual(expect.objectContaining({ provider: 'baidu' }));
  });
}

test('limits classroom host permissions and outgoing worker requests to 127.0.0.1', async ({ drive, extension }) => {
  const outside = new URL(drive.origin);
  outside.hostname = outsideHost;
  const page = await extension.context.newPage();
  // The alternate hostname resolves to our fixture. Ordinary navigation proves
  // it is reachable without contacting a real external server.
  await page.goto(`${outside.origin}/ui/mockdrive/home`);
  await expect(page.getByText(unicode.name, { exact: true })).toBeVisible();
  await expect(page.locator('linkswift-toolbar')).toHaveCount(0);
  const policy = await extension.worker.evaluate(async ({ inside, outside }) => {
    const granted = await chrome.permissions.getAll();
    const local = await fetch(inside);
    const remote = await fetch(outside, { mode: 'no-cors' }).then(() => 'sent', () => 'blocked');
    return { origins: granted.origins, local: local.status, remote };
  }, {
    inside: `${drive.origin}/api/mockdrive/files?boundary=inside`,
    outside: `${outside.origin}/api/mockdrive/files?boundary=outside`,
  });
  expect(policy).toEqual({ origins: ['http://127.0.0.1/*'], local: 200, remote: 'blocked' });
  expect(drive.records.requests.filter(({ query }) => query.boundary).map(({ query }) => query.boundary)).toEqual(['inside']);
});
