import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import type { FileUploadType, LarkIm } from '../src/lark/im.js';
import {
  buildMediaMessage,
  opusDurationMs,
  uploadImageSource,
  type MediaUploadOptions,
} from '../src/lark/media.js';
import { Logger } from '../src/utils/log.js';

interface UploadedImage {
  kind: 'image';
  fileName: string;
  mimeType: string;
  bytes: number;
}

interface UploadedFile {
  kind: 'file';
  fileName: string;
  fileType?: FileUploadType;
  durationMs?: number;
  bytes: number;
}

function fakeIm(): { im: LarkIm; uploads: Array<UploadedImage | UploadedFile> } {
  const uploads: Array<UploadedImage | UploadedFile> = [];
  const im = {
    uploadImage: async (buffer: Buffer, mimeType: string, fileName = 'image') => {
      uploads.push({ kind: 'image', fileName, mimeType, bytes: buffer.length });
      return 'img_uploaded';
    },
    uploadFile: async (
      buffer: Buffer,
      fileName: string,
      options: { fileType?: FileUploadType; durationMs?: number } = {},
    ) => {
      uploads.push({
        kind: 'file',
        fileName,
        ...(options.fileType ? { fileType: options.fileType } : {}),
        ...(options.durationMs ? { durationMs: options.durationMs } : {}),
        bytes: buffer.length,
      });
      return 'file_uploaded';
    },
  } as unknown as LarkIm;
  return { im, uploads };
}

function options(dir: string, extra: Partial<MediaUploadOptions> = {}): MediaUploadOptions {
  return {
    allowedDirs: [dir],
    maxImageBytes: 10 * 1024 * 1024,
    maxFileBytes: 30 * 1024 * 1024,
    urlTimeoutMs: 5_000,
    allowPrivateUrls: false,
    logger: new Logger('error'),
    ...extra,
  };
}

function pngBytes(width = 16, height = 16): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(180);
  for (let index = 3; index < png.data.length; index += 4) png.data[index] = 255;
  return PNG.sync.write(png);
}

function mp4Bytes(): Buffer {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom', 'ascii'),
    Buffer.alloc(8),
  ]);
}

function oggPage(options: {
  granule: bigint | number;
  headerType?: number;
  segments: number[];
  payload: Buffer;
}): Buffer {
  const header = Buffer.alloc(27 + options.segments.length);
  header.write('OggS', 0, 'ascii');
  header[4] = 0;
  header[5] = options.headerType ?? 0;
  header.writeBigInt64LE(BigInt(options.granule), 6);
  header.writeUInt32LE(1, 14);
  header.writeUInt32LE(0, 18);
  header[26] = options.segments.length;
  options.segments.forEach((size, index) => {
    header[27 + index] = size;
  });
  return Buffer.concat([header, options.payload]);
}

function opusBytes(durationMs = 1000): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  head.writeUInt32LE(48_000, 12);
  head.writeInt16LE(0, 16);
  head[18] = 0;
  const granule = 312 + Math.round((durationMs / 1000) * 48_000);
  return Buffer.concat([
    oggPage({ granule: 0, headerType: 2, segments: [head.length], payload: head }),
    oggPage({ granule, segments: [1], payload: Buffer.from([0]) }),
  ]);
}

test('image source uploads local files and returns an image message', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-test-'));
  try {
    const file = path.join(dir, 'cat.png');
    await writeFile(file, pngBytes());
    const { im, uploads } = fakeIm();
    const message = await buildMediaMessage(im, 'image', { source: file }, options(dir));
    assert.equal(message.msgType, 'image');
    assert.deepEqual(message.content, { image_key: 'img_uploaded' });
    assert.equal(uploads.length, 1);
    const upload = uploads[0];
    assert.equal(upload?.kind, 'image');
    assert.equal(upload?.fileName, 'cat.png');
    assert.equal(upload?.kind === 'image' ? upload.mimeType : undefined, 'image/png');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('local files outside allowed dirs are rejected', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-test-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-outside-'));
  try {
    const file = path.join(outside, 'secret.txt');
    await writeFile(file, 'top secret');
    const { im } = fakeIm();
    await assert.rejects(
      buildMediaMessage(im, 'file', { source: file }, options(dir)),
      /只能发送允许目录里的文件/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('file uploads pick a safe file_type and keep the name', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-test-'));
  try {
    const { im, uploads } = fakeIm();
    const textFile = path.join(dir, 'notes.txt');
    await writeFile(textFile, 'hello');
    const textMessage = await buildMediaMessage(im, 'file', { source: textFile }, options(dir));
    assert.equal(textMessage.msgType, 'file');
    assert.deepEqual(textMessage.content, { file_key: 'file_uploaded' });
    assert.equal(uploads[0]?.kind, 'file');
    assert.equal(uploads[0]?.kind === 'file' ? uploads[0].fileType : undefined, 'stream');
    assert.equal(uploads[0]?.fileName, 'notes.txt');

    const pdfFile = path.join(dir, 'report.pdf');
    await writeFile(pdfFile, Buffer.from('%PDF-1.4'));
    await buildMediaMessage(im, 'file', { source: pdfFile }, options(dir));
    assert.equal(uploads[1]?.kind === 'file' ? uploads[1].fileType : undefined, 'pdf');

    const mp4File = path.join(dir, 'clip.mp4');
    await writeFile(mp4File, mp4Bytes());
    await buildMediaMessage(im, 'file', { source: mp4File }, options(dir));
    // MP4 上传成 file_type=mp4 后再按 file 发会触发 230055，普通文件一律 stream。
    assert.equal(uploads[2]?.kind === 'file' ? uploads[2].fileType : undefined, 'stream');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('video requires mp4 and uploads an optional cover', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-test-'));
  try {
    const videoFile = path.join(dir, 'clip.mp4');
    await writeFile(videoFile, mp4Bytes());
    const coverFile = path.join(dir, 'cover.png');
    await writeFile(coverFile, pngBytes());
    const { im, uploads } = fakeIm();

    const message = await buildMediaMessage(
      im,
      'video',
      { source: videoFile, cover: coverFile, durationMs: 5_000 },
      options(dir),
    );
    assert.equal(message.msgType, 'media');
    assert.deepEqual(message.content, {
      file_key: 'file_uploaded',
      image_key: 'img_uploaded',
    });
    assert.equal(uploads.length, 2);
    assert.equal(uploads[0]?.kind, 'file');
    assert.equal(uploads[0]?.kind === 'file' ? uploads[0].fileType : undefined, 'mp4');
    assert.equal(uploads[0]?.kind === 'file' ? uploads[0].durationMs : undefined, 5_000);
    assert.equal(uploads[1]?.kind, 'image');

    const notVideo = path.join(dir, 'not-video.txt');
    await writeFile(notVideo, 'nope');
    await assert.rejects(
      buildMediaMessage(im, 'video', { source: notVideo }, options(dir)),
      /只支持 MP4/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('audio uploads opus and parses duration from the Ogg container', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-test-'));
  try {
    const bytes = opusBytes(1500);
    assert.equal(opusDurationMs(bytes), 1500);
    const audioFile = path.join(dir, 'voice.opus');
    await writeFile(audioFile, bytes);
    const { im, uploads } = fakeIm();

    const message = await buildMediaMessage(im, 'audio', { source: audioFile }, options(dir));
    assert.equal(message.msgType, 'audio');
    assert.deepEqual(message.content, { file_key: 'file_uploaded' });
    assert.equal(uploads[0]?.kind, 'file');
    assert.equal(uploads[0]?.kind === 'file' ? uploads[0].fileType : undefined, 'opus');
    assert.equal(uploads[0]?.kind === 'file' ? uploads[0].durationMs : undefined, 1500);

    const notAudio = path.join(dir, 'not-audio.txt');
    await writeFile(notAudio, 'nope');
    await assert.rejects(
      buildMediaMessage(im, 'audio', { source: notAudio }, options(dir)),
      /只支持 OPUS/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('existing feishu keys are reused without uploading', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-test-'));
  try {
    const { im, uploads } = fakeIm();
    const image = await buildMediaMessage(
      im,
      'image',
      { source: 'img_v2_existing' },
      options(dir),
    );
    assert.deepEqual(image.content, { image_key: 'img_v2_existing' });

    const file = await buildMediaMessage(
      im,
      'file',
      { source: 'file_v2_existing' },
      options(dir),
    );
    assert.deepEqual(file.content, { file_key: 'file_v2_existing' });

    const sticker = await buildMediaMessage(
      im,
      'sticker',
      { source: 'file_v2_sticker' },
      options(dir),
    );
    assert.equal(sticker.msgType, 'sticker');
    assert.deepEqual(sticker.content, { file_key: 'file_v2_sticker' });

    // 官方文档里的 file_key 不一定是标准 UUID（末段可能有非 hex 字符）。
    const docsKey = ['docskey', 'demo', 'notauuid', 'qwe', 'rtyuiopasdfg'].join('-');
    const docsFile = await buildMediaMessage(im, 'file', { source: docsKey }, options(dir));
    assert.deepEqual(docsFile.content, { file_key: docsKey });

    await assert.rejects(
      buildMediaMessage(im, 'file', { source: 'img_v2_not_a_file' }, options(dir)),
      /收到的是 image_key/,
    );

    assert.equal(uploads.length, 0);
    await assert.rejects(
      buildMediaMessage(im, 'sticker', { source: path.join(dir, 'x.png') }, options(dir)),
      /只能转发机器人收到的表情/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('image URLs download bytes and private hosts are rejected by default', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-media-test-'));
  try {
    const { im, uploads } = fakeIm();
    const fetchImpl = (async () =>
      new Response(pngBytes(), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })) as typeof fetch;

    const uploaded = await uploadImageSource(
      im,
      { source: 'https://example.com/pictures/cat.png' },
      options(dir, { fetchImpl, allowPrivateUrls: true }),
    );
    assert.equal(uploaded.imageKey, 'img_uploaded');
    assert.equal(uploads[0]?.kind, 'image');
    assert.equal(uploads[0]?.fileName, 'cat.png');

    await assert.rejects(
      uploadImageSource(
        im,
        { source: 'http://127.0.0.1:8080/secret.png' },
        options(dir),
      ),
      /拒绝从内网地址下载媒体/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
