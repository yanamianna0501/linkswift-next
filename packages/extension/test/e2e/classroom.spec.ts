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
    .toMatch(/^(已自动复制下载链接|已加入下载队列)：课堂资料-示例\.bin/);
  expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
  expect(drive.records.replay).toEqual(expect.arrayContaining([expect.objectContaining({
    provider: 'quark', path: '/1/clouddrive/file/download',
    headers: expect.objectContaining({ cookie: 'mock_session=classroom' }),
  })]));
});

test('requires explicit Baidu consent before resolving links', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const page = await context.newPage();
  await page.goto(`${drive.origin}/ui/baidu/home`);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: drive.origin });
  await page.locator('[data-file-id=unicode]').getByRole('checkbox').check();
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
  await consent.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(consent.getByRole('heading', { name: 'Authorization completed' })).toBeVisible();
  await expect.poll(() => worker.evaluate(async (key) => Boolean((await chrome.storage.session.get(key))[key]),
    `linkswift.oauth.token.baidu.${drive.origin}`)).toBe(true);
  await consent.close();

  await page.bringToFront();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text)
    .toMatch(/^(已自动复制下载链接|已加入下载队列)：课堂资料-示例\.bin/);
  expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
  expect(drive.records.replay).toEqual(expect.arrayContaining([expect.objectContaining({ provider: 'baidu' })]));
});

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
