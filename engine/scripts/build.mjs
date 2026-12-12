import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const engine = join(root, 'engine');
const cache = join(root, '.cache');
// Use Go's actual target (including go env -w and GOARCH defaults).
const { GOOS, GOARCH, GOHOSTOS, GOHOSTARCH } = JSON.parse(execFileSync(
  'go', ['env', '-json', 'GOOS', 'GOARCH', 'GOHOSTOS', 'GOHOSTARCH'],
  { cwd: engine, encoding: 'utf8' },
));
if (![GOOS, GOARCH].every(value => /^[a-z0-9]+$/.test(value))) throw new Error('Invalid Go target');
const local = GOOS === GOHOSTOS && GOARCH === GOHOSTARCH;
const bin = join(engine, 'bin', local ? '' : `${GOOS}-${GOARCH}`);
mkdirSync(bin, { recursive: true });
const output = join(bin, GOOS === 'windows' ? 'linkswift-host.exe' : 'linkswift-host');
const result = spawnSync('go', ['build', '-trimpath', '-o', output, './cmd/linkswift-host'], {
  cwd: engine,
  env: {
    ...process.env,
    GOCACHE: process.env.GOCACHE || join(cache, 'go-build'),
    GOPATH: process.env.GOPATH || join(cache, 'gopath'),
    GOMODCACHE: process.env.GOMODCACHE || join(cache, 'gomod'),
    CGO_ENABLED: '0',
  },
  stdio: 'inherit',
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
