import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createManifest, hostTarget, parseTarget, planBundle, renderReadme, sha256, targets } from './build-release-bundle.mjs';

const version = '1.2.3';

test('release matrix covers every supported target exactly once', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const matrix = /matrix:\s*target:\s*(\[.*\])/.exec(workflow);
  assert.ok(matrix);
  assert.deepEqual(JSON.parse(matrix[1]).sort(), [...targets].sort());
});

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
  for (const readme of [mac, linux, windows]) {
    assert.deepEqual(readme.match(/^\d\./gm), ['1.', '2.', '3.']);
    assert.match(readme, /加载已解压的扩展程序.*extension\//);
    assert.match(readme, /自动识别扩展 ID/);
    assert.match(readme, /多个 ID.*编号.*未找到.*输入/);
    assert.doesNotMatch(readme, /复制扩展 ID|粘贴扩展 ID/);
  }
  assert.match(mac, /Application Support\/LinkSwift\/bin/);
  assert.match(linux, /engine\/bin/);
  for (const unix of [mac, linux]) {
    assert.match(unix, /默认合并已有授权.*--replace/);
    assert.match(unix, /\.\/engine\/scripts\/install-host\.sh --browser chrome EXTENSION_ID/);
    assert.match(unix, /^ {3}\.\/engine\/scripts\/install-host\.sh$/m);
    assert.doesNotMatch(unix, /install-host\.bat/);
  }
  assert.match(windows, /^\uFEFFLinkSwift Next · Windows amd64/);
  assert.match(windows, /3\. 双击 install-host\.bat，自动识别扩展 ID/);
  assert.match(windows, /%LOCALAPPDATA%\\LinkSwift\\bin\\linkswift-host\.exe.*-InPlace/);
  assert.doesNotMatch(windows, /(?<!\r)\n/);
  assert.match(windows, /install-host\.bat .* -Browsers chrome,edge,brave/);
  assert.doesNotMatch(windows, /install-host\.sh/);
});

test('both quick starts link to Releases and name every published archive', () => {
  for (const [file, placeholder] of [['README.md', '<版本>'], ['README.en.md', '<version>']]) {
    const doc = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    const quickStart = doc.split(/^## /m)[1];
    assert.match(quickStart, /github\.com\/yanamianna0501\/linkswift-next\/releases\/latest/);
    assert.doesNotMatch(doc, /dist-windows-bundle\.zip/);
    for (const target of targets) {
      const { archive } = planBundle(target, version, target);
      assert.ok(quickStart.includes(archive.replace(version, placeholder)), file + ': ' + target);
    }
  }
});

for (const target of ['linux-amd64', 'windows-amd64']) {
  test(`--skip-build packages and extracts ${target} using only staged inputs`, async t => {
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
    write('engine/go.mod', 'module github.com/linkswift/linkswift-next/engine\n\ngo 1.24.0\n');
    const main = 'engine/cmd/linkswift-host/main.go';
    write(main, 'package main\nfunc main() {}\n');
    for (const file of ['install-host.sh', 'install-host.ps1', 'install-host.bat']) {
      write('engine/scripts/' + file, readFileSync(new URL('../engine/scripts/' + file, import.meta.url)));
    }
    const script = 'scripts/build-release-bundle.mjs';
    mkdirSync(join(root, 'scripts'));
    copyFileSync(new URL('./build-release-bundle.mjs', import.meta.url), join(root, script));
    for (const file of ['build.mjs', 'host-metadata.mjs']) {
      copyFileSync(new URL('../engine/scripts/' + file, import.meta.url), join(root, 'engine/scripts', file));
    }
    execFileSync(process.execPath, ['engine/scripts/build.mjs', '--target=' + plan.goTarget], { cwd: root });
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
    assert.equal(read('README.txt').toString(), renderReadme(target));
    if (plan.windows) {
      const wrapper = read('install-host.bat').toString();
      assert.match(wrapper, /powershell\.exe .* -File "%INSTALLER%" %\*/);
      assert.doesNotMatch(wrapper, /set \/p/i);
    } else if (process.platform !== 'win32') {
      execFileSync('bash', ['-n', join(bundle, 'engine/scripts/install-host.sh')]);
    }
    assert.equal(actual.target, target);
    assert.equal(actual.version, version);
    assert.match(actual.sourceFingerprint, /^[0-9a-f]{64}$/);
    const paths = [plan.binary, ...plan.installers, 'extension/manifest.json', 'extension/assets/worker.js', 'README.txt'];
    assert.deepEqual(Object.keys(actual.sha256), paths.sort());
    for (const path of paths) assert.equal(actual.sha256[path], sha256(read(path)));
    assert.deepEqual(read(plan.binary), readFileSync(join(root, plan.sourceBinary)));
    if (!plan.windows && process.platform !== 'win32') {
      for (const path of [plan.binary, ...plan.installers]) assert.ok(statSync(join(bundle, path)).mode & 0o100);
    }

    const original = readFileSync(archive);
    const run = () => execFileSync(process.execPath, args, { cwd: root, stdio: 'pipe' });
    const exe = join(root, plan.sourceBinary);
    const bytes = readFileSync(exe);
    await t.test('rejects missing metadata and modified binary bytes', () => {
      const stamp = exe + '.build.json';
      const metadata = readFileSync(stamp);
      rmSync(stamp);
      assert.throws(run, /Missing native host build metadata/);
      writeFileSync(stamp, metadata);
      write(plan.sourceBinary, Buffer.concat([bytes, Buffer.from('modified')]));
      assert.throws(run, /Stale or modified native host/);
      write(plan.sourceBinary, bytes);
    });
    await t.test('rejects stale binaries after a source edit', () => {
      const source = readFileSync(join(root, main));
      write(main, 'package main\nfunc main() { println(123) }\n');
      assert.throws(run, /Stale or modified native host/);
      write(main, source);
    });
    if (target === 'linux-amd64') {
      await t.test('rejects a different architecture, OS or main entrypoint', () => {
        const compile = (os, arch, entry) => execFileSync('go', ['build', '-trimpath', '-o', exe, entry], {
          cwd: join(root, 'engine'), env: { ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: '0' },
        });
        compile('linux', 'arm64', './cmd/linkswift-host');
        assert.throws(run, /GOARCH=amd64/);
        compile('windows', 'amd64', './cmd/linkswift-host');
        assert.throws(run, /GOOS=linux/);
        compile('linux', 'amd64', './cmd/linkswift-host/main.go');
        assert.throws(run, /path\s+github.com\/linkswift/);
        write(plan.sourceBinary, bytes);
      });
    }
    write('packages/extension/dist-live/manifest.json', JSON.stringify({ version, key: 'classroom' }));
    assert.throws(run, /live profile/);
    assert.deepEqual(readFileSync(archive), original);
  });
}

for (const [platform, parser] of [['Darwin', 'jq'], ['Linux', 'python3']]) {
  test(`${platform} installer detects, deduplicates, selects and validates IDs with ${parser}`,
    { skip: process.platform === 'win32' }, t => {
      const command = name => execFileSync('sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' }).trim();
      if (spawnSync(parser, ['--version']).error) return t.skip(`${parser} unavailable`);
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'linkswift 测试 ')));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const write = (path, contents) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents, { mode: 0o700 });
      };
      const bin = join(root, 'commands');
      write(join(bin, 'uname'), '#!/bin/sh\necho ' + platform);
      for (const tool of [parser, 'dirname', 'sort', 'mkdir', 'cp', 'mv', 'chmod', 'mktemp', 'cat', 'rm']) {
        symlinkSync(command(tool), join(bin, tool));
      }
      const script = join(root, 'engine/scripts/install-host.sh');
      write(script, readFileSync(new URL('../engine/scripts/install-host.sh', import.meta.url)));
      write(join(root, 'engine/bin/linkswift-host'), '#!/bin/sh\nexit 1');
      const extension = join(root, 'extension');
      write(join(extension, 'manifest.json'), '{}');
      const config = join(root, platform === 'Darwin' ? 'Library/Application Support' : '.config');
      const chrome = join(config, platform === 'Darwin' ? 'Google/Chrome' : 'google-chrome');
      const brave = join(config, 'BraveSoftware/Brave-Browser');
      const ego = join(config, 'Citro Labs/ego lite');
      const run = (args, input = '', status = 0) => {
        const result = spawnSync(command('bash'), [script, ...args], {
          encoding: 'utf8', input, env: { HOME: root, PATH: bin, XDG_CONFIG_HOME: config },
        });
        assert.equal(result.status, status, String(result.error ?? result.stderr));
        return result.stderr;
      };
      const origins = dir => JSON.parse(readFileSync(join(dir, 'NativeMessagingHosts/org.linkswift.engine.json'), 'utf8')).allowed_origins;
      const first = 'a'.repeat(32);
      const second = 'p'.repeat(32);
      const origin = id => 'chrome-extension://' + id + '/';
      const prefs = settings => JSON.stringify({ extensions: { settings } });
      const named = { manifest: { name: 'LinkSwift Next' } };
      const onlyChrome = ['--browser', 'chrome'];
      write(join(chrome, 'Default/Preferences'), '{');
      write(join(chrome, 'Profile 2/Secure Preferences'), prefs({
        [first]: { location: 4, path: extension },
        [second]: { manifest: { name: 'LinkSwift Helper' } },
        ['b'.repeat(32)]: { ...named, location: 1 },
        ['c'.repeat(32)]: { path: extension + '-other' },
        ['z'.repeat(32)]: named,
        [first.toUpperCase()]: named,
      }));
      assert.match(run(onlyChrome), /Detected LinkSwift/);
      assert.deepEqual(origins(chrome), [origin(first)]);
      write(join(brave, 'Default/Preferences'), prefs({ [first]: named }));
      assert.match(run([]), /Detected LinkSwift/);
      write(join(ego, 'Profile 1/Preferences'), prefs({ [second]: { manifest: { name: 'LinkSwift' } } }));
      assert.match(run([], '3\n', 2), /Invalid selection/);
      assert.deepEqual(origins(chrome), [origin(first)]);
      const choices = run([], '2\n');
      assert.ok(choices.includes('1. ' + first) && choices.includes('2. ' + second));
      assert.match(choices, /ego lite\/Profile 1/);
      assert.deepEqual(origins(brave), [origin(first), origin(second)]);
      assert.match(run(onlyChrome), /Detected LinkSwift/);
      assert.equal(run([...onlyChrome, second]), '');
      assert.deepEqual(origins(chrome), [origin(first), origin(second)]);
      assert.equal(run([...onlyChrome, '--replace', second]), '');
      assert.deepEqual(origins(chrome), [origin(second)]);
      const custom = ['--user-data-dir', join(root, 'custom')];
      assert.match(run(custom, first + '\n'), /No LinkSwift/);
      assert.match(run(custom, 'invalid\n', 2), /32 lowercase/);
      assert.deepEqual(origins(custom[1]), [origin(first)]);
      write(join(custom[1], 'Default/Preferences'), prefs({ [second]: named }));
      assert.match(run(custom), /Detected LinkSwift/);
      assert.deepEqual(origins(custom[1]), [origin(first), origin(second)]);
      assert.match(run(['--replace', ...custom]), /Detected LinkSwift/);
      assert.deepEqual(origins(custom[1]), [origin(second)]);
    });
}
