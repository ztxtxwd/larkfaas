import assert from 'node:assert/strict';
import test from 'node:test';
import { TtlSet } from '../src/utils/async.js';
import { Logger } from '../src/utils/log.js';
import { splitText, truncate } from '../src/utils/text.js';

test('TtlSet re-adding an expired key moves it to the tail so eviction drops the oldest-expiring key', () => {
  const realNow = Date.now;
  let now = 0;
  Date.now = () => now;
  try {
    const set = new TtlSet<string>(100, 10);
    set.add('a'); // exp 100
    now = 50;
    set.add('b'); // exp 150
    set.add('c'); // exp 150
    now = 101;
    // 'a' 已过期重新加入：应移到队尾（到期 201），而不是原地更新留在队首。
    assert.equal(set.add('a'), true);
    now = 102;
    for (const key of ['d', 'e', 'f', 'g', 'h', 'i', 'j']) set.add(key);
    assert.equal(set.size, 10);
    now = 109;
    set.add('k'); // 容量淘汰：应逐掉到期最早的 'b'，保留续期后的 'a'
    assert.equal(set.has('a'), true);
    assert.equal(set.has('b'), false);
    assert.equal(set.has('k'), true);
  } finally {
    Date.now = realNow;
  }
});

test('logger redacts camelCase secret field names', () => {
  const logger = new Logger('info');
  const originalWrite = process.stdout.write.bind(process.stdout);
  let output = '';
  process.stdout.write = ((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ) => {
    output += String(chunk);
    const cb = rest.find((item) => typeof item === 'function') as
      | ((err?: Error) => void)
      | undefined;
    cb?.();
    return true;
  }) as typeof process.stdout.write;
  try {
    logger.info('test', {
      apiKey: 'sk-1',
      appSecret: 's-2',
      refreshToken: 'r-3',
      secretKey: 'k-4',
      device_code: 'd-5',
      nested: { accessToken: 'a-6' },
      note: 'visible',
    });
  } finally {
    process.stdout.write = originalWrite;
  }
  const line = JSON.parse(output.trim()) as Record<string, unknown>;
  assert.equal(line.apiKey, '[redacted]');
  assert.equal(line.appSecret, '[redacted]');
  assert.equal(line.refreshToken, '[redacted]');
  assert.equal(line.secretKey, '[redacted]');
  assert.equal(line.device_code, '[redacted]');
  assert.deepEqual(line.nested, { accessToken: '[redacted]' });
  assert.equal(line.note, 'visible');
});

test('truncate never exceeds maxChars even when suffix is longer', () => {
  assert.equal(truncate('abcdef', 3, 'LONG'), 'LON');
  assert.equal(truncate('abcdef', 2), 'a…');
  assert.equal(truncate('abcdef', 0), '');
});

test('splitText terminates with non-positive maxChars', () => {
  assert.deepEqual(splitText('ab', 0), ['a', 'b']);
  assert.deepEqual(splitText('', 0), []);
});
