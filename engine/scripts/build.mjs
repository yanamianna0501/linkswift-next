import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sha256, sourceFingerprint } from './host-metadata.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const engine = join(root, 'engine');
// Native builds (including pretest:e2e) must always refresh the host binary.
const { values: { target } } = parseArgs({ options: { target: { type: 'string' } } });
const { GOHOSTOS, GOHOSTARCH } = JSON.parse(execFileSync(
  'go', ['env', '-json', 'GOHOSTOS', 'GOHOSTARCH'],
  { cwd: engine, encoding: 'utf8' },
));
const platform = target ?? `${GOHOSTOS}/${GOHOSTARCH}`;
if (!/^[a-z0-9]+\/[a-z0-9]+$/.test(platform)) throw new Error('Expected --target=GOOS/GOARCH');
const [GOOS, GOARCH] = platform.split('/');
const local = GOOS === GOHOSTOS && GOARCH === GOHOSTARCH;
const bin = join(engine, 'bin', local ? '' : `${GOOS}-${GOARCH}`);
mkdirSync(bin, { recursive: true });
const output = join(bin, GOOS === 'windows' ? 'linkswift-host.exe' : 'linkswift-host');
const fingerprint = sourceFingerprint(root);
const result = spawnSync('go', ['build', '-trimpath', '-o', output, './cmd/linkswift-host'], {
  cwd: engine,
  env: {
    ...process.env,
    GOOS, GOARCH, GOAMD64: 'v1', GOWORK: 'off',
    CGO_ENABLED: '0',
  },
  stdio: 'inherit',
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;

if (result.status === 0) {
  if (sourceFingerprint(root) !== fingerprint) throw new Error('Host sources changed during build');
  writeFileSync(output + '.build.json', JSON.stringify({
    sourceFingerprint: fingerprint, sha256: sha256(readFileSync(output)),
  }) + '\n');
}
