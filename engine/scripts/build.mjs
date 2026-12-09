import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const engine = join(root, 'engine');
const cache = join(root, '.cache');
const target = process.env.GOOS || (process.platform === 'win32' ? 'windows' : process.platform);
const bin = join(engine, 'bin');
mkdirSync(bin, { recursive: true });

const output = join(bin, target === 'windows' ? 'linkswift-host.exe' : 'linkswift-host');
const result = spawnSync('go', ['build', '-trimpath', '-o', output, './cmd/linkswift-host'], {
  cwd: engine,
  env: {
    ...process.env,
    GOCACHE: join(cache, 'go-build'),
    GOPATH: join(cache, 'gopath'),
    GOMODCACHE: join(cache, 'gomod'),
    CGO_ENABLED: '0',
  },
  stdio: 'inherit',
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
