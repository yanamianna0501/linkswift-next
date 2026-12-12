import { existsSync } from 'node:fs';
import { expect, test } from './fixtures';

test.use({ build: 'live' });
test.skip(!existsSync(new URL('../../dist-live/manifest.json', import.meta.url)), 'Run npm run build:live for live profile coverage.');

test('mounts on a supported live drive route and ignores lookalike domains', async ({ extension }) => {
  const page = await extension.context.newPage();
  // Serve every navigation locally, including the real provider hostname.
  await page.route('**/*', (route) => route.fulfill({
    contentType: 'text/html', body: '<main class="wp-s-agile-tool-bar__header">Drive</main>',
  }));
  await page.goto('https://pan.baidu.com/disk/home');
  await expect(page.locator('linkswift-toolbar')).toHaveCount(1);
  await page.goto('https://pan.baidu.com.example.test/disk/home');
  await expect(page.locator('main')).toBeVisible();
  await expect(page.locator('linkswift-toolbar')).toHaveCount(0);
  expect(await extension.worker.evaluate(() => chrome.permissions.contains({
    origins: ['https://pan.baidu.com.example.test/*'],
  }))).toBe(false);
});

test('requests optional loopback access before saving live RPC settings and respects denial', async ({ extension }) => {
  const ui = await extension.openUI('popup.html#settings');
  const loopback = 'http://127.0.0.1/*';
  const manifest = await extension.worker.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.optional_host_permissions).toEqual([loopback]);
  expect(manifest.host_permissions).not.toContain(loopback);
  await ui.getByLabel('自动模式的外部下载器').selectOption('aria2');
  // Simulate the two browser prompt decisions. Leave the worker and settings store intact.
  const prompts = await ui.evaluateHandle(() => {
    const requests: unknown[] = [];
    Object.defineProperty(chrome.permissions, 'request', {
      value: async (permissions: chrome.permissions.Permissions) => {
        requests.push({ permissions, active: navigator.userActivation.isActive });
        return requests.length === 2;
      },
    });
    return requests;
  });
  const save = ui.getByRole('button', { name: '保存设置' });
  await save.click();
  await expect(ui.getByText('该连接需要授予本地回环地址（127.0.0.1）访问权限。')).toBeVisible();
  const target = () => ui.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'settings' })).settings.externalDownloader);
  expect(await target()).toBe('none');
  await save.click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();
  expect(await target()).toBe('aria2');
  const request = { permissions: { origins: [loopback] }, active: true };
  expect(await prompts.jsonValue()).toEqual([request, request]);
  await prompts.dispose();
});
