import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { sha256, sourceFingerprint, verifyGoHost } from '../engine/scripts/host-metadata.mjs';

export { sha256 };

const root = resolve(import.meta.dirname, '..');
export const targets = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64', 'windows-amd64'];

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
    '3. 双击 install-host.bat，自动识别扩展 ID 并注册引擎。',
  ] : [
    '3. 在解压目录打开终端，运行以下命令，自动识别扩展 ID 并注册引擎。',
    '   ./engine/scripts/install-host.sh',
  ];
  const options = windows ? [
    '引擎默认复制到 %LOCALAPPDATA%\\LinkSwift\\bin\\linkswift-host.exe。使用 -InPlace 可从解压目录运行。',
    '默认合并已有授权。可在命令提示符中指定 ID 和浏览器，或追加 -ReplaceOrigins 替换授权。',
    '  install-host.bat EXTENSION_ID -Browsers chrome,edge,brave',
  ] : [
    os === 'darwin' ? '引擎将复制到 ~/Library/Application Support/LinkSwift/bin/。'
      : '引擎从解压目录中的 engine/bin/ 直接运行，请保留该目录。',
    '自动识别使用 jq 或 Python 3。也可指定 ID 和浏览器（chrome、chromium、edge、brave、ego（ego lite）或 all）。',
    '默认合并已有授权（需 jq、Python 3 或 Node.js）。如需仅保留当前 ID，请加 --replace。',
    '  ./engine/scripts/install-host.sh --browser chrome EXTENSION_ID',
    '如遇执行权限错误，先运行 chmod +x engine/bin/linkswift-host engine/scripts/install-host.sh',
  ];
  return (windows ? '\uFEFF' : '') + [
    `LinkSwift Next · ${platform} ${arch} 快速安装`, '',
    '1. 完整解压到固定目录。包内含预编译引擎，无需安装 Go 或 Node.js。',
    '2. 打开 chrome://extensions、edge://extensions 或 brave://extensions，开启开发者模式。',
    '   点击“加载已解压的扩展程序”，选择包内的 extension/ 文件夹。',
    ...instructions,
    '   在 LinkSwift → 安装下载引擎 中点击“重新检测连接”。', '',
    '识别到多个 ID 时按编号选择。未找到时，按提示输入扩展管理页上的 32 位 ID。',
    '请保留 extension/ 目录。移动后请重新加载扩展并重新注册引擎。', '',
    ...options,
    '命令中的 EXTENSION_ID 请替换为实际扩展 ID。', '',
  ].join(windows ? '\r\n' : '\n');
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
  const exe = join(root, plan.sourceBinary);
  const { os, arch } = parseTarget(plan.target);
  verifyGoHost(exe, os, arch);
  const stamp = exe + '.build.json';
  if (!existsSync(stamp)) throw new Error('Missing native host build metadata. Rebuild without --skip-build.');
  const build = JSON.parse(readFileSync(stamp, 'utf8'));
  const bytes = readFileSync(exe);
  if (build.sha256 !== sha256(bytes) || build.sourceFingerprint !== sourceFingerprint(root)) {
    throw new Error('Stale or modified native host. Rebuild without --skip-build.');
  }
  /** @type {Record<string, Buffer>} */
  const files = { [plan.binary]: bytes };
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
  const manifest = { ...createManifest(plan.target, plan.version, files), sourceFingerprint: build.sourceFingerprint };
  files['bundle-manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  return { files, fingerprint: build.sourceFingerprint };
}

/** @param {ReturnType<typeof planBundle>} plan */
function packageBundle(plan, outDir) {
  const { files, fingerprint } = collectFiles(plan);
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

    if (sourceFingerprint(root) !== fingerprint) throw new Error('Host sources changed during packaging');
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
  const { GOHOSTOS, GOHOSTARCH } = JSON.parse(execFileSync('go', ['env', '-json', 'GOHOSTOS', 'GOHOSTARCH'], {
    cwd: join(root, 'engine'), encoding: 'utf8',
  }));
  const buildHost = `${GOHOSTOS}-${GOHOSTARCH}`;
  if (!values['skip-build']) {
    execFileSync(process.execPath, ['engine/scripts/build.mjs', '--target=' + goTarget], { cwd: root, stdio: 'inherit' });
    execFileSync(process.execPath, ['scripts/build.mjs', 'live'], { cwd: join(root, 'packages/extension'), stdio: 'inherit' });
  }
  packageBundle(planBundle(target, version, buildHost), resolve(values['out-dir']));
}

if (import.meta.main) main();
