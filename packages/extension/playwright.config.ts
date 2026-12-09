import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const macOS = process.platform === 'darwin';
const egoPath = '/Applications/ego lite.app/Contents/MacOS/ego lite';
const browser = process.env.LINKSWIFT_E2E_BROWSER ??
  (macOS ? (existsSync(egoPath) ? 'ego' : undefined) : 'chromium');
if (browser === undefined || (macOS && browser === 'chromium')) {
  throw new Error('macOS E2E tests require ego lite at /Applications/ego lite.app or LINKSWIFT_E2E_BROWSER=chrome. Playwright Chromium uses Google Chrome for Testing on macOS.');
}
if (browser !== 'chromium' && browser !== 'chrome' && browser !== 'ego') {
  throw new Error('LINKSWIFT_E2E_BROWSER must be chromium, chrome, or ego.');
}
if (browser === 'ego' && !macOS) {
  throw new Error('LINKSWIFT_E2E_BROWSER=ego requires macOS.');
}
const headless = process.env.LINKSWIFT_E2E_HEADED !== '1';

export default defineConfig({
  testDir: './test/e2e',
  outputDir: fileURLToPath(new URL('../../.cache/playwright-results/', import.meta.url)),
  // macOS browsers can use per-user Native Messaging manifests shared by all profiles.
  fullyParallel: !macOS,
  workers: macOS ? 1 : 2,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  projects: [{
    name: 'chromium-extension',
    use: {
      browserName: 'chromium',
      headless,
      // The full Chromium binary supports MV3 extensions in new headless mode.
      channel: browser === 'ego' ? undefined : browser,
      launchOptions: {
        executablePath: browser === 'ego' ? egoPath : undefined,
        args: headless ? ['--headless=new'] : [],
        ignoreDefaultArgs: ['--disable-extensions'],
      },
    },
  }],
});
