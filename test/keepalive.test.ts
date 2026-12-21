import assert from 'node:assert/strict';
import test from 'node:test';
import { Keepalive } from '../src/utils/keepalive.js';
import { Logger } from '../src/utils/log.js';
import { sleep } from '../src/utils/async.js';

const silent = new Logger('error');

test('keepalive pings only while active and stops cleanly', async () => {
  let active = false;
  let pings = 0;
  const keepalive = new Keepalive({
    url: 'https://bot.example.com/healthz',
    intervalMs: 10,
    isActive: () => active,
    logger: silent,
    fetchImpl: (async () => {
      pings += 1;
      return new Response('ok', { status: 200 });
    }) as typeof fetch,
  });
  keepalive.start();
  await sleep(40);
  assert.equal(pings, 0);
  active = true;
  await sleep(80);
  keepalive.stop();
  const count = pings;
  assert.ok(count >= 1, `expected keepalive pings, got ${count}`);
  await sleep(30);
  assert.equal(pings, count);
});

test('keepalive ping handles non-2xx and network errors', async () => {
  const bad = new Keepalive({
    url: 'https://bot.example.com/healthz',
    isActive: () => true,
    logger: silent,
    fetchImpl: (async () => new Response('no', { status: 503 })) as typeof fetch,
  });
  assert.equal(await bad.ping(), false);
  const failing = new Keepalive({
    url: 'https://bot.example.com/healthz',
    isActive: () => true,
    logger: silent,
    fetchImpl: (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof fetch,
  });
  assert.equal(await failing.ping(), false);
});
