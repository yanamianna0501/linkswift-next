import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createManifest, hostTarget, parseTarget, planBundle, renderReadme, sha256 } from './build-release-bundle.mjs';

const version = '1.2.3';
const targets = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64', 'windows-amd64'];

test('maps Node host names to supported Go targets and rejects unsupported input', () => {
  assert.equal(hostTarget('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(hostTarget('linux', 'x64'), 'linux-amd64');
  assert.equal(hostTarget('win32', 'x64'), 'windows-amd64');
  for (const target of targets) {
    assert.equal(parseTarget(target).goTarget, target.replace('-', '/'));
  }
  for (const target of ['', 'linux/amd64', 'win32-x64', 'windows-arm64', '../linux-amd64']) {
    assert.throws(() => parseTarget(target), /Unsupported target/);
  }
});

test('plans native and cross-build paths with the layout expected by each installer', () => {
  for (const target of targets) {
    const windows = target === 'windows-amd64';
    const binary = windows ? 'linkswift-host.exe' : 'linkswift-host';
    const plan = planBundle(target, version, target);
    assert.equal(plan.sourceBinary, `engine/bin/${binary}`);
    assert.equal(plan.binary, plan.sourceBinary);
    assert.deepEqual(plan.installers, windows
      ? ['install-host.bat', 'engine/scripts/install-host.ps1'] : ['engine/scripts/install-host.sh']);
    assert.equal(plan.archive, `linkswift-next-${version}-${target}${windows ? '.zip' : '.tar.gz'}`);
    const cross = planBundle(target, version, 'other');
    assert.equal(cross.sourceBinary, `engine/bin/${target}/${binary}`);
    assert.equal(cross.binary, plan.binary);
  }
  assert.throws(() => planBundle('linux-arm64', '../escape', 'linux-arm64'), /Invalid release version/);
});

test('hashes exact file bytes with stable paths and rejects inconsistent versions', () => {
  const files = {
    'extension/manifest.json': Buffer.from(JSON.stringify({ version })),
    'engine/bin/linkswift-host': Buffer.from('abc'),
  };
  const result = createManifest('linux-arm64', version, files);
  assert.deepEqual(result, {
    target: 'linux-arm64', version,
    sha256: {
      'engine/bin/linkswift-host': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      'extension/manifest.json': sha256(files['extension/manifest.json']),
    },
  });
  assert.deepEqual(Object.keys(result.sha256), ['engine/bin/linkswift-host', 'extension/manifest.json']);
  assert.throws(() => createManifest('linux-arm64', '1.2.4', files), /Version mismatch/);
});

test('quickstarts describe the bundled installer, browser selection and host location', () => {
  const mac = renderReadme('darwin-arm64');
  const linux = renderReadme('linux-amd64');
  const windows = renderReadme('windows-amd64');
  assert.match(mac, /macOS arm64/);
  assert.match(mac, /ego lite/);
  assert.match(linux, /Linux amd64/);
  assert.doesNotMatch(linux, /ego lite/);
  for (const unix of [mac, linux]) {
    assert.match(unix, /\.\/engine\/scripts\/install-host\.sh --browser chrome EXTENSION_ID/);
    assert.doesNotMatch(unix, /install-host\.bat/);
  }
  assert.match(windows, /Windows amd64/);
  assert.match(windows, /install-host\.bat .* -Browsers chrome,edge,brave/);
  assert.doesNotMatch(windows, /install-host\.sh/);
});

for (const target of ['linux-amd64', 'windows-amd64']) {
  test(`--skip-build packages and extracts ${target} using only staged inputs`, t => {
    const root = mkdtempSync(join(tmpdir(), 'linkswift release '));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const plan = planBundle(target, version, hostTarget(process.platform, process.arch));
    const write = (path, data) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), data);
    };
    const manifest = JSON.stringify({ version });
    write('package.json', manifest);
    write('packages/extension/package.json', manifest);
    write('packages/extension/manifest/live.json', manifest);
    write('packages/extension/dist-live/manifest.json', manifest);
    write('packages/extension/dist-live/assets/worker.js', 'worker');
    write(plan.sourceBinary, Buffer.from([0, 128, 255]));
    for (const file of ['install-host.sh', 'install-host.ps1', 'install-host.bat']) {
      write('engine/scripts/' + file, file + '\n');
    }
    const script = 'scripts/build-release-bundle.mjs';
    mkdirSync(join(root, 'scripts'));
    copyFileSync(new URL('./build-release-bundle.mjs', import.meta.url), join(root, script));
    const args = [script, '--skip-build', '--target=' + target, '--out-dir', 'release files'];
    execFileSync(process.execPath, args, { cwd: root });
    const archive = join(root, 'release files', plan.archive);
    if (plan.windows && process.platform !== 'win32') {
      execFileSync('unzip', ['-q', archive], { cwd: root });
    } else {
      execFileSync('tar', ['-xf', archive], { cwd: root });
    }
    const bundle = join(root, plan.name);
    const read = path => readFileSync(join(bundle, path));
    const actual = JSON.parse(read('bundle-manifest.json').toString());
    assert.equal(actual.target, target);
    assert.equal(actual.version, version);
    const paths = [plan.binary, ...plan.installers, 'extension/manifest.json', 'extension/assets/worker.js', 'README.txt'];
    assert.deepEqual(Object.keys(actual.sha256), paths.sort());
    for (const path of paths) assert.equal(actual.sha256[path], sha256(read(path)));
    assert.deepEqual(read(plan.binary), readFileSync(join(root, plan.sourceBinary)));
    if (!plan.windows && process.platform !== 'win32') {
      for (const path of [plan.binary, ...plan.installers]) assert.ok(statSync(join(bundle, path)).mode & 0o100);
    }

    const original = readFileSync(archive);
    write('packages/extension/dist-live/manifest.json', JSON.stringify({ version, key: 'classroom' }));
    assert.throws(() => execFileSync(process.execPath, args, { cwd: root, stdio: 'pipe' }), /live profile/);
    assert.deepEqual(readFileSync(archive), original);
  });
}
