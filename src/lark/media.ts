import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { LarkConfig } from '../config.js';
import { LarkMessages, type OutboundMessage } from './format.js';
import type { FileUploadType, LarkIm } from './im.js';
import { errorMessage } from '../utils/async.js';
import { assertPublicUrl as assertSharedPublicUrl, fetchPinned } from '../utils/http.js';
import { formatBytes, processImage } from '../utils/image.js';
import type { Logger } from '../utils/log.js';

export type MediaKind = 'image' | 'file' | 'video' | 'audio' | 'sticker';

/** 出站媒体的来源：本地路径 / http(s) URL / data: URL / 飞书 key。 */
export interface MediaInput {
  source: string;
  /** 发送时展示的文件名；缺省从路径/URL 推断。 */
  fileName?: string;
  /** 语音/视频时长（毫秒）；语音会尝试从 Ogg Opus 头里解析。 */
  durationMs?: number;
  /** 视频封面：本地路径 / URL / image_key。 */
  cover?: string;
}

export interface MediaUploadOptions {
  /** 允许读取的本地目录（防止把任意系统文件发出去）。 */
  allowedDirs: string[];
  /** 飞书图片接口上限，默认 10MB。 */
  maxImageBytes: number;
  /** 飞书文件接口上限，默认 30MB。 */
  maxFileBytes: number;
  urlTimeoutMs: number;
  /** 是否允许访问内网/回环地址；默认 false。 */
  allowPrivateUrls: boolean;
  /** 测试注入。 */
  fetchImpl?: typeof fetch;
  logger?: Logger;
}

/** 从全局配置生成媒体上传参数；logger 由调用方按需补上。 */
export function mediaOptionsFromConfig(config: LarkConfig): MediaUploadOptions {
  return {
    allowedDirs: config.mediaDirs,
    maxImageBytes: config.sendImageMaxBytes,
    maxFileBytes: config.sendFileMaxBytes,
    urlTimeoutMs: config.mediaUrlTimeoutMs,
    allowPrivateUrls: config.mediaAllowPrivateUrls,
  };
}

export interface UploadedImage {
  imageKey: string;
  fileName?: string;
  bytes?: number;
  /** false 表示传入的本来就是 image_key，没有上传。 */
  uploaded: boolean;
}

export interface UploadedFile {
  fileKey: string;
  fileName?: string;
  bytes?: number;
  fileType: FileUploadType;
  /** false 表示传入的本来就是 file_key，没有上传。 */
  uploaded: boolean;
}

const IMAGE_KEY_RE = /^img_[A-Za-z0-9_-]{3,}$/;
const FILE_KEY_RE = /^file_[A-Za-z0-9_-]{3,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 图片接口硬上限 10MB；源文件允许稍大一点以便压缩后上传。 */
const IMAGE_SOURCE_MAX_BYTES = 40 * 1024 * 1024;

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
};

/**
 * 把图片上传到飞书并返回 image_key。
 * - `img_...` 直接复用；
 * - 本地路径 / URL / data URL 会读取字节、校验格式并在超过 10MB 时压缩。
 */
export async function uploadImageSource(
  im: LarkIm,
  input: MediaInput,
  options: MediaUploadOptions,
): Promise<UploadedImage> {
  const source = input.source.trim();
  if (!source) throw new Error('图片来源不能为空');
  if (isImageKey(source)) {
    return { imageKey: source, uploaded: false };
  }
  if (isFileKey(source)) {
    throw new Error('image 需要 image_key（img_ 开头）或本地路径/URL，收到的是 file_key');
  }

  const loaded = await loadMediaBytes(source, {
    maxBytes: Math.min(options.maxImageBytes * 4, IMAGE_SOURCE_MAX_BYTES),
    options,
  });
  const detected = detectImageFormat(
    loaded.buffer,
    loaded.contentType,
    input.fileName ?? loaded.fileName,
  );
  if (!detected) {
    throw new Error('不支持的图片格式；飞书支持 JPG/PNG/WEBP/GIF/BMP/ICO/TIFF/HEIC');
  }

  let buffer = loaded.buffer;
  let mimeType = detected.mimeType;
  let fileName = cleanFileName(
    input.fileName ?? loaded.fileName,
    `image.${detected.extension}`,
  );
  if (!path.extname(fileName)) fileName = `${fileName}.${detected.extension}`;

  if (buffer.length > options.maxImageBytes) {
    const processed = await processImage(buffer, mimeType, {
      maxDimension: 4096,
      jpegQuality: 88,
      targetBytes: Math.max(1, Math.floor(options.maxImageBytes * 0.95)),
    });
    if (processed.compressed && processed.buffer.length < buffer.length) {
      buffer = processed.buffer;
      mimeType = processed.mimeType;
      fileName = replaceExtension(fileName, processed.extension);
    }
  }
  if (buffer.length > options.maxImageBytes) {
    throw new Error(
      `图片过大（${formatBytes(buffer.length)}），飞书图片接口上限 ${formatBytes(options.maxImageBytes)}`,
    );
  }

  const imageKey = await im.uploadImage(buffer, mimeType, fileName);
  options.logger?.debug('image uploaded', {
    fileName,
    mimeType,
    bytes: buffer.length,
    imageKey,
  });
  return { imageKey, fileName, bytes: buffer.length, uploaded: true };
}

/**
 * 把文件上传到飞书并返回 file_key。
 * kind 决定 file_type 和消息类型：file 用 stream/pdf/doc/xls/ppt，
 * video 只接受 MP4，audio 只接受 OPUS。
 */
export async function uploadFileSource(
  im: LarkIm,
  input: MediaInput,
  options: MediaUploadOptions,
  kind: 'file' | 'video' | 'audio',
): Promise<UploadedFile> {
  const source = input.source.trim();
  if (!source) throw new Error('文件来源不能为空');
  if (isFileKey(source)) {
    return {
      fileKey: source,
      fileType: kind === 'video' ? 'mp4' : kind === 'audio' ? 'opus' : 'stream',
      uploaded: false,
    };
  }
  if (isImageKey(source)) {
    throw new Error(`${kind} 需要 file_key 或本地路径/URL，收到的是 image_key`);
  }

  const loaded = await loadMediaBytes(source, {
    maxBytes: options.maxFileBytes,
    options,
  });
  if (loaded.buffer.length === 0) throw new Error('不能发送空文件');

  const fileName = cleanFileName(
    input.fileName ?? loaded.fileName,
    defaultFileName(kind, loaded.contentType),
  );
  if (kind === 'video' && !isMp4(loaded.buffer, fileName, loaded.contentType)) {
    throw new Error('飞书视频消息只支持 MP4；其它格式请用 file 参数发送');
  }
  if (kind === 'audio' && !isOpus(loaded.buffer, fileName)) {
    throw new Error('飞书语音消息只支持 OPUS；其它格式请用 file 参数发送');
  }

  const fileType: FileUploadType =
    kind === 'video' ? 'mp4' : kind === 'audio' ? 'opus' : inferFileMessageType(fileName);
  const durationMs =
    input.durationMs !== undefined && Number.isFinite(input.durationMs)
      ? Math.max(0, Math.round(input.durationMs))
      : kind === 'audio'
        ? opusDurationMs(loaded.buffer)
        : undefined;

  const fileKey = await im.uploadFile(loaded.buffer, fileName, {
    fileType,
    ...(durationMs ? { durationMs } : {}),
    ...(loaded.contentType ? { mimeType: loaded.contentType } : {}),
  });
  options.logger?.debug('file uploaded', {
    fileName,
    fileType,
    bytes: loaded.buffer.length,
    durationMs: durationMs ?? null,
    fileKey,
  });
  return { fileKey, fileName, bytes: loaded.buffer.length, fileType, uploaded: true };
}

/** 上传并构造出站消息；复用现有的 sendToChat / replyMessage 目标逻辑。 */
export async function buildMediaMessage(
  im: LarkIm,
  kind: MediaKind,
  input: MediaInput,
  options: MediaUploadOptions,
): Promise<OutboundMessage> {
  switch (kind) {
    case 'image': {
      const image = await uploadImageSource(im, input, options);
      return LarkMessages.image(image.imageKey);
    }
    case 'file': {
      const file = await uploadFileSource(im, input, options, 'file');
      return LarkMessages.file(file.fileKey);
    }
    case 'audio': {
      const file = await uploadFileSource(im, input, options, 'audio');
      return LarkMessages.audio(file.fileKey);
    }
    case 'video': {
      const file = await uploadFileSource(im, input, options, 'video');
      const cover = input.cover?.trim();
      const coverImageKey = cover
        ? (await uploadImageSource(im, { source: cover }, options)).imageKey
        : undefined;
      return LarkMessages.media(
        file.fileKey,
        coverImageKey ? { imageKey: coverImageKey } : {},
      );
    }
    case 'sticker': {
      const source = input.source.trim();
      if (!isFileKey(source)) {
        throw new Error(
          '飞书表情包只能转发机器人收到的表情：sticker 参数需要消息里给出的 file_key',
        );
      }
      return LarkMessages.sticker(source);
    }
  }
}

interface LoadedBytes {
  buffer: Buffer;
  fileName?: string;
  contentType?: string;
}

async function loadMediaBytes(
  source: string,
  context: { maxBytes: number; options: MediaUploadOptions },
): Promise<LoadedBytes> {
  if (/^https?:\/\//i.test(source)) {
    return fetchMediaUrl(source, context.maxBytes, context.options);
  }
  if (/^data:/i.test(source)) {
    return parseDataUrl(source, context.maxBytes);
  }
  return readLocalMedia(source, context.maxBytes, context.options.allowedDirs);
}

async function readLocalMedia(
  source: string,
  maxBytes: number,
  allowedDirs: string[],
): Promise<LoadedBytes> {
  const absolute = path.isAbsolute(source) ? source : path.resolve(process.cwd(), source);
  let resolved: string;
  try {
    resolved = await realpath(absolute);
  } catch {
    throw new Error(`文件不存在或不可读：${source}`);
  }

  const dirs = await Promise.all(
    allowedDirs.map(async (dir) => {
      try {
        return await realpath(dir);
      } catch {
        return path.resolve(dir);
      }
    }),
  );
  const allowed = dirs.some(
    (dir) => resolved === dir || resolved.startsWith(dir + path.sep),
  );
  if (!allowed) {
    throw new Error(
      `为了安全，只能发送允许目录里的文件（${allowedDirs.join('、')}）；可以把文件放到 LARK_OUTBOX_DIR`,
    );
  }

  const info = await stat(resolved);
  if (!info.isFile()) throw new Error(`不是文件：${source}`);
  if (info.size === 0) throw new Error('不能发送空文件');
  if (info.size > maxBytes) {
    throw new Error(`文件过大（${formatBytes(info.size)} > ${formatBytes(maxBytes)}）`);
  }
  return { buffer: await readFile(resolved), fileName: path.basename(resolved) };
}

async function fetchMediaUrl(
  rawUrl: string,
  maxBytes: number,
  options: MediaUploadOptions,
): Promise<LoadedBytes> {
  const injectedFetch = options.fetchImpl;
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new Error(`不是合法的 URL：${rawUrl}`);
  }

  for (let hop = 0; hop < 4; hop++) {
    // 注入 fetchImpl（测试）时走旧路径并保留 AbortController；默认走钉住解析的直连，
    // 校验与连接共用同一次解析结果，消除 DNS rebinding 窗口。
    const controller = injectedFetch ? new AbortController() : undefined;
    const timer = controller
      ? setTimeout(() => controller.abort(), options.urlTimeoutMs)
      : undefined;
    try {
      let response: Response;
      if (injectedFetch) {
        await assertPublicUrl(current, options.allowPrivateUrls);
        try {
          response = await injectedFetch(current, {
            method: 'GET',
            redirect: 'manual',
            signal: controller!.signal,
            headers: { 'user-agent': 'larkfaas/0.1' },
          });
        } catch (error) {
          if (controller!.signal.aborted) {
            throw new Error(`下载超时（${options.urlTimeoutMs}ms）：${current.hostname}`);
          }
          throw new Error(`下载失败：${errorMessage(error)}`);
        }
      } else {
        response = await fetchPinned(current, {
          timeoutMs: options.urlTimeoutMs,
          maxBytes,
          headers: { 'user-agent': 'larkfaas/0.1' },
          allowPrivate: options.allowPrivateUrls,
          deniedMessage: (host) =>
            `拒绝从内网地址下载媒体：${host}（如确需访问，设置 LARK_MEDIA_ALLOW_PRIVATE_URLS=true）`,
          timeoutMessage: `下载超时（${options.urlTimeoutMs}ms）：${current.hostname}`,
          tooLargeMessage: (limit) => `资源过大（> ${formatBytes(limit)}）`,
          failurePrefix: '下载失败',
        });
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error(`下载失败：HTTP ${response.status} 缺少 Location`);
        try {
          current = new URL(location, current);
        } catch {
          throw new Error(`下载失败：非法重定向地址 ${location}`);
        }
        if (current.protocol !== 'http:' && current.protocol !== 'https:') {
          throw new Error(`下载失败：不支持重定向到 ${current.protocol}`);
        }
        continue;
      }
      if (!response.ok) {
        throw new Error(`下载失败：HTTP ${response.status} ${response.statusText}`.trim());
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`资源过大（${formatBytes(declared)} > ${formatBytes(maxBytes)}）`);
      }

      const fileName =
        parseContentDispositionFileName(response.headers.get('content-disposition')) ??
        urlFileName(current);
      const contentType = response.headers.get('content-type') ?? undefined;
      return {
        buffer: await readBodyLimited(response, maxBytes),
        ...(contentType ? { contentType } : {}),
        ...(fileName ? { fileName } : {}),
      };
    } catch (error) {
      if (controller?.signal.aborted) {
        throw new Error(`下载超时（${options.urlTimeoutMs}ms）：${current.hostname}`);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw new Error('下载失败：重定向次数过多');
}

async function readBodyLimited(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new Error(`资源过大（${formatBytes(buffer.length)} > ${formatBytes(maxBytes)}）`);
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`资源过大（> ${formatBytes(maxBytes)}）`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // reader 已经关闭/取消。
    }
  }
  return Buffer.concat(chunks);
}

function parseDataUrl(source: string, maxBytes: number): LoadedBytes {
  const match = /^data:([^,]*?),(.*)$/s.exec(source);
  if (!match) throw new Error('data URL 格式不正确');
  const meta = match[1] ?? '';
  const base64 = /;base64$/i.test(meta);
  const contentType = meta.replace(/;base64$/i, '').trim() || undefined;
  let buffer: Buffer;
  try {
    buffer = base64
      ? Buffer.from(match[2] ?? '', 'base64')
      : Buffer.from(decodeURIComponent(match[2] ?? ''), 'utf8');
  } catch {
    throw new Error('data URL 解码失败');
  }
  if (buffer.length === 0) throw new Error('不能发送空文件');
  if (buffer.length > maxBytes) {
    throw new Error(`资源过大（${formatBytes(buffer.length)} > ${formatBytes(maxBytes)}）`);
  }
  return { buffer, ...(contentType ? { contentType } : {}) };
}

/** 禁止从内网/回环地址拉取媒体，避免被诱导读取云元数据等内部资源。 */
async function assertPublicUrl(url: URL, allowPrivate: boolean): Promise<void> {
  await assertSharedPublicUrl(
    url,
    allowPrivate,
    (host) =>
      `拒绝从内网地址下载媒体：${host}（如确需访问，设置 LARK_MEDIA_ALLOW_PRIVATE_URLS=true）`,
  );
}

function isImageKey(source: string): boolean {
  return IMAGE_KEY_RE.test(source) || (isOpaqueKey(source) && !source.startsWith('file_'));
}

function isFileKey(source: string): boolean {
  if (IMAGE_KEY_RE.test(source)) return false;
  return FILE_KEY_RE.test(source) || UUID_RE.test(source) || isOpaqueKey(source);
}

/**
 * 飞书 key 不全是标准 UUID（官方示例里也出现过非 hex 后缀），
 * 用「没有路径特征、没有扩展名、长度足够」做兜底识别。
 * 绝对路径、带分隔符或扩展名的输入不会走到这里。
 */
function isOpaqueKey(source: string): boolean {
  if (looksLikePath(source)) return false;
  return /^[A-Za-z0-9_-]{20,}$/.test(source);
}

function looksLikePath(source: string): boolean {
  return (
    path.isAbsolute(source) ||
    source.includes('/') ||
    source.includes('\\') ||
    source.startsWith('~')
  );
}

interface DetectedImage {
  mimeType: string;
  extension: string;
}

function detectImageFormat(
  buffer: Buffer,
  contentType: string | undefined,
  fileName: string | undefined,
): DetectedImage | undefined {
  const magic = detectImageMagic(buffer);
  if (magic) return magic;

  const normalized = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const contentMime =
    normalized === 'image/jpg'
      ? 'image/jpeg'
      : normalized === 'image/vnd.microsoft.icon'
        ? 'image/x-icon'
        : normalized;
  const contentExtension = IMAGE_EXT_BY_MIME[contentMime];
  if (contentExtension) return { mimeType: contentMime, extension: contentExtension };

  const ext = path.extname(fileName ?? '').slice(1).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  return mimeType ? { mimeType, extension: ext } : undefined;
}

function detectImageMagic(buffer: Buffer): DetectedImage | undefined {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { mimeType: 'image/png', extension: 'png' };
  }
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return { mimeType: 'image/gif', extension: 'gif' };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return { mimeType: 'image/bmp', extension: 'bmp' };
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    buffer[2] === 0x01 &&
    buffer[3] === 0x00
  ) {
    return { mimeType: 'image/x-icon', extension: 'ico' };
  }
  if (
    buffer.length >= 4 &&
    ((buffer.toString('ascii', 0, 2) === 'II' && buffer[2] === 0x2a && buffer[3] === 0x00) ||
      (buffer.toString('ascii', 0, 2) === 'MM' && buffer[2] === 0x00 && buffer[3] === 0x2a))
  ) {
    return { mimeType: 'image/tiff', extension: 'tiff' };
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12).toLowerCase();
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) {
      return { mimeType: 'image/heic', extension: 'heic' };
    }
  }
  return undefined;
}

function isMp4(buffer: Buffer, fileName: string, contentType: string | undefined): boolean {
  if (path.extname(fileName).toLowerCase() === '.mp4') return true;
  if ((contentType ?? '').toLowerCase().split(';')[0]?.trim() === 'video/mp4') return true;
  if (buffer.length < 12 || buffer.toString('ascii', 4, 8) !== 'ftyp') return false;
  const brand = buffer.toString('ascii', 8, 12).toLowerCase();
  return !['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis'].includes(
    brand,
  );
}

function isOpus(buffer: Buffer, fileName: string): boolean {
  if (path.extname(fileName).toLowerCase() === '.opus') return true;
  if (buffer.subarray(0, 8).toString('ascii') === 'OpusHead') return true;
  return (
    buffer.subarray(0, 4).toString('ascii') === 'OggS' &&
    buffer.includes('OpusHead', 0, 'ascii')
  );
}

/**
 * 从 Ogg Opus 里解析时长，避免每次发语音都要求模型猜毫秒数。
 * 失败时返回 undefined，不影响发送（只是飞书显示不了时长）。
 */
export function opusDurationMs(buffer: Buffer): number | undefined {
  try {
    let offset = 0;
    let lastGranule = -1n;
    let preSkip = 0;
    while (
      offset + 27 <= buffer.length &&
      buffer.toString('ascii', offset, offset + 4) === 'OggS'
    ) {
      const granule = buffer.readBigInt64LE(offset + 6);
      const segments = buffer[offset + 26] ?? 0;
      const headerSize = 27 + segments;
      if (offset + headerSize > buffer.length) break;
      let payloadSize = 0;
      for (let index = 0; index < segments; index++) {
        payloadSize += buffer[offset + 27 + index] ?? 0;
      }
      if (offset === 0) {
        const packet = offset + headerSize;
        if (
          buffer.toString('ascii', packet, packet + 8) === 'OpusHead' &&
          packet + 12 <= buffer.length
        ) {
          preSkip = buffer.readUInt16LE(packet + 10);
        }
      }
      if (granule >= 0n) lastGranule = granule;
      const next = offset + headerSize + payloadSize;
      if (next <= offset) break;
      offset = next;
    }
    if (lastGranule <= 0n) return undefined;
    const samples = lastGranule - BigInt(preSkip);
    if (samples <= 0n) return undefined;
    return Number((samples * 1000n) / 48000n);
  } catch {
    return undefined;
  }
}

function inferFileMessageType(fileName: string): FileUploadType {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  switch (ext) {
    case 'pdf':
      return 'pdf';
    case 'doc':
    case 'docx':
      return 'doc';
    case 'xls':
    case 'xlsx':
      return 'xls';
    case 'ppt':
    case 'pptx':
      return 'ppt';
    default:
      // mp4/opus 必须用 media/audio 发送，普通文件一律 stream，避免 230055。
      return 'stream';
  }
}

function defaultFileName(kind: 'file' | 'video' | 'audio', contentType: string | undefined): string {
  if (kind === 'video') return 'video.mp4';
  if (kind === 'audio') return 'audio.opus';
  const extension = extensionFromContentType(contentType);
  return extension ? `file.${extension}` : 'file.bin';
}

function extensionFromContentType(contentType: string | undefined): string | undefined {
  const normalized = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const map: Record<string, string> = {
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'text/markdown': 'md',
    'application/json': 'json',
    'application/zip': 'zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  };
  return map[normalized];
}

function cleanFileName(raw: string | undefined, fallback: string): string {
  let base = path
    .basename((raw ?? '').replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .trim();
  if (!base) return fallback;
  if (base.length > 120) {
    const ext = path.extname(base).slice(0, 16);
    const stem = base.slice(0, base.length - path.extname(base).length);
    base = `${stem.slice(0, Math.max(1, 120 - ext.length))}${ext}`;
  }
  return base;
}

function replaceExtension(fileName: string, extension: string): string {
  const stem = fileName.slice(0, fileName.length - path.extname(fileName).length) || 'image';
  return `${stem}.${extension}`;
}

function urlFileName(url: URL): string | undefined {
  try {
    const name = decodeURIComponent(path.basename(url.pathname));
    return name && name !== '/' ? name : undefined;
  } catch {
    return undefined;
  }
}

function parseContentDispositionFileName(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (utf8) {
    try {
      return decodeURIComponent(utf8);
    } catch {
      // fall through
    }
  }
  return /filename="?([^";]+)"?/i.exec(disposition)?.[1];
}
