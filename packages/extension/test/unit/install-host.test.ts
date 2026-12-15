import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import classroom from '../../manifest/classroom.json';

const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
const manifest = 'org.linkswift.engine.json';
const installer = new URL('../../../../engine/scripts/install-host.sh', import.meta.url);

it.skipIf(process.platform === 'win32').each(['Darwin', 'Linux'])('registers the native host on %s', (platform) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'linkswift-host-'));
  try {
    const home = join(root, 'test home');
    const engine = join(home, 'Documents', 'engine');
    const script = join(engine, 'scripts', 'install-host.sh');
    const binary = join(engine, 'bin', 'linkswift-host');
    const commands = join(root, 'commands');
    const xattrLog = join(root, 'xattr.log');
    for (const directory of [dirname(script), dirname(binary), commands]) mkdirSync(directory, { recursive: true });
    copyFileSync(installer, script);
    writeFileSync(binary, '#!/bin/sh\n# original\n', { mode: 0o700 });
    writeFileSync(join(commands, 'uname'), `#!/bin/sh\nprintf '%s\\n' ${platform}\n`, { mode: 0o700 });
    writeFileSync(join(commands, 'xattr'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$LINKSWIFT_XATTR_LOG"\nexit 1\n', {
      mode: 0o700,
    });
    const profile = join(root, 'browser "profile"');
    const registerId = (id: string, ...args: string[]) => execFileSync('bash', [script, ...args, id], {
      env: {
        ...process.env, HOME: home, PATH: commands + delimiter + process.env.PATH,
        CHROME_CONFIG_HOME: join(root, 'browser config'), LINKSWIFT_XATTR_LOG: xattrLog,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    const register = (...args: string[]) => registerId(extensionId, ...args);
    const profileManifest = join(profile, 'NativeMessagingHosts', manifest);
    const support = join(home, 'Library', 'Application Support');
    const expectedPath = platform === 'Darwin' ? join(support, 'LinkSwift', 'bin', 'linkswift-host') : binary;
    expect(register('--user-data-dir', profile)).toBe(profileManifest + '\n');
    expect(JSON.parse(readFileSync(profileManifest, 'utf8'))).toEqual({
      name: 'org.linkswift.engine', description: 'LinkSwift download engine', path: expectedPath,
      type: 'stdio', allowed_origins: [`chrome-extension://${extensionId}/`],
    });

    const chromeManifestDir = platform === 'Darwin' ? join(support, 'Google', 'Chrome') : join(root, 'browser config', 'google-chrome');
    const chromeManifest = join(chromeManifestDir, 'NativeMessagingHosts', manifest);
    const original = statSync(expectedPath);
    writeFileSync(binary, '#!/bin/sh\n# rebuilt\n');
    expect(register('--browser', 'chrome')).toBe(chromeManifest + '\n');
    expect(readFileSync(chromeManifest, 'utf8')).toBe(readFileSync(profileManifest, 'utf8'));
    expect(readFileSync(expectedPath, 'utf8')).toBe('#!/bin/sh\n# rebuilt\n');

    if (platform === 'Darwin') {
      expect(statSync(expectedPath).ino).not.toBe(original.ino);
      expect(statSync(expectedPath).mode & 0o777).toBe(0o755);
      expect(readdirSync(dirname(expectedPath))).toEqual(['linkswift-host']);
      const xattrArgs = readFileSync(xattrLog, 'utf8').trimEnd().split('\n');
      expect(xattrArgs).toHaveLength(6);
      for (const offset of [0, 3]) {
        expect(xattrArgs.slice(offset, offset + 2)).toEqual(['-d', 'com.apple.quarantine']);
        expect(xattrArgs[offset + 2]).toMatch(/\/LinkSwift\/bin\/\.linkswift-host\.[^/]+$/);
      }
    }

    const config = platform === 'Darwin' ? support : join(root, 'browser config');
    const edge = platform === 'Darwin' ? 'Microsoft Edge' : 'microsoft-edge';
    const browsers = [
      ['edge', join(config, edge, 'NativeMessagingHosts', manifest)],
      ['brave', join(config, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', manifest)],
    ];
    const classroomId = createHash('sha256').update(Buffer.from(classroom.key, 'base64'))
      .digest('hex').slice(0, 32).replace(/./g, (hex) => String.fromCharCode(97 + parseInt(hex, 16)));
    const origins = (file: string) => JSON.parse(readFileSync(file, 'utf8')).allowed_origins;
    const liveOrigin = `chrome-extension://${extensionId}/`;
    const classroomOrigin = `chrome-extension://${classroomId}/`;
    for (const [browser, file] of browsers) {
      expect(register('--browser', browser)).toBe(file + '\n');
      expect(readFileSync(file, 'utf8')).toBe(readFileSync(profileManifest, 'utf8'));
      expect(registerId(classroomId, '--browser', browser)).toBe(file + '\n');
      expect(origins(file)).toEqual([liveOrigin, classroomOrigin]);
    }

    if (platform === 'Darwin') {
      const egoManifest = join(support, 'Citro Labs', 'ego lite', 'NativeMessagingHosts', manifest);
      for (const browser of ['ego', 'all']) {
        const hint = registerId(classroomId, '--browser', browser);
        expect(hint).toContain('/packages/extension/dist-classroom\n');
        expect(origins(chromeManifest)).toEqual([liveOrigin, classroomOrigin]);
        expect(origins(egoManifest)).toEqual([classroomOrigin]);
      }
      expect(register('--browser', 'ego')).toContain('/packages/extension/dist-live\n');
      expect(origins(chromeManifest)).toEqual([liveOrigin, classroomOrigin]);
      expect(origins(egoManifest)).toEqual([classroomOrigin, liveOrigin]);
    }

    const all = register().split('\n');
    for (const [, file] of browsers) {
      expect(all).toContain(file);
      expect(origins(file)).toEqual([liveOrigin, classroomOrigin]);
    }

    if (platform === 'Darwin') {
      for (const invalid of ['{', '{"allowed_origins":["*"]}']) {
        writeFileSync(chromeManifest, invalid);
        expect(() => register('--browser', 'ego')).toThrow(/Cannot preserve allowed_origins/);
        expect(readFileSync(chromeManifest, 'utf8')).toBe(invalid);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
