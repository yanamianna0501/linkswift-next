import { spawnSync } from 'node:child_process';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const engine = join(root, 'engine');
const name = 'dist-windows-bundle';
const stage = mkdtempSync(join(root, name + '-'));
const bundle = join(stage, name);
const archive = join(stage, name + '.zip');
const bin = join(bundle, 'engine', 'bin');
const scripts = join(bundle, 'engine', 'scripts');

/** @param {string} command @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} options */
function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.signal ?? result.status})`);
}

function packageZip() {
  const unpacked = join(stage, 'unpacked');
  const entries = ['extension', 'engine', 'install-host.bat', 'README-WINDOWS.txt'];
  const options = { cwd: bundle, env: {
    ...process.env, LINKSWIFT_BUNDLE_ARCHIVE: archive, LINKSWIFT_BUNDLE_UNPACKED: unpacked,
  } };
  const tools = [
    () => {
      run('zip', ['-qr', archive, ...entries], options);
      run('unzip', ['-q', archive, '-d', unpacked], options);
    },
  ];
  if (process.platform === 'win32') {
    tools.push(() => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      'Compress-Archive -Path * -DestinationPath $env:LINKSWIFT_BUNDLE_ARCHIVE',
      'Expand-Archive -LiteralPath $env:LINKSWIFT_BUNDLE_ARCHIVE -DestinationPath $env:LINKSWIFT_BUNDLE_UNPACKED',
    ].join('; ')], options));
  }
  tools.push(() => {
    run('python3', ['-m', 'zipfile', '-c', archive, ...entries], options);
    run('python3', ['-m', 'zipfile', '-e', archive, unpacked], options);
  });
  for (const roundTrip of tools) {
    try {
      roundTrip();
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      // zip may have succeeded before discovering that unzip is unavailable.
      rmSync(archive, { force: true });
      continue;
    }
    if (!statSync(archive).size) throw new Error('Empty ZIP archive');
    for (const entry of readdirSync(bundle, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = join(entry.parentPath, entry.name);
      const path = relative(bundle, source);
      if (!readFileSync(source).equals(readFileSync(join(unpacked, path)))) {
        throw new Error(`ZIP verification failed for ${path}`);
      }
    }
    return;
  }
  throw new Error('ZIP creation and verification require zip + unzip, PowerShell or python3');
}

const previous = join(stage, 'previous');
let keepBackup = false;
try {
  mkdirSync(bin, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  console.log('Cross-compiling linkswift-host.exe for windows/amd64');
  run('go', ['build', '-trimpath', '-o', join(bin, 'linkswift-host.exe'), './cmd/linkswift-host'], {
    cwd: engine,
    env: {
      ...process.env,
      GOCACHE: process.env.GOCACHE || join(root, '.cache', 'go-build'),
      GOPATH: process.env.GOPATH || join(root, '.cache', 'gopath'),
      GOMODCACHE: process.env.GOMODCACHE || join(root, '.cache', 'gomod'),
      GOOS: 'windows',
      GOARCH: 'amd64',
      CGO_ENABLED: '0',
    },
  });
  if (!statSync(join(bin, 'linkswift-host.exe')).size) throw new Error('Empty Windows host');

  const npm = process.env.npm_execpath;
  if (npm) run(process.execPath, [npm, 'run', 'build:live'], { cwd: root });
  else if (process.platform === 'win32') run('cmd.exe', ['/d', '/c', 'npm run build:live'], { cwd: root });
  else run('npm', ['run', 'build:live'], { cwd: root });

  const extension = join(root, 'packages', 'extension');
  cpSync(join(extension, 'dist-live'), join(bundle, 'extension'), { recursive: true });
  if (!readFileSync(join(extension, 'manifest', 'live.json')).equals(readFileSync(join(bundle, 'extension', 'manifest.json')))) {
    throw new Error('Bundled manifest does not match the live profile');
  }
  copyFileSync(join(engine, 'scripts', 'install-host.ps1'), join(scripts, 'install-host.ps1'));
  const wrapper = readFileSync(join(engine, 'scripts', 'install-host.bat'), 'utf8');
  writeFileSync(join(bundle, 'install-host.bat'), wrapper.replace(/\r?\n/g, '\r\n'));
  writeFileSync(join(bundle, 'README-WINDOWS.txt'), '\uFEFF' + [
    'LinkSwift Next · Windows x64 快速安装',
    '',
    '1. 完整解压到固定目录。下载引擎已预编译，无需安装 Go 或 Node.js。',
    '2. 打开浏览器的扩展管理页（Chrome 为 chrome://extensions），开启开发者模式。',
    '   点击“加载已解压的扩展程序”，选择包内的 extension 文件夹并复制扩展 ID。',
    '3. 双击 install-host.bat，粘贴扩展 ID 并回车。',
    '   也可在解压目录的命令提示符中运行 install-host.bat <扩展ID>。',
    '4. 打开 LinkSwift → 安装下载引擎 → 重新检测连接。',
    '   若移动了整个目录，请重新加载扩展，并用当前扩展 ID 重新注册引擎。',
    '',
  ].join('\r\n'));

  packageZip();
  const output = join(root, name);
  if (existsSync(output)) renameSync(output, previous);
  try {
    renameSync(bundle, output);
    // Same filesystem: replace the old ZIP in one rename, never unlink it first.
    renameSync(archive, output + '.zip');
  } catch (error) {
    keepBackup = existsSync(previous);
    if (!existsSync(bundle)) renameSync(output, bundle);
    if (keepBackup) renameSync(previous, output);
    keepBackup = false;
    throw error;
  }
  console.log(`Created ${name}/ and verified ${name}.zip`);
} finally {
  if (keepBackup) console.error(`Rollback failed. Previous bundle retained at ${previous}`);
  else rmSync(stage, { recursive: true, force: true });
}
