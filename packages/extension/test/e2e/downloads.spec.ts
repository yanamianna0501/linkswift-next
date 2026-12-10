import type { Snapshot } from '@linkswift/protocol';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page, Worker } from 'playwright';
import { getFixture } from '../../../../mock-drive/src/server.mjs';
import { clickToolbar, expect, hostName, test, toolbar } from './fixtures';

const large = getFixture('large')!;
const one = getFixture('one')!;
const unicode = getFixture('unicode')!;

async function download(page: Page, worker: Worker, file: typeof large) {
  await page.locator(`[data-file-id="${file.id}"]`).getByRole('checkbox').check();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text)
    .toBe(`已加入下载队列：${file.name}`);
  expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
}

function queueJob(ui: Page, name: string) {
  return ui.locator('article').filter({ has: ui.getByRole('heading', { name, exact: true }) });
}

async function expectFile(directory: string, file: typeof large) {
  const data = await readFile(join(directory, file.name));
  expect(data.byteLength).toBe(Number(file.size));
  expect(createHash('sha256').update(data).digest('hex')).toBe(file.sha256);
}

async function expectLiveProgress(progress: Locator) {
  await expect.poll(async () => {
    const value = await progress.evaluate((element: HTMLProgressElement) => element.position);
    return value > 0 && value < 1;
  }, { timeout: 12_000 }).toBe(true);
  const ticks = await progress.evaluate((element: HTMLProgressElement) => new Promise<number[]>((resolve) => {
    const times: number[] = [];
    const observer = new MutationObserver(() => {
      if (element.position <= 0 || element.position >= 1) return;
      times.push(performance.now());
      if (times.length === 4) finish();
    });
    const timeout = window.setTimeout(finish, 3000);
    function finish() {
      window.clearTimeout(timeout);
      observer.disconnect();
      resolve(times);
    }
    observer.observe(element, { attributes: true, attributeFilter: ['value'] });
  }));
  expect(ticks).toHaveLength(4);
  // Three 250 ms intervals, with room for scheduling and IPC jitter.
  const elapsed = ticks[3] - ticks[0];
  expect(elapsed).toBeGreaterThan(450);
  expect(elapsed).toBeLessThan(2000);
}

function storedSnapshot(ui: Page) {
  return ui.evaluate(async (): Promise<Snapshot | undefined> => {
    const key = 'linkswift.jobs';
    const data = await chrome.storage.session.get<{ [key]: { snapshot: Snapshot }[] }>(key);
    return data?.[key]?.[0]?.snapshot;
  });
}

test('loads the MV3 worker and connects to the registered native host', async ({ extension, nativeHost }) => {
  const { id, worker } = extension;
  const result = await worker.evaluate(async (name) => {
    const manifest = chrome.runtime.getManifest();
    const id = crypto.randomUUID();
    const response = await chrome.runtime.sendNativeMessage(name, {
      v: 1, id, op: 'get', jobId: crypto.randomUUID(),
    });
    return { runtimeId: chrome.runtime.id, version: manifest.manifest_version, background: manifest.background, id, response };
  }, hostName);
  expect(result).toMatchObject({
    runtimeId: id, version: 3, background: { service_worker: 'worker.js' },
    response: { v: 1, id: result.id, ok: false, error: 'NOT_FOUND' },
  });
  expect(JSON.parse(await readFile(nativeHost.manifest, 'utf8'))).toMatchObject({
    name: hostName, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`],
  });
});

test('publishes a SHA-256-verified download while the side panel updates at 4 Hz', async ({ drive, extension, nativeHost }) => {
  const page = await extension.context.newPage();
  await page.goto(`${drive.origin}/ui/mockdrive/home?case=slow&auth=cookie`);
  await download(page, extension.worker, large);
  const ui = await extension.openUI('sidepanel.html');
  const job = queueJob(ui, large.name);
  const progress = job.getByRole('progressbar', { name: `${large.name} 的下载进度`, exact: true });
  await expect(job.locator('p')).toHaveText(/^下载中 ·/);
  await expectLiveProgress(progress);
  await expect(job.locator('p')).toHaveText(/^已完成 ·/, { timeout: 15_000 });
  await expect(progress).toHaveAttribute('value', '1');
  await expectFile(nativeHost.downloadDir, large);
  expect(drive.records.requests).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: 'POST', path: '/api/mockdrive/resolve' }),
    expect.objectContaining({
      method: 'GET', path: '/files/large',
      headers: expect.objectContaining({ cookie: 'mock_session=classroom', range: expect.stringMatching(/^bytes=/) }),
    }),
  ]));
});

test('resubscribes after worker termination and resumes a paused download', async ({ drive, extension, nativeHost }) => {
  const page = await extension.context.newPage();
  await page.goto(`${drive.origin}/ui/mockdrive/home?case=slow`);
  await download(page, extension.worker, large);
  const ui = await extension.openUI('popup.html');
  const job = queueJob(ui, large.name);
  await expect(job.locator('p')).toHaveText(/^下载中 ·/);
  await expectLiveProgress(job.getByRole('progressbar'));
  await job.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(job.locator('p')).toHaveText(/^已暂停 ·/);
  await expect.poll(async () => (await storedSnapshot(ui))?.phase).toBe('paused');
  const paused = (await storedSnapshot(ui))!;
  expect(BigInt(paused.committedBytes)).toBeGreaterThan(0n);

  const cdp = await extension.context.newCDPSession(ui);
  let versionId: string | undefined;
  let stopped = false;
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
    for (const version of versions) {
      if (version.scriptURL !== extension.worker.url()) continue;
      if (version.runningStatus === 'running') versionId = version.versionId;
      if (version.versionId === versionId && version.runningStatus === 'stopped') stopped = true;
    }
  });
  try {
    await cdp.send('ServiceWorker.enable');
    await expect.poll(() => versionId).toBeDefined();
    await cdp.send('ServiceWorker.stopWorker', { versionId: versionId! });
    await expect.poll(() => stopped).toBe(true);
  } finally {
    await cdp.detach();
  }

  // The open popup drives the restarted worker's subscription. The host
  // reserves a higher sequence when it restores the paused checkpoint.
  await expect.poll(async () => {
    const snapshot = await storedSnapshot(ui);
    return snapshot?.jobId === paused.jobId && snapshot.phase === 'paused' && BigInt(snapshot.seq) > BigInt(paused.seq);
  }, { timeout: 12_000 }).toBe(true);
  await expect(job.locator('p')).toHaveText(/^已暂停 ·/);
  // Chunk details come from the host and demonstrate that the new worker reconnected.
  await job.getByRole('button', { name: '分片详情', exact: true }).click();
  const chunks = ui.getByRole('dialog');
  await expect(chunks.getByRole('heading', { name: '分片详情' })).toBeVisible();
  await expect(chunks.getByText(/^#0 · .* · 已重试 \d+ 次$/)).toBeVisible();
  await chunks.getByRole('button', { name: '关闭' }).click();
  await job.getByRole('button', { name: '继续', exact: true }).click();
  await expect(job.locator('p')).toHaveText(/^已完成 ·/, { timeout: 20_000 });
  await expectFile(nativeHost.downloadDir, large);
});

test('cancels an active download and removes its staging file', async ({ drive, extension, nativeHost }) => {
  const page = await extension.context.newPage();
  await page.goto(`${drive.origin}/ui/mockdrive/home?case=slow`);
  await download(page, extension.worker, large);
  const ui = await extension.openUI('popup.html');
  const job = queueJob(ui, large.name);
  await expect(job.locator('p')).toHaveText(/^下载中 ·/);
  const parts = async () => (await readdir(nativeHost.downloadDir, { recursive: true })).filter((entry) => entry.endsWith('.part'));
  await expect.poll(parts).toHaveLength(1);
  await job.getByRole('button', { name: '取消', exact: true }).click();
  await expect(job.locator('p')).toHaveText(/^已取消 ·/);
  await expect.poll(parts).toHaveLength(0);
  expect(await readdir(nativeHost.downloadDir)).toEqual(['.linkswift-parts']);
});

test('carries the Aliyun Referer through to the real host', async ({ drive, extension, nativeHost }) => {
  const page = await extension.context.newPage();
  await page.goto(`${drive.origin}/ui/aliyun/home`);
  await download(page, extension.worker, unicode);
  const ui = await extension.openUI('sidepanel.html');
  await expect(queueJob(ui, unicode.name).locator('p')).toHaveText(/^已完成 ·/);
  const fileRequest = drive.records.requests.find(({ method, path, query }) =>
    method === 'GET' && path === '/files/unicode' && query.requires === 'aliyun');
  expect(fileRequest?.headers).toMatchObject({ referer: `${drive.origin}/` });
  const url = new URL(fileRequest!.path, drive.origin);
  url.search = new URLSearchParams(fileRequest!.query).toString();
  const denied = await fetch(url, { method: 'HEAD' });
  expect(denied.status).toBe(403);
  await expectFile(nativeHost.downloadDir, unicode);
});

test('expands Aliyun blocked share folders, saves to /LinkSwift转存, batch-downloads into custom saveDir, and cleans up', async ({ drive, extension, nativeHost }) => {
  void nativeHost;
  const customDir = await mkdtemp(join(tmpdir(), 'linkswift-e2e-custom-'));
  try {
    const settings = await extension.openUI('sidepanel.html?tab=settings');
    await settings.getByLabel('默认下载目录', { exact: true }).fill(customDir);
    await settings.getByRole('button', { name: '保存设置' }).click();
    await expect(settings.getByText('设置已保存。')).toBeVisible();
    await settings.close();

    const page = await extension.context.newPage();
    await page.goto(`${drive.origin}/s/fixtureShare?case=share-blocked`);
    await page.locator('[data-file-id="folder"]').getByRole('checkbox').check();
    await clickToolbar(extension.worker, page, 'button.primary');

    await expect.poll(async () => (await toolbar(extension.worker, page, '[data-action="save-all"]'))?.text)
      .toBe('全部转存并取链');
    await clickToolbar(extension.worker, page, '[data-action="save-all"]');
    await expect.poll(async () => (await toolbar(extension.worker, page, '.status'))?.text)
      .toBe('已转存并获取直链。');

    await clickToolbar(extension.worker, page, '[data-action="download-all"]');
    await expect.poll(async () => (await toolbar(extension.worker, page, '.status'))?.text)
      .toBe('已加入下载队列：2 个文件');

    const ui = await extension.openUI('sidepanel.html');
    await expect(queueJob(ui, one.name).locator('p')).toHaveText(/^已完成 ·/, { timeout: 15_000 });
    await expect(queueJob(ui, unicode.name).locator('p')).toHaveText(/^已完成 ·/, { timeout: 15_000 });
    await expectFile(join(customDir, '课堂文件夹'), one);
    await expectFile(join(customDir, '课堂文件夹', '子目录'), unicode);

    await clickToolbar(extension.worker, page, '[data-action="clean-all"]');
    await expect.poll(async () => (await toolbar(extension.worker, page, '.status'))?.text)
      .toBe('转存副本已移至回收站。');
    expect(drive.records.replay.filter(({ provider, path }) => provider === 'aliyun' && path === '/v2/recyclebin/trash'))
      .toHaveLength(2);
  } finally {
    await rm(customDir, { recursive: true, force: true });
  }
});

test('persists RPC secrets, tests Aria2 connection, and batch-pushes folders with Referer and custom dir', async ({ drive, extension }) => {
  const ui = await extension.openUI('sidepanel.html?tab=settings');
  await expect(ui.getByLabel('下载模式')).toHaveValue('auto');
  await expect(ui.getByLabel('自动模式的外部下载器')).toHaveValue('none');
  await ui.getByLabel('自动模式的外部下载器').selectOption('aria2');
  const activeRpc = ui.locator('.settings-fields:visible');
  await activeRpc.getByLabel('本地 RPC 接口地址').fill(`${drive.origin}/jsonrpc`);
  await activeRpc.getByLabel('导出器密钥').fill('fixture-aria2-key');
  await activeRpc.getByLabel('下载保存目录', { exact: true }).fill('/tmp/aria2-batch');
  await activeRpc.getByRole('button', { name: '测试连接' }).click();
  await expect(activeRpc.getByText('已连接 · Aria2 1.37.0')).toBeVisible();
  await ui.getByRole('button', { name: '保存设置' }).click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();

  await ui.reload();
  await expect(ui.getByRole('tab', { name: '设置' })).toHaveAttribute('aria-selected', 'true');
  await expect(ui.getByLabel('自动模式的外部下载器')).toHaveValue('aria2');
  await expect(activeRpc.getByLabel('下载保存目录', { exact: true })).toHaveValue('/tmp/aria2-batch');
  await expect(activeRpc.getByLabel('导出器密钥')).toHaveValue('');
  await ui.locator('.settings-fields:visible').getByRole('button', { name: '测试连接' }).click();
  await expect(ui.locator('.settings-fields:visible').getByText('已连接 · Aria2 1.37.0')).toBeVisible();

  const page = await extension.context.newPage();
  await page.goto(`${drive.origin}/ui/aliyun/home`);
  await page.locator('[data-file-id="folder"]').getByRole('checkbox').check();
  await clickToolbar(extension.worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(extension.worker, page, '[data-action="download-all"]'))?.text)
    .toBe('全部推送至 Aria2');
  expect(await toolbar(extension.worker, page, 'dialog select, dialog .directory-control')).toBeNull();
  await clickToolbar(extension.worker, page, '[data-action="download-all"]');
  await expect.poll(async () => (await toolbar(extension.worker, page, '.status'))?.text).toBe('已推送至 Aria2：2 个文件');

  const addCalls = drive.records.rpc.filter(({ method, body }) =>
    method === 'POST' && (body as { method?: string })?.method === 'aria2.addUri');
  expect(addCalls).toHaveLength(2);
  expect(addCalls[0]?.body).toMatchObject({
    params: ['token:fixture-aria2-key', [expect.any(String)], expect.objectContaining({
      dir: '/tmp/aria2-batch/课堂文件夹', out: one.name, referer: `${drive.origin}/`,
    })],
  });
  expect(addCalls[1]?.body).toMatchObject({
    params: ['token:fixture-aria2-key', [expect.any(String)], expect.objectContaining({
      dir: '/tmp/aria2-batch/课堂文件夹/子目录', out: unicode.name, referer: `${drive.origin}/`,
    })],
  });

  await ui.getByLabel('下载模式').selectOption('engine');
  await ui.getByRole('button', { name: '保存设置' }).click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();
  await ui.reload();
  await expect(ui.getByLabel('下载模式')).toHaveValue('engine');
  await expect(ui.getByLabel('自动模式的外部下载器')).toHaveValue('aria2');
});

test('automatically copies a single resolved URL and opens a compact checkbox list for a batch', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const page = await context.newPage();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: drive.origin });
  await page.goto(`${drive.origin}/ui/mockdrive/home`);
  const first = page.locator('[data-file-id=one]').getByRole('checkbox');
  const second = page.locator('[data-file-id=unicode]').getByRole('checkbox');

  await first.check();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toContain(`已自动复制下载链接：${one.name}`);
  expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
  expect(await readClipboard()).toContain(`${drive.origin}/files/one`);
  expect(drive.records.rpc).toHaveLength(0);

  await second.check();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(() => toolbar(worker, page, 'dialog[open] h2')).toMatchObject({ text: '批量下载（2 个文件）' });
  await expect.poll(() => toolbar(worker, page, '.batch-bar button')).toMatchObject({ text: '批量复制直链' });
  expect(await toolbar(worker, page, 'dialog select, dialog .directory-control, dialog .engine-guide')).toBeNull();
  await clickToolbar(worker, page, 'li:nth-child(2) input');
  await clickToolbar(worker, page, '.batch-bar button');
  await expect.poll(() => readClipboard()).toContain(`${drive.origin}/files/unicode`);
  expect((await readClipboard()).split('\n')).toHaveLength(1);
  await clickToolbar(worker, page, '.batch-bar input');
  await clickToolbar(worker, page, '.batch-bar button');
  await expect.poll(async () => (await readClipboard()).split('\n').map((link) => new URL(link).pathname))
    .toEqual(['/files/unicode', '/files/one']);
});

test('pushes a single file directly to configured Motrix and offers clipboard fallback on failure', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const settings = await extension.openUI('popup.html#settings');
  await settings.getByLabel('自动模式的外部下载器').selectOption('motrix');
  const rpc = settings.locator('.settings-fields:visible');
  await rpc.getByLabel('本地 RPC 接口地址').fill(`${drive.origin}/jsonrpc`);
  await settings.getByRole('button', { name: '保存设置' }).click();
  await expect(settings.getByText('设置已保存。')).toBeVisible();

  const page = await context.newPage();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: drive.origin });
  await page.goto(`${drive.origin}/ui/mockdrive/home`);
  await page.locator('[data-file-id=one]').getByRole('checkbox').check();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toBe(`已推送至 Motrix：${one.name}`);
  expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
  expect(drive.records.rpc).toHaveLength(1);
  expect(drive.records.rpc[0]).toMatchObject({ body: { method: 'aria2.addUri' } });

  // The endpoint remains loopback-restricted. This route returns HTTP 404 to RPC.
  await rpc.getByLabel('本地 RPC 接口地址').fill(`${drive.origin}/rpc-unavailable`);
  await settings.getByRole('button', { name: '保存设置' }).click();
  await expect(settings.getByText('设置已保存。')).toBeVisible();
  await page.bringToFront();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toBe('导出失败：导出器返回异常状态码。');
  expect(await toolbar(worker, page, 'dialog[open]')).toBeNull();
  expect(await toolbar(worker, page, '.feedback .actions button:nth-child(2)')).toMatchObject({ text: '重试' });
  const [opened] = await Promise.all([
    context.waitForEvent('page'),
    clickToolbar(worker, page, '.feedback .actions button:nth-child(3)'),
  ]);
  await expect(opened).toHaveURL(`chrome-extension://${extension.id}/sidepanel.html?tab=settings`);
  await expect(opened.getByLabel('自动模式的外部下载器')).toHaveValue('motrix');
  await opened.close();
  await page.bringToFront();
  expect(await toolbar(worker, page, '.feedback .actions button:first-child')).toMatchObject({ text: '复制直链' });
  await clickToolbar(worker, page, '.feedback .actions button:first-child');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(`${drive.origin}/files/one`);
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text)
    .toBe(`已复制下载链接：${one.name}（下载需要额外请求头或 Cookie）`);
});
