import { describe, expect, it } from 'vitest';
import root from '../../../../package.json';
import extension from '../../package.json';
import classroom from '../../manifest/classroom.json';
import live from '../../manifest/live.json';
import { liveApis, livePages } from '../../src/shared/routes';

describe('MV3 permission profiles', () => {
  it('keeps the extension and both manifests on the root release version', () => {
    expect(root.version).toBeTruthy();
    for (const profile of [extension, classroom, live]) expect(profile.version).toBe(root.version);
  });

  it('requires only loopback origins for the classroom build', () => {
    expect(classroom.manifest_version).toBe(3);
    expect(classroom.host_permissions).toEqual(['http://127.0.0.1/*']);
    expect(classroom.content_scripts[0].matches).toEqual(classroom.host_permissions);
    expect(classroom.permissions).toEqual(expect.arrayContaining(['nativeMessaging', 'cookies', 'storage', 'sidePanel', 'scripting']));
    expect(classroom.key).toMatch(/^[A-Za-z0-9+/=]+$/);
  });

  it('matches the exact live page and API hosts without remote assets or broad grants', () => {
    const hosts = [...Object.values(livePages).flat(), ...Object.values(liveApis).flat(), 'openapi.baidu.com'];
    expect(new Set(live.host_permissions)).toEqual(new Set(hosts.map((host) => `https://${host}/*`)));
    expect(live.content_scripts.flatMap((script) => script.matches).every((origin) =>
      /^https:\/\/[a-z0-9.-]+\//.test(origin))).toBe(true);
    expect(live.optional_host_permissions).toEqual(['http://127.0.0.1/*', 'http://*/*', 'https://*/*']);
    expect(classroom).not.toHaveProperty('optional_host_permissions');
    for (const manifest of [classroom, live]) {
      expect(manifest.permissions).toEqual([
        'nativeMessaging', 'downloads', 'clipboardWrite', 'cookies', 'storage', 'sidePanel', 'scripting',
        'declarativeNetRequestWithHostAccess',
      ]);
      expect(manifest.optional_permissions).toEqual(['notifications']);
      expect(manifest.background.service_worker).toBe('worker.js');
      expect(manifest.action.default_popup).toBe('popup.html');
      expect(manifest.side_panel.default_path).toBe('sidepanel.html');
      expect(JSON.stringify(manifest)).not.toMatch(/<all_urls>|unpkg|unsafe-eval/);
    }
  });
});
