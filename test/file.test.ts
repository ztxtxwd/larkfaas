import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractTextPreview, isTextFile } from '../src/utils/file.js';
import { FileFileStore, filePreviewInfo } from '../src/utils/file-store.js';

test('text preview truncates to the requested character count', () => {
  const text = '第一行\n' + 'a'.repeat(500);
  const preview = extractTextPreview(Buffer.from(text), 'text/plain', 'notes.txt', 100);
  assert.equal(preview.isText, true);
  assert.equal(preview.truncated, true);
  assert.equal(preview.text, text.slice(0, 100));
  assert.ok(preview.text.startsWith('第一行\n'));
});

test('short text preview is complete', () => {
  const preview = extractTextPreview(Buffer.from('你好，世界'), 'text/plain', 'a.txt', 100);
  assert.deepEqual(preview, { text: '你好，世界', isText: true, truncated: false });
});

test('binary files are not treated as text', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const pdf = Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n1 0 obj\n<< /Type /Catalog >>');
  assert.equal(isTextFile(png, 'image/png', 'x.png'), false);
  assert.equal(isTextFile(pdf, 'application/pdf', 'x.pdf'), false);
  assert.deepEqual(extractTextPreview(png, 'image/png', 'x.png', 100), {
    text: '',
    isText: false,
    truncated: false,
  });
});

test('utf-16 text with BOM is decoded', () => {
  const buffer = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好世界', 'utf16le')]);
  const preview = extractTextPreview(buffer, 'application/octet-stream', 'a.txt', 100);
  assert.equal(preview.isText, true);
  assert.equal(preview.text, '你好世界');
});

test('file store persists bytes, previews and reuses the cache', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-file-test-'));
  try {
    const store = new FileFileStore({ dir, previewChars: 10 });
    const body = '0123456789abcdef';
    const first = await store.fromBuffer('file_1', Buffer.from(body), 'text/plain', 'notes.txt');
    assert.equal(first.fileKey, 'file_1');
    assert.equal(first.fileName, 'notes.txt');
    assert.ok(first.path.startsWith(dir));
    assert.ok(first.path.endsWith('.txt'));
    assert.equal(first.isText, true);
    assert.equal(first.preview, body.slice(0, 10));
    assert.equal(first.truncated, true);
    assert.equal((await stat(first.path)).isFile(), true);
    assert.equal((await readFile(first.path)).toString(), body);
    assert.deepEqual(filePreviewInfo(first), {
      path: first.path,
      preview: body.slice(0, 10),
      truncated: true,
    });

    const second = await store.fromBuffer('file_1', Buffer.from(body), 'text/plain', 'notes.txt');
    assert.equal(second.path, first.path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('file store evicts cache entries past their TTL', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-file-test-'));
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const store = new FileFileStore({ dir, ttlMs: 100 });
    const file = await store.fromBuffer('file_ttl', Buffer.from('hello'), 'text/plain', 'a.txt');
    assert.equal(store.get('file_ttl')?.path, file.path);
    now += 101;
    assert.equal(store.get('file_ttl'), undefined);
  } finally {
    Date.now = realNow;
    await rm(dir, { recursive: true, force: true });
  }
});

test('file store marks binary files without a text preview', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-file-test-'));
  try {
    const store = new FileFileStore({ dir, previewChars: 100 });
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj');
    const file = await store.fromBuffer('file_pdf', pdf, 'application/pdf', 'report.pdf');
    assert.equal(file.isText, false);
    assert.equal(file.preview, '');
    assert.deepEqual(filePreviewInfo(file), { path: file.path });
    const reread = await store.readText(file, 100);
    assert.equal(reread.isText, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
