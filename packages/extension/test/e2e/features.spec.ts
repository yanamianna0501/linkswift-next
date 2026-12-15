import type { Snapshot } from '@linkswift/protocol';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { getFixture } from '../../../../mock-drive/src/server.mjs';
import { clickToolbar, expect, test, toolbar } from './fixtures';

const one = getFixture('one')!;

async function downloadText(page: Page, filename: string, click: () => Promise<void>) {
  const [download] = await Promise.all([page.waitForEvent('download'), click()]);
  expect(download.suggestedFilename()).toBe(filename);
  return readFile(await download.path(), 'utf8');
}

test('shows the engine handshake, filters and clears history, then skips the existing file', async ({
  drive, extension, nativeHost,
}) => {
  const ui = await extension.openUI('sidepanel.html?tab=settings');
  await expect(ui.getByText('下载引擎已连接', { exact: true })).toBeVisible();
  await expect(ui.locator('.engine-info')).toBeVisible();
  await expect(ui.locator('.engine-info')).toHaveText(/^v?\d+\.\d+\.\d+ · (darwin|linux)\/\w+ · 功能 · .+/);
  await ui.getByLabel('同名文件处理').selectOption('skip');
  await ui.getByRole('button', { name: '保存设置' }).click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();
  await ui.getByRole('tab', { name: '下载队列' }).click();

  const page = await extension.context.newPage();
  const job = ui.getByRole('article').filter({ has: ui.getByRole('heading', { name: one.name }) });
  async function download() {
    await page.bringToFront();
    await page.goto(drive.origin + '/ui/mockdrive/home');
    await page.locator('[data-file-id=one]').getByRole('checkbox').check();
    await clickToolbar(extension.worker, page, 'button.primary');
    await expect(job.locator('p')).toHaveText(/^已完成 ·/);
    await ui.bringToFront();
  }
  await download();
  await expect(job.getByText('range', { exact: true })).toBeVisible();
  await expect(job.getByText('SHA-256 ' + one.sha256)).toBeVisible();
  await expect(job.getByRole('button', { name: '复制哈希' })).toHaveAttribute('title', 'SHA-256');
  await expect(job.getByRole('button', { name: '定位文件' })).toBeEnabled();

  const search = ui.getByRole('searchbox', { name: '搜索文件名或路径' });
  await search.fill('missing');
  await expect(ui.getByRole('heading', { name: '没有匹配的任务' })).toBeVisible();
  await search.fill(one.name);
  await expect(job).toBeVisible();
  const phase = ui.getByRole('combobox', { name: '全部状态' });
  await phase.selectOption('active');
  await expect(job).toHaveCount(0);
  await phase.selectOption('completed');
  await expect(job).toBeVisible();
  await ui.getByRole('button', { name: '清除历史' }).click();
  await expect(ui.getByRole('heading', { name: '当前队列为空' })).toBeVisible();
  const snapshots = () => ui.evaluate(async () => {
    const data = await chrome.storage.session.get<Record<string, { snapshot: Snapshot }>>(null);
    return Object.entries(data).filter(([key]) => key.startsWith('linkswift.job.')).map(([, job]) => job.snapshot);
  });
  await expect.poll(snapshots).toEqual([]);

  const requests = () => drive.records.requests.filter(({ path }) => path === '/files/one').length;
  const before = requests();
  expect(before).toBeGreaterThan(0);
  await download();
  await expect(job.getByText('已跳过已有文件')).toBeVisible();
  await expect.poll(snapshots).toMatchObject([{ phase: 'completed', skippedExisting: true, sha256: one.sha256 }]);
  expect(requests()).toBe(before);
  expect(await readFile(join(nativeHost.downloadDir, one.name))).toHaveLength(1);
});

test('toggles the speed limit, switches languages live and exports diagnostics and settings', async ({ extension }) => {
  const ui = await extension.openUI('popup.html');
  const unlimited = ui.getByRole('button', { name: '不限速', pressed: false });
  await unlimited.click();
  await ui.getByRole('button', { name: '5 MB/s', pressed: true }).click();
  await expect(unlimited).toBeVisible();

  await ui.getByRole('tab', { name: '设置' }).click();
  await ui.getByRole('combobox', { name: '语言', exact: true }).selectOption('en');
  await ui.getByRole('button', { name: '保存设置' }).click();
  await expect(ui.getByRole('tab', { name: 'Settings' })).toBeVisible();
  await expect(ui.getByText('Settings saved.', { exact: true })).toBeVisible();
  await ui.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-CN');
  await ui.getByRole('button', { name: 'Save settings' }).click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();

  const exportJson = async (name: string, filename: string) => JSON.parse(
    await downloadText(ui, filename, () => ui.getByRole('button', { name }).click()),
  ) as unknown;
  const settings = { locale: 'zh-CN', engine: { maxBytesPerSec: 0 } };
  expect(await exportJson('导出脱敏诊断包', 'linkswift-diagnostics.json')).toMatchObject({ profile: 'classroom', settings, queue: {} });
  expect(await exportJson('导出配置', 'linkswift-settings.json')).toMatchObject(settings);
});

test('searches and inverts batch rows, filters by extension and exports the selected Bash script', async ({ drive, extension }) => {
  const { worker } = extension;
  const page = await extension.context.newPage();
  await page.goto(drive.origin + '/ui/mockdrive/home');
  for (const id of ['unicode', 'malicious']) {
    await page.locator(`[data-file-id="${id}"]`).getByRole('checkbox').check();
  }
  const click = (selector: string) => clickToolbar(worker, page, selector);
  const text = async (selector: string) => (await toolbar(worker, page, 'dialog[open] ' + selector))?.text;
  await click('button.primary');
  await expect.poll(() => text('.batch-count')).toBe('已选 2 / 2');
  await click('[role=searchbox][aria-label="搜索文件名或路径"]');
  await page.keyboard.insertText('img');
  expect(await text('.batch-count')).toBe('已选 1 / 1');
  expect(await text('[data-action=invert]')).toBe('反选');
  await click('[data-action=invert]');
  expect(await text('.batch-count')).toBe('已选 0 / 1');
  await click('[role=searchbox]');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  expect(await text('.batch-count')).toBe('已选 1 / 2');
  const bin = '.extensions button:nth-child(2)';
  expect(await text(bin)).toBe('.bin');
  await click(bin);
  expect(await text('.batch-count')).toBe('已选 1 / 1');
  expect(await text('li:not([hidden]) .file-info > small')).toContain('256 KiB');

  expect(await text('.scripts summary')).toBe('导出批量脚本');
  await click('.scripts summary');
  await click('.script-formats input');
  await click('[data-format=bash]');
  // MockDrive sets a session cookie, so exporting the script requires confirmation.
  const confirm = '.feedback .actions button:first-child';
  await expect.poll(() => text(confirm)).toBe('确认下载脚本');
  const script = await downloadText(page, 'linkswift.sh', () => click(confirm));
  expect(script).toContain('curl');
  expect(script).toContain(drive.origin + '/files/unicode');
  expect(script).not.toContain('/files/malicious');
});
