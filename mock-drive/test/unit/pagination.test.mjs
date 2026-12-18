import { expect, it } from 'vitest';
import { startMockDrive } from '../../src/server.mjs';

it('holds only matching provider responses and releases the requested cursor once', async () => {
  const drive = await startMockDrive();
  const path = '/adrive/v3/file/list';
  const page = (marker) => fetch(drive.origin + '/replay/aliyun' + path, {
    method: 'POST',
    headers: { authorization: 'Bearer fixture-aliyun', 'x-canary': 'test', 'content-type': 'application/json' },
    body: JSON.stringify({ marker, drive_id: 'classroom', parent_file_id: 'folder' }),
  }).then(response => response.json());
  try {
    const gate = drive.holdPagination('aliyun', path, { marker: '1', parent_file_id: 'folder' });
    let delivered = false;
    const second = page('1').then(result => { delivered = true; return result; });
    await gate.reached;
    expect(await page('')).toMatchObject({ next_marker: '1' });
    expect(delivered).toBe(false);
    gate.release();
    expect(await second).toMatchObject({ next_marker: '', items: [{ file_id: 'subfolder' }] });
    expect(await page('1')).toMatchObject({ next_marker: '' });
    const next = drive.holdPagination('aliyun', path, { marker: '1' });
    gate.release();
    const pending = page('1').catch(() => undefined);
    await next.reached;
    await drive.close();
    await pending;
  } finally {
    await drive.close();
  }
});
