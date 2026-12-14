import { createHash } from 'node:crypto';

const blockSize = 64 * 1024;
const template = Buffer.alloc(blockSize);
let state = 0x12345678;
for (let index = 0; index < blockSize; index++) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  template[index] = state >>> 24;
}

const sizes = new Map([
  ['empty', ['空文件.bin', 0]],
  ['one', ['一字节.bin', 1]],
  ['tiny', ['fixture.txt', 1024]],
  ['unicode', ['课堂资料-示例.bin', 256 * 1024]],
  ['malicious', ['<img src=x onerror=window.__xss=1>', 3072]],
  ['multi', ['多分片.bin', 12 * 1024 * 1024 + 17]],
  ['large', ['大文件.bin', 24 * 1024 * 1024 + 33]],
  ['medium32', ['32MiB.bin', 32 * 1024 * 1024]],
  ['large512', ['512MiB.bin', 512 * 1024 * 1024]],
]);
export const fixtureIds = Object.freeze([...sizes.keys()]);
export const uiFixtureIds = Object.freeze(['unicode', 'large', 'malicious', 'empty', 'one', 'multi']);
const metadata = new Map();
// SHA-256 of all 8192 generated blocks. Verified against fileBytes in tests.
const largeDigest = 'b4c2ecb25351c3709a18f10af2f680da93682d68a68352496ad8fffde1f7edb3';

export function* fileBytes(start, end, changed = false) {
  for (let cursor = start; cursor < end;) {
    const offset = cursor % blockSize;
    const length = Math.min(blockSize - offset, end - cursor);
    const block = Buffer.allocUnsafe(length);
    template.copy(block, 0, offset, offset + length);
    // Only the first four bytes of each block encode its little-endian index.
    const index = Math.floor(cursor / blockSize);
    for (let i = 0; i < length && offset + i < 4; i++) block[i] = index >>> (8 * (offset + i));
    if (changed && cursor === 0) block[0] ^= 0xff;
    yield block;
    cursor += length;
  }
}

export function getFixture(id) {
  const entry = sizes.get(id);
  if (!entry) return null;
  const cached = metadata.get(id);
  if (cached) return cached;
  const [name, size] = entry;
  let sha256 = largeDigest;
  if (id !== 'large512') {
    const sha = createHash('sha256');
    for (const block of fileBytes(0, size)) sha.update(block);
    sha256 = sha.digest('hex');
  }
  const fixture = Object.freeze({ id, name, size: String(size), sha256 });
  metadata.set(id, fixture);
  return fixture;
}
