import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  fetchPinned,
  isPrivateAddress,
  validatePublicUrl,
} from '../src/utils/http.js';

const denied = (host: string) => `拒绝内网地址：${host}`;

test('isPrivateAddress catches IPv6 encodings of private IPv4 and special ranges', () => {
  const blocked = [
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:0:169.254.169.254',
    '::ffff:0:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::169.254.169.254',
    '2002:7f00:1::1',
    '2001::1',
    '2001:db8::1',
    '3ffe::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    '100::1',
    '169.254.169.254',
    '127.0.0.1',
    '10.0.0.5',
    '192.168.1.1',
    '172.16.0.1',
  ];
  for (const address of blocked) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  const allowed = [
    '::ffff:8.8.8.8',
    '2002:808:808::1', // 6to4 内嵌公网 8.8.8.8
    '2606:4700:4700::1111',
    '93.184.216.34',
    '8.8.8.8',
  ];
  for (const address of allowed) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test('validatePublicUrl rejects encoded private IPv6 literal hosts', async () => {
  for (const raw of [
    'http://[::ffff:0:169.254.169.254]/latest/meta-data/',
    'http://[::127.0.0.1]/admin',
    'http://[fec0::1]/',
    'http://[2002:7f00:1::]/',
  ]) {
    await assert.rejects(validatePublicUrl(new URL(raw), false, denied), /拒绝内网地址/, raw);
  }
});

test('fetchPinned connects to the validated address and refuses private targets', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'x-test': 'yes' });
    res.end(`path=${req.url} host=${req.headers.host}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = {
      timeoutMs: 5_000,
      maxBytes: 1024 * 1024,
      allowPrivate: true,
      deniedMessage: denied,
      timeoutMessage: '超时',
      tooLargeMessage: (limit: number) => `过大>${limit}`,
      failurePrefix: '下载失败',
    };
    const response = await fetchPinned(
      new URL(`http://127.0.0.1:${address.port}/x?y=1`),
      base,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-test'), 'yes');
    assert.match(await response.text(), /path=\/x\?y=1 host=127\.0\.0\.1:/);

    const redirect = await fetchPinned(
      new URL(`http://127.0.0.1:${address.port}/redir`),
      base,
    );
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), 'http://169.254.169.254/latest');

    await assert.rejects(
      fetchPinned(new URL(`http://127.0.0.1:${address.port}/x`), {
        ...base,
        allowPrivate: false,
      }),
      /拒绝内网地址/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
