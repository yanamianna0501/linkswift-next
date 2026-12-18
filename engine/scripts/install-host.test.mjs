import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

for (const platform of ['Linux', 'Darwin']) {
  test(`${platform} merges two IDs per manifest, deduplicates, and replaces only on request`,
    { skip: process.platform === 'win32' }, t => {
      const root = mkdtempSync(join(tmpdir(), 'host grants '));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const bin = join(root, 'bin');
      const script = join(root, 'scripts/install-host.sh');
      mkdirSync(bin);
      mkdirSync(join(root, 'scripts'));
      copyFileSync(new URL('./install-host.sh', import.meta.url), script);
      writeFileSync(join(bin, 'linkswift-host'), '#!/bin/sh\n', { mode: 0o700 });
      writeFileSync(join(bin, 'uname'), `#!/bin/sh\necho ${platform}\n`, { mode: 0o700 });
      const install = (id, ...args) => execFileSync('bash', [script, ...args, id], {
        env: { ...process.env, PATH: bin + delimiter + process.env.PATH, HOME: root, CHROME_CONFIG_HOME: root },
        encoding: 'utf8', stdio: 'pipe',
      }).split('\n').filter(line => line.endsWith('org.linkswift.engine.json'));
      const a = 'lakgfcambkjdcmijdbbphbnjicfcgpfo';
      const b = 'b'.repeat(32);
      const check = (files, ids) => {
        for (const file of files) {
          assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).allowed_origins,
            ids.map(id => `chrome-extension://${id}/`), file);
        }
      };
      const files = install(a);
      assert.equal(files.length, platform === 'Linux' ? 4 : 5);
      install(b);
      install(a);
      check(files, [a, b]);
      for (const args of [['--browser', 'chrome'], ['--browser', 'chromium'], ['--user-data-dir', join(root, 'profile')]]) {
        const selected = install(a, '--replace', ...args);
        assert.equal(selected.length, 1);
        check(selected, [a]);
        install(b, ...args);
        check(selected, [a, b]);
        writeFileSync(selected[0], '{"allowed_origins":["*"]}');
        assert.throws(() => install(a, ...args), /Cannot preserve allowed_origins/);
        check(install(b, '--replace', ...args), [b]);
      }
      check(install(a, '--replace'), [a]);
    });
}
