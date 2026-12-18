import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { startMockDrive } from '../../src/server.mjs';
import { FaultCapacityError, FaultScenarios } from '../../src/faults.mjs';

function setup(maxRuns = 2, maxEntries = 2) {
  let time = 0;
  const faults = new FaultScenarios({ maxRuns, maxEntries, idleMs: 100, now: () => time });
  /** @param {EventEmitter} [response] */
  function request(scenario, job = '', response, mode = 'transient-503', file = 'one', method = 'GET') {
    const url = new URL('/files/' + file, 'http://localhost');
    url.search = new URLSearchParams({ scenario, job }).toString();
    return faults.request(url, { method, headers: {} }, mode, response);
  }
  return { faults, request, advance(ms) { time += ms; } };
}

it('expires idle scenarios and individual jobs even while their scenario stays busy', () => {
  const { request, advance } = setup();
  expect(request('idle').outage).toBe(true);
  expect(request('busy', 'old').outage).toBe(true);
  advance(99);
  expect(request('busy', 'fresh').outage).toBe(true);
  advance(1);
  expect(request('idle').outage).toBe(true);
  expect(request('busy', 'fresh').outage).toBeUndefined();
  expect(request('busy', 'old').outage).toBe(true);
});

it('evicts the least recently used scenario and job independently', () => {
  const { request } = setup();
  for (const name of ['a', 'b']) expect(request(name).outage).toBe(true);
  expect(request('a').outage).toBeUndefined();
  expect(request('c').outage).toBe(true);
  expect(request('a').outage).toBeUndefined();
  expect(request('b').outage).toBe(true);
  for (const job of ['old', 'new']) expect(request('b', job).outage).toBe(true);
  expect(request('b', 'old').outage).toBeUndefined();
  expect(request('b', 'extra').outage).toBe(true);
  expect(request('b', 'old').outage).toBeUndefined();
  expect(request('b', 'new').outage).toBe(true);
});

it('protects all open streams and starts the idle interval at the final close', () => {
  const { request, advance } = setup(1, 1);
  const a = new EventEmitter();
  const b = new EventEmitter();
  expect(request('active', 'job').outage).toBe(true);
  request('active', 'job', a);
  request('active', 'job', b);
  advance(500);
  a.emit('close');
  expect(() => request('other')).toThrow(FaultCapacityError);
  expect(() => request('active', 'other')).toThrow(FaultCapacityError);
  b.emit('close');
  advance(99);
  expect(request('active', 'job').outage).toBeUndefined();
  expect(request('other').outage).toBe(true);
});

it('skips active entries when a newer idle entry is available', () => {
  const { request } = setup();
  const stream = new EventEmitter();
  request('a', 'one');
  request('a', 'one', stream);
  request('a', 'two');
  request('a', 'three');
  request('b');
  request('c');
  expect(request('a', 'one').outage).toBeUndefined();
  expect(request('a', 'two').outage).toBe(true);
  stream.emit('close');
});

it('pins retry deadlines and bounds spent origin faults', () => {
  const { faults, advance, request } = setup(1, 1);
  const limited = host => faults.request(new URL('http://' + host + '/files/one?scope=origin&scenario=a'),
    { method: 'GET', headers: {} }, 'rate-limited', undefined);
  expect(limited('localhost').retryAfter).toBe(1);
  advance(500);
  expect(() => request('other')).toThrow(FaultCapacityError);
  expect(limited('localhost').retryAfter).toBe(1);
  advance(500);
  expect(limited('localhost').retryAfter).toBeUndefined();
  expect(limited('example.org').retryAfter).toBe(1);
  advance(1000);
  expect(limited('localhost').retryAfter).toBe(1);
});

it('bounds changed resources and expired-ticket history, including within one scenario', () => {
  const { request, faults, advance } = setup(1, 1);
  const changed = (file, method) => request('a', '', undefined, 'etag-change', file, method).changed;
  const renew = key => faults.renewals('a', undefined)(key);
  expect(changed('one', 'GET')).toBe(true);
  expect(changed('tiny', 'GET')).toBe(true);
  expect(changed('one', 'HEAD')).toBe(false);
  expect(changed('tiny', 'HEAD')).toBe(true);
  expect(renew('first')).toBe(false);
  expect(renew('first')).toBe(true);
  expect(renew('second')).toBe(false);
  expect(renew('first')).toBe(false);
  advance(60);
  request('a');
  advance(40);
  expect(renew('first')).toBe(false);
  expect(changed('tiny', 'HEAD')).toBe(false);
});

it('rejects excess runs until a blocked HTTP transfer disconnects', async () => {
  const drive = await startMockDrive({ faultLimits: { maxRuns: 1 } });
  const controller = new AbortController();
  try {
    drive.setSlowPermits(0);
    const held = fetch(drive.origin + '/files/one?case=slow&scenario=busy', { signal: controller.signal })
      .then(response => response.arrayBuffer()).catch(error => error.name);
    await vi.waitFor(() => expect(drive.records.streams.active).toBe(1));
    const next = drive.origin + '/files/one?scenario=other';
    expect((await fetch(next)).status).toBe(503);
    controller.abort();
    expect(await held).toBe('AbortError');
    await vi.waitFor(() => expect(drive.records.streams.active).toBe(0));
    expect((await fetch(next)).status).toBe(200);
  } finally {
    controller.abort();
    await drive.close();
  }
});

it('rejects invalid limits', () => {
  for (const options of [{ idleMs: 0 }, { maxRuns: Infinity }, { maxEntries: 1.5 }]) {
    expect(() => new FaultScenarios(options)).toThrow(RangeError);
  }
});
