import { copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const profile = process.argv[2];
if (profile !== 'classroom' && profile !== 'live') throw new Error('Choose classroom or live');
const root = fileURLToPath(new URL('..', import.meta.url));
const output = resolve(root, `dist-${profile}`);
const options = {
  root,
  base: './',
  publicDir: false,
  configFile: false,
  define: { __LINKSWIFT_PROFILE__: JSON.stringify(profile) },
};

await build({
  ...options,
  build: {
    target: 'chrome128',
    outDir: output,
    emptyOutDir: true,
    rolldownOptions: { input: ['popup.html', 'sidepanel.html'].map((page) => resolve(root, page)) },
  },
});
for (const [name, entry] of [['content', 'content/index.ts'], ['worker', 'worker/index.ts']]) {
  await build({
    ...options,
    build: {
      target: 'chrome128',
      outDir: output,
      emptyOutDir: false,
      lib: {
        entry: resolve(root, 'src', entry),
        name: 'LinkSwift',
        formats: ['iife'],
        fileName: () => `${name}.js`,
      },
    },
  });
}
await mkdir(resolve(output, 'icons'), { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const name = `${size}.png`;
  await copyFile(resolve(root, 'assets', 'icons', name), resolve(output, 'icons', name));
}
await copyFile(resolve(root, 'manifest', profile + '.json'), resolve(output, 'manifest.json'));
for (const document of ['LICENSE', 'README.md']) await copyFile(resolve(root, '../..', document), resolve(output, document));
