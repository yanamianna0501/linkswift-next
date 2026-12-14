import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const browser = process.env.LINKSWIFT_E2E_BROWSER ?? 'chromium';
if (browser !== 'chromium' && browser !== 'ego') {
  throw new Error('Use LINKSWIFT_E2E_BROWSER=chromium (Playwright bundled browser) or ego. Branded Chrome restricts extension sideloading.');
}
if (browser === 'ego' && process.platform !== 'darwin') {
  throw new Error('LINKSWIFT_E2E_BROWSER=ego requires macOS.');
}

export default defineConfig({
  testDir: './test/e2e',
  outputDir: process.env.LINKSWIFT_E2E_OUTPUT_DIR ?? fileURLToPath(new URL('../../.cache/playwright-results/', import.meta.url)),
  // The OS clipboard can be shared even across independent persistent contexts.
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  projects: [{
    name: 'chromium-extension',
    use: {
      browserName: 'chromium',
      headless: process.env.LINKSWIFT_E2E_HEADED !== '1',
      // Use the full bundled browser (including new headless), never branded stable Chrome.
      channel: browser === 'ego' ? undefined : 'chromium',
      launchOptions: {
        executablePath: browser === 'ego' ? '/Applications/ego lite.app/Contents/MacOS/ego lite' : undefined,
        ignoreDefaultArgs: ['--disable-extensions'],
      },
    },
  }],
});
