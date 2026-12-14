import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { handleRpc, isRpcPath } from '../../src/rpc-stubs.mjs';

async function rpc(path, method, body) {
  const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method, headers: body ? { 'content-type': 'application/json' } : {},
  });
  const response = {
    status: 0, headers: {}, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(value) { this.body = value; },
  };
  const records = [];
  await handleRpc(request, response, new URL(path, 'http://127.0.0.1'), records);
  return { ...response, records };
}

it('keeps the BitComet GET probe separate from task submission', async () => {
  const path = '/panel/task_add_httpftp';
  expect(isRpcPath(path)).toBe(true);
  expect(await rpc(path, 'GET')).toMatchObject({ status: 200, records: [{ method: 'GET', path }] });
  expect(await rpc(path, 'POST')).toMatchObject({ status: 405, headers: { allow: 'GET' } });
  expect(await rpc(path + '_result', 'GET')).toMatchObject({ status: 405, headers: { allow: 'POST' } });
});

const urls = ['https://fixture.test/one'];
const options = { out: 'one.bin', header: ['Referer: https://fixture.test/'] };
const aria = (method, params) => rpc('/jsonrpc', 'POST', { id: 42, jsonrpc: '2.0', method, params });

it('accepts the exporter payloads with or without an Aria2 token', async () => {
  for (const prefix of [[], ['token:fixture']]) {
    const version = await aria('aria2.getVersion', prefix);
    expect(JSON.parse(version.body)).toMatchObject({ id: 42, result: { version: '1.37.0' } });
    const added = await aria('aria2.addUri', [...prefix, urls, options]);
    expect(JSON.parse(added.body)).toMatchObject({ id: 42, result: expect.stringMatching(/^[a-f0-9]{16}$/) });
  }
});

it('validates the full RPC payload while retaining only a UTF-8 preview', async () => {
  const reply = await aria('aria2.addUri', [urls, { ...options, header: ['X-Test: ' + '文'.repeat(2000)] }]);
  expect(JSON.parse(reply.body)).toMatchObject({ id: 42, result: expect.any(String) });
  const [entry] = reply.records;
  expect(entry).toMatchObject({ truncated: true, body: null });
  expect(Buffer.byteLength(entry.raw)).toBeLessThanOrEqual(4096);
  expect(entry.raw).not.toContain('�');
});

it.each([
  ['aria2.getVersion', ['token:']],
  ['aria2.getVersion', ['fixture']],
  ['aria2.getVersion', ['token:fixture', []]],
  ['aria2.addUri', []],
  ['aria2.addUri', ['fixture', urls, options]],
  ['aria2.addUri', [[], options]],
  ['aria2.addUri', [['file:///one'], options]],
  ['aria2.addUri', [urls, null]],
  ['aria2.addUri', [urls, { ...options, header: [1] }]],
  ['aria2.addUri', [urls, { ...options, dir: [] }]],
  ['aria2.addUri', [urls, options, true]],
])('rejects invalid %s params %j with a correlated JSON-RPC error', async (method, params) => {
  const reply = await aria(method, params);
  expect(reply.status).toBe(200);
  expect(JSON.parse(reply.body)).toMatchObject({ jsonrpc: '2.0', id: 42, error: { code: -32602 } });
});
