import { expect, it } from 'vitest';
import { startMockDrive } from '../../src/server.mjs';

it('keeps probe and transfer outages independent of the mirror', async () => {
  const drive = await startMockDrive();
  try {
    const probe = { headers: { Range: 'bytes=0-0' } };
    const url = drive.origin + '/files/tiny?outage=';
    for (const stage of ['probe', 'transfer']) {
      for (const { request, status } of [
        { request: probe, status: stage === 'probe' ? 503 : 206 },
        { request: {}, status: stage === 'transfer' ? 503 : 200 },
      ]) {
        const response = await fetch(url + stage, request);
        expect(response.status).toBe(status);
        await response.arrayBuffer();
      }
    }
    const mirror = await fetch(drive.crossOrigin + '/files/tiny', probe);
    expect(mirror.status).toBe(206);
    expect((await mirror.arrayBuffer()).byteLength).toBe(1);
  } finally {
    await drive.close();
  }
});
