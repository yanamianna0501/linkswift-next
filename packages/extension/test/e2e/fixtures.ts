import { expect, test as base } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { BrowserContext, Page, Worker } from 'playwright';
import { startMockDrive } from '../../../../mock-drive/src/server.mjs';

const engineBin = fileURLToPath(new URL('../../../../engine/bin/linkswift-host', import.meta.url));
export const outsideHost = 'outside.linkswift.test';

type Extension = {
  context: BrowserContext;
  worker: Worker;
  id: string;
  openUI: (path: 'sidepanel.html' | 'popup.html' | 'sidepanel.html?tab=settings' | 'popup.html#settings') => Promise<Page>;
  restart: () => Promise<void>;
  root: string;
  hostName: string;
};

type NativeHost = { downloadDir: string; manifest: string };

function shellArgument(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function registerHost({ root, hostName, id, worker }: Extension) {
  const downloadDir = join(root, 'downloads');
  const binary = join(root, 'linkswift-host-bin');
  await copyFile(engineBin, binary);
  const wrapper = join(root, 'linkswift-host');
  const args = [binary, '--state-dir', join(root, 'state'), '--download-dir', downloadDir];
  await writeFile(wrapper, '#!/bin/sh\nexec ' + args.map(shellArgument).join(' ') + ' "$@"\n', { mode: 0o700 });
  const contents = JSON.stringify({
    name: hostName, description: 'LinkSwift E2E download engine', path: wrapper, type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`],
  });

  // Some builds resolve DIR_USER_NATIVE_MESSAGING relative to the default
  // user data directory even with --user-data-dir. Probe only inside our HOME.
  const defaults = process.platform === 'darwin'
    ? ['Chromium', 'Google/Chrome for Testing', 'Google/Chrome', 'Citro Labs/ego lite']
      .map((name) => join(root, 'Library', 'Application Support', name))
    : ['chromium', 'google-chrome-for-testing', 'google-chrome'].map((name) => join(root, '.config', name));
  const failures: unknown[] = [];
  for (const directory of [join(root, 'profile'), ...defaults]) {
    const hosts = join(directory, 'NativeMessagingHosts');
    await mkdir(hosts, { recursive: true });
    const manifest = join(hosts, hostName + '.json');
    await writeFile(manifest, contents, { flag: 'wx', mode: 0o600 });
    try {
      const reply = await worker.evaluate((name) => chrome.runtime.sendNativeMessage(name, {
        v: 1, id: crypto.randomUUID(), op: 'get', jobId: crypto.randomUUID(),
      }), hostName);
      expect(reply).toMatchObject({ v: 1, ok: false, error: 'NOT_FOUND' });
      return { downloadDir, manifest };
    } catch (cause) {
      failures.push(new Error(`Native Messaging probe failed in ${hosts}`, { cause }));
      await rm(manifest);
    }
  }
  throw new AggregateError(failures, 'This browser could not resolve the isolated Native Messaging manifest.');
}

export const test = base.extend<{
  drive: Awaited<ReturnType<typeof startMockDrive>>;
  build: 'classroom' | 'live';
  extension: Extension;
  nativeHost: NativeHost;
}>({
  build: ['classroom', { option: true }],
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture parameter.
  drive: async ({}, use) => {
    const drive = await startMockDrive({ slowDelayMs: 0 });
    try {
      await use(drive);
    } finally {
      await drive.close();
    }
  },
  extension: async ({ build, channel, headless, launchOptions }, use) => {
    const source = fileURLToPath(new URL(`../../dist-${build}`, import.meta.url));
    await access(join(source, 'manifest.json')).catch(() => {
      throw new Error(`Build the extension with npm run build:${build} before running E2E tests.`);
    });
    const root = await mkdtemp(join(tmpdir(), 'linkswift-e2e-'));
    const profile = join(root, 'profile');
    const extensionDir = join(root, 'extension');
    const config = join(root, '.config');
    const downloadsPath = join(root, 'browser-downloads');
    const hostName = 'org.linkswift.e2e_' + randomUUID().replaceAll('-', '');
    let context: BrowserContext | undefined;
    try {
      // A fresh host name also isolates Windows registry and system-wide hosts.
      // Browser-only tests never register this name, including across worker restarts.
      await cp(source, extensionDir, { recursive: true, dereference: true });
      const script = join(extensionDir, 'worker.js');
      const bundle = await readFile(script, 'utf8');
      const staged = bundle.replace(/(["'`])org\.linkswift\.engine\1/g, JSON.stringify(hostName));
      if (staged === bundle) throw new Error('Could not isolate the native host name in worker.js');
      await writeFile(script, staged);

      // Keep Chrome's own filename selection inside the temporary profile when
      // a test opts out of Playwright's GUID-based download manager.
      await mkdir(join(profile, 'Default'), { recursive: true });
      await mkdir(downloadsPath);
      await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
        download: { default_directory: downloadsPath, prompt_for_download: false },
      }));

      const launch = async (previousId?: string) => {
        context = await chromium.launchPersistentContext(profile, {
          ...launchOptions,
          channel,
          headless,
          reducedMotion: 'reduce',
          downloadsPath,
          env: {
            ...process.env, HOME: root, CFFIXED_USER_HOME: root,
            XDG_CONFIG_HOME: config, CHROME_CONFIG_HOME: config, XDG_CACHE_HOME: join(root, '.cache'),
          },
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
        const browser = context;
        // A previously installed MV3 worker can remain dormant until a UI message.
        if (previousId) {
          const wake = await browser.newPage();
          await wake.goto(`chrome-extension://${previousId}/popup.html`);
          await wake.getByRole('tab', { name: '设置' }).waitFor();
          await wake.close();
        }
        const isWorker = (worker: Worker) => /^chrome-extension:\/\/[a-p]{32}\/worker\.js$/.test(worker.url());
        const worker = browser.serviceWorkers().find(isWorker) ??
          await browser.waitForEvent('serviceworker', { predicate: isWorker, timeout: 10_000 });
        const id = new URL(worker.url()).host;
        if (previousId) expect(id).toBe(previousId);
        return { context: browser, worker, id };
      };
      const extension: Extension = {
        ...await launch(), root, hostName,
        async restart() {
          await extension.context.close();
          Object.assign(extension, await launch(extension.id));
        },
        async openUI(path) {
          const page = await extension.context.newPage();
          await page.goto(`chrome-extension://${extension.id}/${path}`);
          return page;
        },
      };
      await use(extension);
    } finally {
      try {
        await context?.close();
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  },
  nativeHost: async ({ extension }, use) => {
    test.skip(!['darwin', 'linux'].includes(process.platform), 'Native host isolation requires a POSIX manifest directory.');
    await access(engineBin, constants.X_OK).catch(() => {
      throw new Error('Build the native host with npm run build:engine before running E2E tests.');
    });
    await use(await registerHost(extension));
  },
});

// The production toolbar deliberately uses a closed Shadow DOM. Inspect it from
// the extension's isolated world, through the Chrome API available there.
export async function toolbar(worker: Worker, page: Page, selector: string, forClick = false) {
  return worker.evaluate(async ({ url, selector, forClick }) => {
    const [tab] = await chrome.tabs.query({ url });
    if (tab?.id === undefined) return null;
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: ({ selector, forClick }) => {
        const host = document.querySelector<HTMLElement>('linkswift-toolbar');
        const shadow = host && chrome.dom.openOrClosedShadowRoot(host);
        const control = shadow?.querySelector<HTMLElement>(selector);
        if (!shadow || !control) return null;
        let point;
        if (forClick) {
          if (control.matches(':disabled') || !control.checkVisibility()) return null;
          control.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const rect = control.getBoundingClientRect();
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          if (!control.contains(shadow.elementFromPoint(x, y))) return null;
          point = { x, y };
        }
        const style = getComputedStyle(control);
        return {
          point, text: control.textContent,
          value: control instanceof HTMLTextAreaElement ? control.value : undefined,
          background: style.backgroundColor,
          color: style.color,
          border: style.borderTopColor,
          images: control.querySelectorAll('img').length,
        };
      },
      args: [{ selector, forClick }],
    });
    return result?.result ?? null;
  }, { url: page.url(), selector, forClick });
}

export async function clickToolbar(worker: Worker, page: Page, selector: string) {
  let point: { x: number; y: number } | undefined;
  await expect.poll(async () => {
    point = (await toolbar(worker, page, selector, true))?.point;
    return point;
  }, { message: `Hit test toolbar control ${selector}` }).toBeDefined();
  const activation = await page.evaluateHandle(() => {
    const result = { trusted: false, active: false };
    document.addEventListener('click', (event) => {
      result.trusted = event.isTrusted && event.target === document.querySelector('linkswift-toolbar');
      result.active = navigator.userActivation.isActive;
    }, { capture: true, once: true });
    return result;
  });
  try {
    await page.mouse.click(point!.x, point!.y);
    expect(await activation.jsonValue()).toEqual({ trusted: true, active: true });
  } finally {
    await activation.dispose();
  }
}

// Playwright's page clock does not cover the extension's isolated world.
// Hold the next one-second pagination timer until the test has clicked Pause.
export async function holdPagination(worker: Worker, page: Page) {
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id!, page.url());
  await worker.evaluate(async tabId => {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const browser: Window = window;
        const original = browser.setTimeout;
        browser.setTimeout = (handler, ms, ...args) => {
          if (ms !== 1000 || typeof handler !== 'function') return original.call(browser, handler, ms, ...args);
          browser.setTimeout = original;
          window.addEventListener('linkswift-test-tick', () => handler(...args), { once: true });
          document.documentElement.dataset.timerHeld = 'true';
          return -1;
        };
      },
    });
  }, tabId);
  return async () => {
    await expect(page.locator('html')).toHaveAttribute('data-timer-held', 'true');
    await page.evaluate(() => window.dispatchEvent(new Event('linkswift-test-tick')));
  };
}

export { expect };
