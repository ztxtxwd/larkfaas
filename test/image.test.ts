import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { detectImageMimeType, processImage } from '../src/utils/image.js';
import { ImageFileStore } from '../src/utils/image-store.js';
import { applyImagePaths, formatMessageLine } from '../src/lark/message.js';
import type { LarkMessage } from '../src/lark/types.js';

function gradientPng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      png.data[index] = (x * 255) / Math.max(1, width - 1);
      png.data[index + 1] = (y * 255) / Math.max(1, height - 1);
      png.data[index + 2] = 128;
      png.data[index + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function gradientJpeg(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      data[index] = (x * 255) / Math.max(1, width - 1);
      data[index + 1] = (y * 255) / Math.max(1, height - 1);
      data[index + 2] = 90;
      data[index + 3] = 255;
    }
  }
  return jpeg.encode({ data, width, height }, 92).data;
}

function imageMessage(imageKey: string): LarkMessage {
  return {
    messageId: 'om_image',
    chatId: 'oc_test',
    chatType: 'p2p',
    msgType: 'image',
    content: JSON.stringify({ image_key: imageKey }),
    createTime: Date.now(),
    sender: { id: 'ou_user', idType: 'open_id', senderType: 'user' },
    mentions: [],
  };
}

test('detects image mime from magic bytes', () => {
  assert.equal(detectImageMimeType(undefined, gradientPng(2, 2)), 'image/png');
  assert.equal(detectImageMimeType(undefined, gradientJpeg(2, 2)), 'image/jpeg');
});

test('compresses png by downscaling', async () => {
  const original = gradientPng(40, 20);
  const processed = await processImage(original, 'image/png', {
    maxDimension: 10,
    targetBytes: 10 * 1024 * 1024,
  });
  assert.equal(processed.mimeType, 'image/png');
  assert.equal(processed.compressed, true);
  assert.equal(processed.width, 10);
  assert.equal(processed.height, 5);
  const decoded = PNG.sync.read(processed.buffer);
  assert.equal(decoded.width, 10);
  assert.equal(decoded.height, 5);
});

test('compresses jpeg by downscaling', async () => {
  const original = gradientJpeg(40, 20);
  const processed = await processImage(original, 'image/jpeg', {
    maxDimension: 10,
    targetBytes: 10 * 1024 * 1024,
  });
  assert.equal(processed.mimeType, 'image/jpeg');
  assert.equal(processed.compressed, true);
  assert.equal(processed.width, 10);
  assert.equal(processed.height, 5);
  const decoded = jpeg.decode(processed.buffer, { useTArray: true });
  assert.equal(decoded.width, 10);
  assert.equal(decoded.height, 5);
});

test('opaque png over the target size converts to jpeg', async () => {
  const png = new PNG({ width: 320, height: 240 });
  let seed = 7;
  for (let i = 0; i < png.data.length; i += 4) {
    // 伪随机噪点，避免 PNG 压缩得太小。
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    png.data[i] = seed & 0xff;
    png.data[i + 1] = (seed >> 8) & 0xff;
    png.data[i + 2] = (seed >> 16) & 0xff;
    png.data[i + 3] = 255;
  }
  const original = PNG.sync.write(png);
  const processed = await processImage(original, 'image/png', {
    maxDimension: 1600,
    targetBytes: 4096,
  });
  assert.equal(processed.mimeType, 'image/jpeg');
  assert.ok(processed.buffer.length < original.length);
});

test('image file store writes a reusable temp file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-image-test-'));
  try {
    const store = new ImageFileStore({ dir, maxDimension: 8 });
    const original = gradientPng(16, 8);
    const first = await store.fromBuffer('img_test_key', original, 'image/png');
    assert.equal(first.imageKey, 'img_test_key');
    assert.ok(first.path.startsWith(dir));
    assert.ok(first.compressed);
    assert.equal(store.get('img_test_key')?.path, first.path);

    const info = await stat(first.path);
    assert.ok(info.size > 0);
    const onDisk = await readFile(first.path);
    assert.equal(onDisk.length, first.bytes);

    const second = await store.fromBuffer('img_test_key', original, 'image/png');
    assert.equal(second.path, first.path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('image store re-downloads when the cached temp file was cleaned up externally', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-image-test-'));
  try {
    const store = new ImageFileStore({ dir, maxDimension: 8 });
    const original = gradientPng(16, 8);
    const first = await store.fromBuffer('img_gone_key', original, 'image/png');
    await unlink(first.path);
    // 缓存元数据还在、文件已没：get 必须视为失效而不是返回死路径。
    assert.equal(store.get('img_gone_key'), undefined);

    let downloads = 0;
    const lark = {
      im: {
        downloadImageByKey: async () => {
          downloads += 1;
          return { buffer: original, contentType: 'image/png' };
        },
        downloadResource: async () => {
          throw new Error('fallback should not be used');
        },
      },
    };
    const reloaded = await store.load(lark as never, { imageKey: 'img_gone_key' });
    assert.equal(downloads, 1);
    assert.ok((await stat(reloaded.path)).isFile());
    await store.load(lark as never, { imageKey: 'img_gone_key' });
    assert.equal(downloads, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('message lines and history get local image paths', () => {
  const message = imageMessage('img_1');
  const imagePaths = new Map([['img_1', '/tmp/larkfaas-images/img_1.jpg']]);

  const withPath = formatMessageLine(message, {
    includeKeys: true,
    includePaths: true,
    imagePaths,
  });
  assert.match(withPath, /\[图片 image_key=img_1 path=\/tmp\/larkfaas-images\/img_1\.jpg\]/);

  const withoutPath = formatMessageLine(message, {
    includeKeys: true,
    includePaths: false,
    imagePaths,
  });
  assert.match(withoutPath, /image_key=img_1/);
  assert.doesNotMatch(withoutPath, /path=/);

  const strippedKeys = formatMessageLine(message, {
    includeKeys: false,
    includePaths: true,
    imagePaths,
  });
  assert.doesNotMatch(strippedKeys, /image_key=/);
  assert.match(strippedKeys, /path=\/tmp\/larkfaas-images\/img_1\.jpg/);

  const text = applyImagePaths('[图片 image_key=img_1]', [{ messageId: 'om', imageKey: 'img_1' }], imagePaths);
  assert.equal(text, '[图片 image_key=img_1 path=/tmp/larkfaas-images/img_1.jpg]');
});

test('rich text image nodes also get local paths', () => {
  const message: LarkMessage = {
    ...imageMessage('img_post'),
    msgType: 'post',
    content: JSON.stringify({
      title: '带图的消息',
      content: [[{ tag: 'text', text: '看图：' }, { tag: 'img', image_key: 'img_post' }]],
    }),
  };
  const line = formatMessageLine(message, {
    includeKeys: true,
    includePaths: true,
    imagePaths: new Map([['img_post', '/tmp/larkfaas-images/img_post.jpg']]),
  });
  assert.match(line, /看图：\[图片 image_key=img_post path=\/tmp\/larkfaas-images\/img_post\.jpg\]/);
});
