import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const profile = process.argv[2];
if (profile !== 'classroom' && profile !== 'live') throw new Error('Choose classroom or live');
const root = fileURLToPath(new URL('..', import.meta.url));
const output = resolve(root, `dist-${profile}`);
/** @satisfies {import('vite').InlineConfig} */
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
await copyFile(resolve(root, '../../LICENSE'), resolve(output, 'LICENSE'));
const description = profile === 'classroom' ? '课堂版，仅连接本机 MockDrive' : '正式版，支持真实网盘';
await writeFile(resolve(output, 'README.md'), `# LinkSwift Next（${description}）

1. 打开 chrome://extensions 并启用开发者模式。
2. 点击“加载已解压的扩展程序”，选择本文件所在的目录。
3. 如需本地下载引擎，请使用当前扩展 ID 注册宿主，并在扩展中重新检测连接。

[项目文档与源码](https://github.com/yanamianna0501/linkswift-next) · [AGPL-3.0-or-later](LICENSE)

基于 [hmjz100/LinkSwift](https://github.com/hmjz100/LinkSwift)（© 2022 hmjz100）重构，
上游源自 [syhyz1990/baiduyun](https://github.com/syhyz1990/baiduyun)。
`);
