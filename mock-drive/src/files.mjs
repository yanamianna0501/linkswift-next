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

export function* fileBytes(start, end, changed = false) {
  for (let cursor = start; cursor < end;) {
    const block = Buffer.from(template);
    const offset = cursor % blockSize;
    block.writeUInt32LE(Math.floor(cursor / blockSize));
    const length = Math.min(blockSize - offset, end - cursor);
    if (changed && cursor === start) block[offset] ^= 0xff;
    yield block.subarray(offset, offset + length);
    cursor += length;
  }
}

export function getFixture(id) {
  const entry = sizes.get(id);
  if (!entry) return null;
  const cached = metadata.get(id);
  if (cached) return cached;
  const [name, size] = entry;
  const sha = createHash('sha256');
  for (const block of fileBytes(0, size)) sha.update(block);
  const fixture = Object.freeze({ id, name, size: String(size), sha256: sha.digest('hex') });
  metadata.set(id, fixture);
  return fixture;
}
