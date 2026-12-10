import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const engine = join(root, 'engine');
const name = 'dist-windows-bundle';
const stage = mkdtempSync(join(root, name + '-'));
const bundle = join(stage, name);
const archive = join(stage, name + '.zip');
const bin = join(bundle, 'engine', 'bin');
const scripts = join(bundle, 'engine', 'scripts');

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.signal ?? result.status})`);
}

function packageZip() {
  const entries = ['extension', 'engine', 'install-host.bat', 'README-WINDOWS.txt'];
  const tools = [
    ['zip', ['-qr', archive, ...entries]],
    ...(process.platform === 'win32' ? [['powershell.exe', [
      '-NoProfile', '-Command', 'Compress-Archive -Path * -DestinationPath $env:LINKSWIFT_BUNDLE_ARCHIVE -ErrorAction Stop',
    ]]] : []),
    ['python3', ['-m', 'zipfile', '-c', archive, ...entries]],
  ];
  for (const [command, args] of tools) {
    try {
      run(command, args, { cwd: bundle, env: { ...process.env, LINKSWIFT_BUNDLE_ARCHIVE: archive } });
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

try {
  mkdirSync(bin, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  console.log('Cross-compiling linkswift-host.exe for windows/amd64');
  run('go', ['build', '-trimpath', '-o', join(bin, 'linkswift-host.exe'), './cmd/linkswift-host'], {
    cwd: engine,
    env: {
      ...process.env,
      GOCACHE: process.env.GOCACHE || join(root, '.cache', 'go-build'),
      GOOS: 'windows',
      GOARCH: 'amd64',
      CGO_ENABLED: '0',
    },
  });

  const npm = process.env.npm_execpath;
  if (npm) run(process.execPath, [npm, 'run', 'build:live'], { cwd: root });
  else if (process.platform === 'win32') run('cmd.exe', ['/d', '/c', 'npm run build:live'], { cwd: root });
  else run('npm', ['run', 'build:live'], { cwd: root });

  cpSync(join(root, 'packages', 'extension', 'dist-live'), join(bundle, 'extension'), { recursive: true });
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

  const zipped = packageZip();
  const output = join(root, name);
  const zipOutput = output + '.zip';
  rmSync(output, { recursive: true, force: true });
  renameSync(bundle, output);
  rmSync(zipOutput, { force: true });
  if (zipped) renameSync(archive, zipOutput);
  console.log(`Created ${name}/`);
  console.log(zipped ? `Created ${name}.zip` : 'ZIP skipped: zip, Compress-Archive and python3 were unavailable.');
} finally {
  rmSync(stage, { recursive: true, force: true });
}
