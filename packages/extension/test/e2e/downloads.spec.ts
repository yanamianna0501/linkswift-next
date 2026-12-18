import type { Snapshot } from '@linkswift/protocol';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page, Worker } from 'playwright';
import { getFixture, type startMockDrive } from '../../../../mock-drive/src/server.mjs';
import { clickToolbar, expect, test, toolbar } from './fixtures';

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

async function expectLiveProgress(drive: Awaited<ReturnType<typeof startMockDrive>>, progress: Locator) {
  let previous = 0;
  for (let sample = 0; sample < 3; sample++) {
    // The host coalesces progress for 250 ms after each event. Pace the
    // server beyond that interval, then wait for the UI before sending more.
    await delay(350);
    drive.setSlowPermits(1);
    let position = 0;
    await expect.poll(async () => {
      position = await progress.evaluate((element: HTMLProgressElement) => element.position);
      return position;
    }).toBeGreaterThan(previous);
    expect(position).toBeLessThan(1);
    previous = position;
  }
}

function storedSnapshot(ui: Page) {
  return ui.evaluate(async (): Promise<Snapshot | undefined> => {
    const data = await chrome.storage.session.get<Record<string, { snapshot: Snapshot }>>(null);
    return Object.entries(data).find(([key]) => key.startsWith('linkswift.job.'))?.[1]?.snapshot;
  });
}

test('loads the MV3 worker and connects to the registered native host', async ({ extension, nativeHost }) => {
  const { id, worker, hostName } = extension;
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

test('publishes a SHA-256-verified download with incremental side panel progress', async ({ drive, extension, nativeHost }) => {
  const page = await extension.context.newPage();
  drive.setSlowPermits(0);
  await page.goto(`${drive.origin}/ui/mockdrive/home?case=slow&auth=cookie`);
  await download(page, extension.worker, large);
  const ui = await extension.openUI('sidepanel.html');
  const job = queueJob(ui, large.name);
  const progress = job.getByRole('progressbar', { name: `${large.name} 的下载进度`, exact: true });
  await expect(job.locator('p')).toHaveText(/^下载中 ·/);
  await expectLiveProgress(drive, progress);
  drive.setSlowPermits();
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
  drive.setSlowPermits(0);
  await page.goto(`${drive.origin}/ui/mockdrive/home?case=slow`);
  await download(page, extension.worker, large);
  const ui = await extension.openUI('popup.html');
  const job = queueJob(ui, large.name);
  await expect(job.locator('p')).toHaveText(/^下载中 ·/);
  await expectLiveProgress(drive, job.getByRole('progressbar'));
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
  drive.setSlowPermits();
  await job.getByRole('button', { name: '继续', exact: true }).click();
  await expect(job.locator('p')).toHaveText(/^已完成 ·/, { timeout: 20_000 });
  await expectFile(nativeHost.downloadDir, large);
});

test('recovers a paused job after browser restart and rebinds a reopened source tab', async ({ drive, extension, nativeHost }) => {
  drive.setSlowPermits(0);
  const url = drive.origin + '/ui/mockdrive/home?case=slow';
  const page = await extension.context.newPage();
  await page.goto(url);
  await download(page, extension.worker, large);
  const ui = await extension.openUI('popup.html');
  const job = queueJob(ui, large.name);
  await expect(job.locator('p')).toHaveText(/^下载中 ·/);
  await expectLiveProgress(drive, job.getByRole('progressbar'));
  await job.getByRole('button', { name: '暂停', exact: true }).click();
  await expect.poll(async () => (await storedSnapshot(ui))?.phase).toBe('paused');
  const paused = (await storedSnapshot(ui))!;
  expect(BigInt(paused.committedBytes)).toBeGreaterThan(0n);
  await extension.restart();

  const panel = await extension.openUI('sidepanel.html');
  const restored = queueJob(panel, large.name);
  await expect(restored.locator('p')).toHaveText(/^已暂停 ·/);
  expect(await storedSnapshot(panel)).toMatchObject({ jobId: paused.jobId, committedBytes: paused.committedBytes });
  await restored.getByRole('button', { name: '继续', exact: true }).click();
  await expect(restored.locator('p')).toContainText('请打开原网盘');
  await (await extension.context.newPage()).goto(url);
  await panel.bringToFront();
  drive.setSlowPermits();
  await restored.getByRole('button', { name: '继续', exact: true }).click();
  await expect(restored.locator('p')).toHaveText(/^已完成 ·/, { timeout: 20_000 });
  await expectFile(nativeHost.downloadDir, large);
  await expect.poll(() => panel.evaluate(async () => Object.keys(await chrome.storage.local.get(null))
    .filter((key) => key.startsWith('linkswift.resume.')))).toEqual([]);
});

test('renews an expired link once on the original page without creating another job', async ({ drive, extension, nativeHost }) => {
  const page = await extension.context.newPage();
  await page.goto(drive.origin + '/ui/mockdrive/home?case=expired');
  await download(page, extension.worker, one);
  const ui = await extension.openUI('sidepanel.html');
  await expect(queueJob(ui, one.name).locator('p')).toHaveText(/^已完成 ·/, { timeout: 15_000 });
  await expect(ui.locator('article')).toHaveCount(1);
  expect(drive.records.requests.filter(({ path }) => path === '/api/mockdrive/resolve')).toHaveLength(2);
  await expectFile(nativeHost.downloadDir, one);
});

test('cancels an active download and removes its staging file', async ({ drive, extension, nativeHost }) => {
  const page = await extension.context.newPage();
  drive.setSlowPermits(0);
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

test('resolves an Aliyun folder in stages and exports only the current selection while paused', async ({ drive, extension }) => {
  const ui = await extension.openUI('popup.html#settings');
  await ui.getByLabel('自动模式的外部下载器').selectOption('aria2');
  await ui.locator('.settings-fields:visible').getByLabel('本地 RPC 接口地址').fill(drive.origin + '/jsonrpc');
  await ui.getByRole('button', { name: '保存设置' }).click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();
  await ui.close();

  const { worker } = extension;
  const page = await extension.context.newPage();
  await page.goto(drive.origin + '/ui/aliyun/home');
  for (const file of ['large', 'empty', 'multi', 'folder']) {
    await page.locator('[data-file-id="' + file + '"]').getByRole('checkbox').check();
  }
  // The first folder child belongs to the second batch of download links.
  const gate = drive.holdPagination('aliyun', '/v2/file/get_download_url', { file_id: 'one' });
  const text = async (selector: string) => (await toolbar(worker, page, selector))?.text;
  try {
    await clickToolbar(worker, page, 'button.primary');
    await gate.reached;
    await expect.poll(() => text('.resolution span')).toBe('已解析 3 / 5');
    await clickToolbar(worker, page, '.resolution button:first-of-type');
    await expect.poll(() => text('.resolution span')).toBe('已暂停 3 / 5');
    await clickToolbar(worker, page, 'li:first-child input');
    await clickToolbar(worker, page, '.batch-bar button');
    await expect.poll(() => text('.status')).toBe('已推送至 Aria2：2 个文件');
    expect(await text('.resolution span')).toBe('已暂停 3 / 5');
    expect(drive.records.rpc).toHaveLength(2);
    await clickToolbar(worker, page, '.resolution button:first-of-type');
  } finally {
    gate.release();
  }
  await expect.poll(() => text('dialog h2')).toBe('批量下载（5 个文件）');
  expect(await text('.batch-count')).toBe('已选 2 / 3');
  await clickToolbar(worker, page, '.batch-bar button');
  await expect.poll(() => drive.records.rpc.length).toBe(4);
  expect(new Set(drive.records.rpc.map(({ body }) => (body as { params: [string[], { out: string }] }).params[1].out)).size).toBe(4);
});

test('persists RPC secrets, tests Aria2 connection, and batch-pushes folders with Referer and custom dir', async ({ drive, extension }) => {
  let ui = await extension.openUI('sidepanel.html?tab=settings');
  await expect(ui.getByLabel('下载模式')).toHaveValue('auto');
  await expect(ui.getByLabel('自动模式的外部下载器')).toHaveValue('none');
  await ui.getByLabel('自动模式的外部下载器').selectOption('aria2');
  const activeRpc = () => ui.locator('.settings-fields:visible');
  await activeRpc().getByLabel('本地 RPC 接口地址').fill(`${drive.origin}/jsonrpc`);
  await activeRpc().getByLabel('导出器密钥').fill('fixture-aria2-key');
  await activeRpc().getByLabel('下载保存目录', { exact: true }).fill('/tmp/aria2-batch');
  await activeRpc().getByRole('button', { name: '测试连接' }).click();
  await expect(activeRpc().getByText('已连接 · Aria2 1.37.0')).toBeVisible();
  await ui.getByRole('button', { name: '保存设置' }).click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();

  await extension.restart();
  ui = await extension.openUI('sidepanel.html?tab=settings');
  await expect(ui.getByRole('tab', { name: '设置' })).toHaveAttribute('aria-selected', 'true');
  await expect(ui.getByLabel('自动模式的外部下载器')).toHaveValue('aria2');
  await expect(activeRpc().getByLabel('下载保存目录', { exact: true })).toHaveValue('/tmp/aria2-batch');
  await expect(activeRpc().getByLabel('导出器密钥')).toHaveValue('');
  await activeRpc().getByRole('button', { name: '测试连接' }).click();
  await expect(activeRpc().getByText('已连接 · Aria2 1.37.0')).toBeVisible();
  expect(drive.records.rpc.at(-1)?.body).toMatchObject({ method: 'aria2.getVersion', params: ['token:fixture-aria2-key'] });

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

  await ui.bringToFront();
  await ui.getByLabel('本地持久化保存 RPC 密钥').uncheck();
  await ui.getByLabel('下载模式').selectOption('engine');
  await ui.getByRole('button', { name: '保存设置' }).click();
  await expect(ui.getByText('设置已保存。')).toBeVisible();
  const secretKey = 'linkswift.secret.aria2';
  expect(await extension.worker.evaluate(async (key) => ({
    local: await chrome.storage.local.get(key), session: await chrome.storage.session.get(key),
  }), secretKey)).toEqual({ local: {}, session: { [secretKey]: 'fixture-aria2-key' } });

  await extension.restart();
  ui = await extension.openUI('sidepanel.html?tab=settings');
  await expect(ui.getByLabel('本地持久化保存 RPC 密钥')).not.toBeChecked();
  await activeRpc().getByRole('button', { name: '测试连接' }).click();
  await expect(activeRpc().getByText('已连接 · Aria2 1.37.0')).toBeVisible();
  expect(drive.records.rpc.at(-1)?.body).toMatchObject({ method: 'aria2.getVersion', params: [] });
  await expect(ui.getByLabel('下载模式')).toHaveValue('engine');
  await expect(ui.getByLabel('自动模式的外部下载器')).toHaveValue('aria2');
});

test('automatically copies a single resolved URL and opens a compact checkbox list for a batch', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const popup = await extension.openUI('popup.html');
  expect(await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'engine.probe' }))).toMatchObject({
    ok: true, engine: { connected: false, hostName: extension.hostName },
  });
  await popup.close();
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
  const action = (position: number) => `.feedback .actions button:nth-child(${position})`;
  for (const [index, text] of ['复制直链', '重试', '打开设置', '复制命令'].entries()) {
    expect(await toolbar(worker, page, action(index + 1))).toMatchObject({ text });
  }
  const [opened] = await Promise.all([
    context.waitForEvent('page'),
    clickToolbar(worker, page, action(3)),
  ]);
  await expect(opened).toHaveURL(`chrome-extension://${extension.id}/sidepanel.html?tab=settings`);
  await expect(opened.getByLabel('自动模式的外部下载器')).toHaveValue('motrix');
  await opened.close();
  await page.bringToFront();
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await clickToolbar(worker, page, action(1));
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text)
    .toBe(`已复制下载链接：${one.name}（下载需要额外请求头或 Cookie）`);
  const link = await readClipboard();
  expect(link).toBe(`${drive.origin}/files/one?requires=mockdrive`);

  const copyCommand = '.feedback .actions button:only-child';
  expect(await toolbar(worker, page, copyCommand)).toMatchObject({ text: '复制命令' });
  await clickToolbar(worker, page, copyCommand);
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toContain('Cookie 或访问令牌');
  expect(await readClipboard()).toBe(link);
  await clickToolbar(worker, page, action(1));
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toBe(`已复制下载命令：${one.name}`);
  const command = await readClipboard();
  expect(command).toMatch(/^curl /);
  expect(command).toContain(one.name);
  expect(command).toContain(link);
});

test('completes a browser download and saves the expected bytes', async ({ drive, extension }) => {
  const { context, worker, root } = extension;
  const settings = await extension.openUI('popup.html#settings');
  await settings.getByLabel('下载模式').selectOption('browser');
  await settings.getByRole('button', { name: '保存设置' }).click();
  await expect(settings.getByText('设置已保存。')).toBeVisible();

  const page = await context.newPage();
  const directory = join(root, 'browser-downloads');
  const cdp = await context.newCDPSession(page);
  // Delegate to Chrome so chrome.downloads can determine the filename.
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  await page.goto(drive.origin + '/ui/mcloud/home');
  await page.locator('[data-file-id=unicode]').getByRole('checkbox').check();
  await clickToolbar(worker, page, 'button.primary');
  const url = drive.origin + '/files/unicode';
  await expect.poll(() => worker.evaluate(async url => {
    const [item] = await chrome.downloads.search({ url });
    return item && { state: item.state, bytes: item.bytesReceived, exists: item.exists };
  }, url)).toEqual({ state: 'complete', bytes: Number(unicode.size), exists: true });
  await expectFile(directory, unicode);
});

test('waits for confirmation before attempting a browser download with required headers', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const settings = await extension.openUI('popup.html#settings');
  await settings.getByLabel('下载模式').selectOption('browser');
  await settings.getByRole('button', { name: '保存设置' }).click();
  await expect(settings.getByText('设置已保存。')).toBeVisible();

  const page = await context.newPage();
  await page.goto(`${drive.origin}/ui/mockdrive/home`);
  await page.locator('[data-file-id=one]').getByRole('checkbox').check();
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toContain('浏览器下载可能失败');
  const requests = () => drive.records.requests.filter(({ path }) => path === '/files/one');
  expect(requests()).toHaveLength(0);
  const confirm = '.feedback .actions button:first-child';
  expect(await toolbar(worker, page, confirm)).toMatchObject({ text: '仍尝试浏览器下载' });
  await clickToolbar(worker, page, confirm);
  // MockDrive refuses the browser's default UA. Verify the attempt, not a successful transfer.
  await expect.poll(requests).toHaveLength(1);
  expect(requests()[0]).toMatchObject({ method: 'GET', query: { requires: 'mockdrive' } });
});

test('offers manual selection if both clipboard mechanisms are denied', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const page = await context.newPage();
  await page.goto(`${drive.origin}/ui/mockdrive/home`);
  await page.locator('[data-file-id=one]').getByRole('checkbox').check();
  // The extension has clipboardWrite, so denying the page permission alone is insufficient.
  await worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id! },
      func: () => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: async () => { throw new DOMException('Denied', 'NotAllowedError'); } },
        });
        document.execCommand = () => false;
      },
    });
  }, page.url());
  await clickToolbar(worker, page, 'button.primary');
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toContain('无法写入剪贴板');
  const manual = '.feedback textarea:not([hidden])';
  expect((await toolbar(worker, page, manual))?.value).toContain(`${drive.origin}/files/one`);
  await clickToolbar(worker, page, '.feedback .actions button:first-child');
  await expect.poll(() => toolbar(worker, page, manual + ':focus')).toMatchObject({
    value: expect.stringContaining(`${drive.origin}/files/one`),
  });
});

test('reports malformed RPC replies and retries only the rejected batch item', async ({ drive, extension }) => {
  const { context, worker } = extension;
  const settings = await extension.openUI('popup.html#settings');
  await settings.getByLabel('自动模式的外部下载器').selectOption('aria2');
  const rpc = settings.locator('.settings-fields:visible');
  await rpc.getByLabel('本地 RPC 接口地址').fill(`${drive.origin}/jsonrpc`);
  drive.rpcFaults.push('malformed');
  await rpc.getByRole('button', { name: '测试连接' }).click();
  await expect(rpc.getByText('未连接 · 导出失败：导出器响应格式无效。')).toBeVisible();
  await settings.getByRole('button', { name: '保存设置' }).click();
  await expect(settings.getByText('设置已保存。')).toBeVisible();

  const page = await context.newPage();
  await page.goto(`${drive.origin}/ui/mockdrive/home`);
  for (const id of ['unicode', 'one']) {
    await page.locator(`[data-file-id="${id}"]`).getByRole('checkbox').check();
  }
  await clickToolbar(worker, page, 'button.primary');
  const submit = '[data-action="download-all"]';
  drive.rpcFaults.push('ok', 'reject');
  await clickToolbar(worker, page, submit);
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text)
    .toBe('已推送至 Aria2：1 个文件，1 个失败。 导出失败：请求被导出器拒绝。');
  expect(await toolbar(worker, page, 'li[data-done=true] input:disabled')).not.toBeNull();
  expect(await toolbar(worker, page, 'li[data-failed=true] input:checked:enabled')).not.toBeNull();
  await clickToolbar(worker, page, submit);
  await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toBe('已推送至 Aria2：1 个文件');
  const calls = drive.records.rpc.map(({ body }) => body);
  expect(calls).toEqual([
    expect.objectContaining({ method: 'aria2.getVersion' }),
    ...[unicode, one, one].map(({ name }) => expect.objectContaining({
      method: 'aria2.addUri', params: [[expect.any(String)], expect.objectContaining({ out: name })],
    })),
  ]);
});

for (const [target, name, probe, submit, status] of [
  ['abdm', 'ABDM', '/ping', '/start-headless-download', 'ABDM 返回 pong'],
  ['idm', 'IDM', '/client/test-client', '/client/test-client', 'IDM 本地接口可达'],
  ['bitcomet', 'BitComet', '/panel/task_add_httpftp', '/panel/task_add_httpftp_result', 'BitComet Web UI 可达'],
] as const) {
  test(`probes and submits a task to ${name}`, async ({ drive, extension }) => {
    const { context, worker } = extension;
    const settings = await extension.openUI('popup.html#settings');
    await settings.getByLabel('自动模式的外部下载器').selectOption(target);
    const rpc = settings.locator('.settings-fields:visible');
    await rpc.getByLabel('本地 RPC 接口地址').fill(drive.origin + (target === 'idm' ? '' : submit));
    await rpc.getByLabel(target === 'idm' ? 'IDM Client ID' : '导出器密钥').fill('test-client');
    if (target === 'bitcomet') await rpc.getByLabel('比特彗星用户名').fill('fixture');
    await rpc.getByRole('button', { name: '测试连接' }).click();
    await expect(rpc.getByText('已连接 · ' + status)).toBeVisible();
    expect(drive.records.requests).toContainEqual(expect.objectContaining({
      method: target === 'abdm' ? 'POST' : 'GET', path: probe,
    }));
    await settings.getByRole('button', { name: '保存设置' }).click();
    await expect(settings.getByText('设置已保存。')).toBeVisible();
    const page = await context.newPage();
    await page.goto(`${drive.origin}/ui/mockdrive/home`);
    await page.locator('[data-file-id=one]').getByRole('checkbox').check();
    await clickToolbar(worker, page, 'button.primary');
    await expect.poll(async () => (await toolbar(worker, page, '.status'))?.text).toBe(`已推送至 ${name}：${one.name}`);
    const task = drive.records.rpc.at(-1);
    expect(task).toMatchObject({ method: 'POST', path: submit });
    if (target === 'abdm') {
      expect(task).toMatchObject({ headers: { 'x-api-key': 'test-client' }, body: { name: one.name, startDownload: true } });
    } else if (target === 'idm') {
      expect(task?.raw).toContain('MSG#1#13#1#10241:');
      expect(task?.raw).toContain(one.name);
    } else {
      const authorization = 'Basic ' + Buffer.from('fixture:test-client').toString('base64');
      expect(drive.records.rpc[0]).toMatchObject({ method: 'GET', path: probe, headers: { authorization } });
      expect(task).toMatchObject({ headers: { authorization }, body: { file_name: one.name } });
    }
  });
}
