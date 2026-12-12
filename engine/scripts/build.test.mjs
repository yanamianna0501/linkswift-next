import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('local and cross-compiled host output paths', async (t) => {
  const bin = fileURLToPath(new URL('../bin/', import.meta.url));
  const host = { GOHOSTOS: 'darwin', GOHOSTARCH: 'arm64' };
  let target;
  let output;
  t.mock.method(childProcess, 'execFileSync', () => JSON.stringify({ ...host, ...target }));
  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    assert.equal(command, 'go');
    output = args[args.indexOf('-o') + 1];
    return { status: 0 };
  });
  syncBuiltinESMExports();
  const exitCode = process.exitCode;
  try {
    for (const [GOOS, GOARCH, folder, filename] of [
      ['darwin', 'arm64', '', 'linkswift-host'],
      ['darwin', 'amd64', 'darwin-amd64', 'linkswift-host'],
      ['linux', 'amd64', 'linux-amd64', 'linkswift-host'],
      ['linux', 'arm64', 'linux-arm64', 'linkswift-host'],
      ['windows', 'amd64', 'windows-amd64', 'linkswift-host.exe'],
      ['windows', 'arm64', '', 'linkswift-host.exe'],
    ]) {
      if (GOOS === 'windows' && GOARCH === 'arm64') host.GOHOSTOS = 'windows';
      target = { GOOS, GOARCH };
      await import(`./build.mjs?target=${GOOS}-${GOARCH}`);
      assert.equal(output, join(bin, folder, filename));
    }
  } finally {
    process.exitCode = exitCode;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
