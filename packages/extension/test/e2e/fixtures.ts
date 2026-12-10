import { expect, test as base } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { BrowserContext, Page, Worker } from 'playwright';
import { startMockDrive } from '../../../../mock-drive/src/server.mjs';

const extensionDir = fileURLToPath(new URL('../../dist-classroom', import.meta.url));
const engineBin = fileURLToPath(new URL('../../../../engine/bin/linkswift-host', import.meta.url));
export const hostName = 'org.linkswift.engine';
export const outsideHost = 'outside.linkswift.test';

type Extension = {
  context: BrowserContext;
  worker: Worker;
  id: string;
  openUI: (path: 'sidepanel.html' | 'popup.html' | 'sidepanel.html?tab=settings' | 'popup.html#settings') => Promise<Page>;
  profile: string;
};

type NativeHost = { downloadDir: string; manifest: string };

function shellArgument(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function hostDirectories(profile: string, channel: string | undefined) {
  const directories = [join(profile, 'NativeMessagingHosts')];
  if (process.platform === 'darwin') {
    // The Playwright config uses an executable path with no channel for ego lite.
    const browsers = channel === undefined
      ? ['Google/Chrome', 'Citro Labs/ego lite', 'Chromium']
      : ['Chromium', 'Google/Chrome'];
    for (const browser of browsers) {
      directories.push(join(homedir(), 'Library', 'Application Support', browser, 'NativeMessagingHosts'));
    }
  }
  return directories;
}

async function registerHost(
  { profile, id, worker }: Extension,
  channel: string | undefined,
  use: (host: NativeHost) => Promise<void>,
) {
  const root = dirname(profile);
  async function prepareHost(name: string, directory: string) {
    await mkdir(directory);
    const downloadDir = join(directory, 'downloads');
    // Copy the binary into the temp directory so macOS TCC on ~/Documents never blocks headless browsers.
    const stagedBin = join(directory, 'linkswift-host-bin');
    await copyFile(engineBin, stagedBin);
    const wrapper = join(directory, 'linkswift-host');
    const args = [stagedBin, '--state-dir', join(directory, 'state'), '--download-dir', downloadDir];
    await writeFile(wrapper, '#!/bin/sh\nexec ' + args.map(shellArgument).join(' ') + ' "$@"\n', { mode: 0o700 });
    const contents = JSON.stringify({
      name,
      description: 'LinkSwift E2E download engine',
      path: wrapper,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${id}/`],
    });
    return { downloadDir, contents };
  }

  const probeName = 'org.linkswift.e2e_' + randomUUID().replaceAll('-', '');
  const probe = await prepareHost(probeName, join(root, 'probe'));
  const failures: Error[] = [];
  let hosts: string | undefined;
  for (const directory of hostDirectories(profile, channel)) {
    const probeManifest = join(directory, probeName + '.json');
    let file;
    try {
      await mkdir(directory, { recursive: true });
      file = await open(probeManifest, 'wx', 0o600);
    } catch (cause) {
      failures.push(new Error(`Could not create Native Messaging probe in ${directory}.`, { cause }));
      continue;
    }
    try {
      try {
        await file.writeFile(probe.contents);
      } finally {
        await file.close();
      }
      const reply = await worker.evaluate((name) => chrome.runtime.sendNativeMessage(name, {
        v: 1, id: crypto.randomUUID(), op: 'get', jobId: crypto.randomUUID(),
      }), probeName);
      expect(reply).toMatchObject({ v: 1, ok: false, error: 'NOT_FOUND' });
      hosts = directory;
      break;
    } catch (cause) {
      failures.push(new Error(`Native Messaging probe failed in ${directory}.`, { cause }));
    } finally {
      await rm(probeManifest, { force: true });
    }
  }
  if (hosts === undefined) {
    throw new AggregateError(failures, 'Native Messaging probe failed in every candidate directory.');
  }

  const engine = await prepareHost(hostName, join(root, 'engine'));
  const manifest = join(hosts, hostName + '.json');
  // Keep renames on the same filesystem and reserve the manifest across E2E runs.
  const staging = join(hosts, '.' + hostName + '.e2e');
  const backup = join(staging, 'original.json');
  const pending = join(staging, 'test.json');
  await mkdir(staging, { mode: 0o700 });
  let backedUp = false;
  let installed = false;
  try {
    await writeFile(pending, engine.contents, { flag: 'wx', mode: 0o600 });
    try {
      await rename(manifest, backup);
      backedUp = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rename(pending, manifest);
    installed = true;
    await use({ downloadDir: engine.downloadDir, manifest });
  } finally {
    // Leave the backup available if restoring it fails.
    if (backedUp) await rename(backup, manifest);
    else if (installed) await rm(manifest, { force: true });
    await rm(staging, { recursive: true, force: true });
  }
}

export const test = base.extend<{
  drive: Awaited<ReturnType<typeof startMockDrive>>;
  extension: Extension;
  nativeHost: NativeHost;
}>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture parameter.
  drive: async ({}, use) => {
    const drive = await startMockDrive({ slowDelayMs: 50 });
    try {
      await use(drive);
    } finally {
      await drive.close();
    }
  },
  extension: async ({ channel, headless, launchOptions }, use) => {
    if (process.platform === 'win32') {
      throw new Error('This suite requires macOS or Linux for Native Messaging registration.');
    }
    await access(join(extensionDir, 'manifest.json')).catch(() => {
      throw new Error('Build the classroom extension with npm run build:classroom before running E2E tests.');
    });
    const root = await mkdtemp(join(tmpdir(), 'linkswift-e2e-'));
    const profile = join(root, 'profile');
    let context: BrowserContext | undefined;
    try {
      context = await chromium.launchPersistentContext(profile, {
        ...launchOptions,
        channel,
        headless,
        args: [
          ...(launchOptions.args ?? []),
          `--disable-extensions-except=${extensionDir}`,
          `--load-extension=${extensionDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          `--host-resolver-rules=MAP ${outsideHost} 127.0.0.1`,
        ],
        timeout: 15_000,
      });
      const browserContext = context;
      const isExtensionWorker = (worker: Worker) => /^chrome-extension:\/\/[a-p]{32}\/worker\.js$/.test(worker.url());
      const worker = context.serviceWorkers().find(isExtensionWorker) ??
        await context.waitForEvent('serviceworker', { predicate: isExtensionWorker, timeout: 10_000 });
      const id = new URL(worker.url()).host;
      await use({
        context, worker, id, profile,
        async openUI(path) {
          const page = await browserContext.newPage();
          await page.goto(`chrome-extension://${id}/${path}`);
          return page;
        },
      });
    } finally {
      try {
        await context?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  nativeHost: async ({ extension, channel }, use) => {
    await access(engineBin, constants.X_OK).catch(() => {
      throw new Error('Build the native host with npm run build:engine before running E2E tests.');
    });
    await registerHost(extension, channel, use);
  },
});

// The production toolbar deliberately uses a closed Shadow DOM. Inspect it from
// the extension's isolated world, through the Chrome API available there.
export async function toolbar(worker: Worker, page: Page, selector: string, click = false) {
  return worker.evaluate(async ({ url, selector, click }) => {
    const [tab] = await chrome.tabs.query({ url });
    if (tab?.id === undefined) return null;
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: ({ selector, click }) => {
        const host = document.querySelector<HTMLElement>('linkswift-toolbar');
        const control = host && chrome.dom.openOrClosedShadowRoot(host)?.querySelector<HTMLElement>(selector);
        if (!control || (click && (control.hidden || Boolean(control.closest('[hidden]')) || control.matches(':disabled')))) return null;
        if (click) control.click();
        const style = getComputedStyle(control);
        return {
          text: control.textContent,
          background: style.backgroundColor,
          color: style.color,
          border: style.borderTopColor,
          images: control.querySelectorAll('img').length,
        };
      },
      args: [{ selector, click }],
    });
    return result?.result ?? null;
  }, { url: page.url(), selector, click });
}

export async function clickToolbar(worker: Worker, page: Page, selector: string) {
  await expect.poll(() => toolbar(worker, page, selector, true), { message: `Click toolbar control ${selector}` })
    .not.toBeNull();
}

export { expect };
