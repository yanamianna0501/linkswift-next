import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { globSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Include untracked inputs and paths so renames and deletions also invalidate builds.
export function sourceFingerprint(root, patterns = ['engine/go.*', 'engine/{cmd,internal}/**/*']) {
  const files = globSync(patterns, { cwd: root }).filter(path => statSync(join(root, path)).isFile());
  const hash = createHash('sha256');
  for (const path of files.map(path => path.split(sep).join('/')).sort()) {
    hash.update(path).update('\0').update(sha256(readFileSync(join(root, path))));
  }
  return hash.digest('hex');
}

export function verifyGoHost(exe, os, arch, env = process.env) {
  const metadata = execFileSync('go', ['version', '-m', exe], { env, encoding: 'utf8' })
    .split(/\r?\n/).map(line => line.trim());
  for (const field of [
    'path\tgithub.com/linkswift/linkswift-next/engine/cmd/linkswift-host',
    'build\t-buildmode=exe', 'build\t-trimpath=true', 'build\tCGO_ENABLED=0',
    'build\tGOOS=' + os, 'build\tGOARCH=' + arch,
    ...(arch === 'amd64' ? ['build\tGOAMD64=v1'] : []),
  ]) {
    if (!metadata.includes(field)) throw new Error(`Missing go version -m entry: ${field}`);
  }
}
