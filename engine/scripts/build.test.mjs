import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('pins the native host despite inherited Go targets and isolates explicit cross builds', async (t) => {
  const bin = fileURLToPath(new URL('../bin/', import.meta.url));
  const host = { GOHOSTOS: 'darwin', GOHOSTARCH: 'arm64' };
  const inherited = { GOOS: 'windows', GOARCH: 'amd64' };
  const build = (key) => import(`./build.mjs?target=${key}`);
  let actual;
  t.mock.method(childProcess, 'execFileSync', () => JSON.stringify({ ...host, ...inherited }));
  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(fs, 'globSync', () => []);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, options) =>
    path === actual?.output ? Buffer.from('host') : read(path, options));
  t.mock.method(fs, 'writeFileSync', (path, data) => {
    assert.equal(path, actual.output + '.build.json');
    assert.match(JSON.parse(data).sha256, /^[0-9a-f]{64}$/);
  });
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    const { GOOS, GOARCH, CGO_ENABLED } = options.env;
    assert.equal(command, 'go');
    actual = { GOOS, GOARCH, CGO_ENABLED, output: args[args.indexOf('-o') + 1] };
    return { status: 0 };
  });
  syncBuiltinESMExports();
  const exitCode = process.exitCode;
  const { argv, env: originalEnv } = process;
  try {
    process.env = { ...originalEnv, ...inherited };
    for (const [GOOS, GOARCH, folder, filename] of [
      ['darwin', 'arm64', '', 'linkswift-host'],
      ['darwin', 'amd64', 'darwin-amd64', 'linkswift-host'],
      ['linux', 'amd64', 'linux-amd64', 'linkswift-host'],
      ['linux', 'arm64', 'linux-arm64', 'linkswift-host'],
      ['windows', 'amd64', 'windows-amd64', 'linkswift-host.exe'],
      ['windows', 'arm64', '', 'linkswift-host.exe'],
    ]) {
      if (GOOS === 'windows' && GOARCH === 'arm64') host.GOHOSTOS = 'windows';
      // Release bundles always pass an explicit target, even on a matching host.
      const target = [`--target=${GOOS}/${GOARCH}`];
      for (const args of folder ? [target] : [[], target]) {
        process.argv = [...argv.slice(0, 2), ...args];
        await build(`${GOOS}-${GOARCH}-${args.length}`);
        assert.deepEqual(actual, { GOOS, GOARCH, CGO_ENABLED: '0', output: join(bin, folder, filename) });
      }
    }
    process.argv = [...argv.slice(0, 2), '--target=../escape'];
    await assert.rejects(build('invalid'), /Expected --target/);
  } finally {
    process.env = originalEnv;
    process.argv = argv;
    process.exitCode = exitCode;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
