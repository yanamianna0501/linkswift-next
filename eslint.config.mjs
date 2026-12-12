import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const extension = { chrome: false, __LINKSWIFT_PROFILE__: false };
const worker = { ...globals.serviceworker, ...extension };
const browser = { ...globals.browser, ...extension };
const allGlobals = new Set([...Object.keys(globals.node), ...Object.keys(browser), ...Object.keys(worker)]);

// TypeScript's ambient declarations span multiple runtimes and its preset disables no-undef.
/** @param {Record<string, boolean>} allowed */
function environment(allowed) {
  const restricted = [...allGlobals].filter((name) => !Object.hasOwn(allowed, name));
  return defineConfig({
    languageOptions: { globals: allowed },
    rules: { 'no-restricted-globals': ['error', { globals: restricted, checkGlobalObject: true }] },
  });
}

export default defineConfig(
  { ignores: ['**/.cache/**', '**/dist*/**', '**/coverage/**', '**/node_modules/**'] },
  js.configs.recommended,
  { files: ['**/*.ts'], extends: [tseslint.configs.recommended] },
  {
    files: ['**/scripts/**', 'mock-drive/**', '**/*.config.{mjs,js,ts}'],
    ignores: ['mock-drive/src/{ui,oauth-callback}.mjs', '**/test/**', '**/*.test.*'],
    extends: [environment(globals.node)],
  },
  { files: ['mock-drive/src/{ui,oauth-callback}.mjs'], extends: [environment(globals.browser)] },
  { files: ['packages/extension/src/worker/**'], extends: [environment(worker)] },
  { files: ['packages/extension/src/{content,ui,bridge}/**'], extends: [environment(browser)] },
  {
    files: ['**/test/**', '**/*.test.*'],
    languageOptions: { globals: { ...globals.node, ...globals.vitest } },
  },
);
