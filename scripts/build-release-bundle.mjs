import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const targets = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64', 'windows-amd64'];

export function hostTarget(platform, arch) {
  return `${platform === 'win32' ? 'windows' : platform}-${arch === 'x64' ? 'amd64' : arch}`;
}

/** @param {string} value */
export function parseTarget(value) {
  if (!targets.includes(value)) {
    throw new Error(`Unsupported target "${value}". Choose ${targets.join(', ')}`);
  }
  const [os, arch] = value.split('-');
  return { target: value, os, arch, goTarget: `${os}/${arch}` };
}

export function planBundle(target, version, host) {
  const { os, goTarget } = parseTarget(target);
  if (typeof version !== 'string' || !/^\d+(\.\d+){0,3}$/.test(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
  const windows = os === 'windows';
  const name = `linkswift-next-${version}-${target}`;
  const binary = windows ? 'linkswift-host.exe' : 'linkswift-host';
  return {
    target, version, name, windows, goTarget,
    archive: name + (windows ? '.zip' : '.tar.gz'),
    // build.mjs puts native builds directly in bin and isolates cross builds by target.
    sourceBinary: target === host ? `engine/bin/${binary}` : `engine/bin/${target}/${binary}`,
    binary: `engine/bin/${binary}`,
    installers: windows ? ['install-host.bat', 'engine/scripts/install-host.ps1'] : ['engine/scripts/install-host.sh'],
  };
}

export function renderReadme(target) {
  const { os, arch } = parseTarget(target);
  const platform = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' }[os];
  const windows = os === 'windows';
  const instructions = windows ? [
    '3. 双击 install-host.bat，粘贴扩展 ID 并回车。默认合并已有授权。',
    '   也可在解压目录的命令提示符中运行 install-host.bat EXTENSION_ID -Browsers chrome,edge,brave。',
    '   请将 EXTENSION_ID 替换为刚复制的 ID。',
  ] : [
    '3. 在解压目录打开终端，将 EXTENSION_ID 替换为刚复制的 ID，然后运行以下命令。',
    '   chmod +x engine/bin/linkswift-host engine/scripts/install-host.sh',
    '   ./engine/scripts/install-host.sh --browser chrome EXTENSION_ID',
    '   可将 chrome 换成 chromium、edge、brave' + (os === 'darwin' ? '、ego（ego lite）' : '') + ' 或 all。',
    os === 'darwin' ? '   引擎将复制到 ~/Library/Application Support/LinkSwift/bin。'
      : '   引擎从解压目录中的 engine/bin 直接运行，请保留该目录。',
    '   合并已有授权时需要 Node.js。',
  ];
  return (windows ? '\uFEFF' : '') + [
    `LinkSwift Next · ${platform} ${arch} 快速安装`, '',
    '1. 将压缩包完整解压到固定目录。下载引擎已预编译。',
    '2. 打开浏览器的扩展管理页（chrome://extensions、edge://extensions 或 brave://extensions）。',
    '   开启开发者模式，点击“加载已解压的扩展程序”，选择 extension 文件夹并复制扩展 ID。',
    ...instructions,
    '4. 在 LinkSwift 中打开“安装下载引擎”，点击“重新检测连接”。',
    '   移动目录后请重新加载扩展，并用当前 ID 重新注册引擎。', '',
  ].join(windows ? '\r\n' : '\n');
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @param {Record<string, Buffer>} files */
export function createManifest(target, version, files) {
  const live = JSON.parse(files['extension/manifest.json'].toString('utf8'));
  if (live.version !== version) {
    throw new Error(`Version mismatch: package ${version}, live extension ${live.version}`);
  }
  return {
    version, target,
    sha256: Object.fromEntries(Object.keys(files).sort().map(path => [path, sha256(files[path])])),
  };
}

/** @param {ReturnType<typeof planBundle>} plan */
function collectFiles(plan) {
  const extension = join(root, 'packages/extension');
  const dist = join(extension, 'dist-live');
  /** @type {Record<string, Buffer>} */
  const files = { [plan.binary]: readFileSync(join(root, plan.sourceBinary)) };
  if (!files[plan.binary].length) throw new Error('Empty native host binary');
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error(`Unexpected extension entry: ${entry.name}`);
    const path = join(entry.parentPath, entry.name);
    files['extension/' + relative(dist, path).split(sep).join('/')] = readFileSync(path);
  }
  if (!files['extension/manifest.json']?.equals(readFileSync(join(extension, 'manifest/live.json')))) {
    throw new Error('Built extension manifest does not match the live profile');
  }
  for (const installer of plan.installers) {
    const script = readFileSync(join(root, 'engine/scripts', basename(installer)), 'utf8');
    files[installer] = Buffer.from(script.replace(/\r?\n/g, plan.windows ? '\r\n' : '\n'));
  }
  files['README.txt'] = Buffer.from(renderReadme(plan.target));
  const manifest = createManifest(plan.target, plan.version, files);
  files['bundle-manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  return files;
}

/** @param {ReturnType<typeof planBundle>} plan */
function packageBundle(plan, outDir) {
  const files = collectFiles(plan);
  mkdirSync(outDir, { recursive: true });
  const stage = mkdtempSync(join(outDir, '.bundle-'));
  const bundle = join(stage, plan.name);
  const output = join(outDir, plan.name);
  const previous = join(stage, 'previous');
  try {
    for (const [path, bytes] of Object.entries(files)) {
      const file = join(bundle, path);
      mkdirSync(dirname(file), { recursive: true });
      const executable = path === plan.binary || path.endsWith('.sh');
      writeFileSync(file, bytes, { mode: executable ? 0o755 : 0o644 });
    }
    /** @satisfies {import('node:child_process').ExecFileSyncOptions} */
    const options = { cwd: stage, stdio: 'inherit' };
    if (!plan.windows) {
      execFileSync('tar', ['-czf', plan.archive, plan.name], options);
    } else if (process.platform === 'win32') {
      // Windows ships bsdtar, which chooses ZIP from the suffix with -a.
      execFileSync('tar.exe', ['-acf', plan.archive, plan.name], options);
    } else {
      execFileSync('zip', ['-qr', plan.archive, plan.name], options);
    }

    if (existsSync(output)) renameSync(output, previous);
    try {
      renameSync(bundle, output);
      renameSync(join(stage, plan.archive), join(outDir, plan.archive));
    } catch (error) {
      if (!existsSync(bundle)) renameSync(output, bundle);
      if (existsSync(previous)) renameSync(previous, output);
      throw error;
    }
    rmSync(previous, { recursive: true, force: true });
    console.log(`Created ${join(outDir, plan.archive)}`);
  } finally {
    if (existsSync(previous)) console.error(`Previous bundle retained at ${previous}`);
    else rmSync(stage, { recursive: true, force: true });
  }
}

function main() {
  const { values } = parseArgs({ options: {
    target: { type: 'string' },
    'out-dir': { type: 'string', default: join(root, 'dist-release') },
    'skip-build': { type: 'boolean' },
  } });
  const host = hostTarget(process.platform, process.arch);
  const target = values.target ?? host;
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const extension = JSON.parse(readFileSync(join(root, 'packages/extension/package.json'), 'utf8'));
  if (version !== extension.version) throw new Error('Version mismatch between root and extension packages');
  const { goTarget } = parseTarget(target);
  let buildHost = host;
  if (!values['skip-build']) {
    const { GOHOSTOS, GOHOSTARCH } = JSON.parse(execFileSync('go', ['env', '-json', 'GOHOSTOS', 'GOHOSTARCH'], {
      cwd: join(root, 'engine'), encoding: 'utf8',
    }));
    buildHost = `${GOHOSTOS}-${GOHOSTARCH}`;
    execFileSync(process.execPath, ['engine/scripts/build.mjs', '--target=' + goTarget], { cwd: root, stdio: 'inherit' });
    execFileSync(process.execPath, ['scripts/build.mjs', 'live'], { cwd: join(root, 'packages/extension'), stdio: 'inherit' });
  }
  packageBundle(planBundle(target, version, buildHost), resolve(values['out-dir']));
}

if (import.meta.main) main();
