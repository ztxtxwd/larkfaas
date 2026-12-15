import jpeg from 'jpeg-js';
import decodeJpeg, { init as initJpegDecoder } from '@jsquash/jpeg/decode.js';
import decodePng, { init as initPngDecoder } from '@jsquash/png/decode.js';
import encodePng, { init as initPngEncoder } from '@jsquash/png/encode.js';
import { jpegDecodeWasm, pngWasm } from './wasm-assets.js';

/** 模型可接受的图片 MIME；飞书资源下载有时不给准确 content-type，用 magic bytes 兜底。 */
export function detectImageMimeType(
  contentType: string | undefined,
  buffer: Buffer,
): string | undefined {
  const normalized = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalized === 'image/jpg') return 'image/jpeg';
  if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(normalized)) {
    return normalized;
  }
  if (buffer.length >= 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      return 'image/png';
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    const head6 = buffer.subarray(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
    if (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
  }
  return undefined;
}

export function extensionForMimeType(mimeType: string | undefined): string {
  switch (mimeType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    default:
      return 'bin';
  }
}

export interface ProcessImageOptions {
  /** 最长边；超过时等比缩小。默认 1600。 */
  maxDimension?: number;
  /** JPEG 输出质量。默认 82。 */
  jpegQuality?: number;
  /** 目标字节数；仍超出时继续降采样 / 把无透明通道的 PNG 转成 JPEG。默认 1.5MB。 */
  targetBytes?: number;
}

export interface ProcessedImage {
  buffer: Buffer;
  mimeType: string;
  extension: string;
  width?: number;
  height?: number;
  /** 处理前的字节数。 */
  originalBytes: number;
  /** 是否真正做了压缩；false 表示原样返回。 */
  compressed: boolean;
}

const DEFAULT_MAX_DIMENSION = 1600;
const DEFAULT_JPEG_QUALITY = 82;
const DEFAULT_TARGET_BYTES = 1_500_000;
/** 超过这个像素量不做解码，避免把单实例内存打爆。 */
const MAX_DECODE_PIXELS = 24_000_000;
const SCALES = [1, 0.75, 0.55, 0.4];

interface Dimensions {
  width: number;
  height: number;
}

interface RawImage extends Dimensions {
  /** RGBA，每像素 4 字节；独立、无偏移的缓冲区（可直接交给各编码器）。 */
  data: Uint8Array;
}

interface EncodeOptions {
  maxDimension: number;
  jpegQuality: number;
  targetBytes: number;
}

interface EncodedImage {
  buffer: Buffer;
  mimeType: string;
  width?: number;
  height?: number;
  didResize: boolean;
}

let wasmReady: Promise<void> | undefined;

/**
 * WASM 模块只在第一次真正需要编解码时编译初始化；小图直通不付这份成本。
 * 失败时清空缓存，下次调用可以重试。
 */
function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = (async () => {
      const [jpegModule, pngModule] = await Promise.all([
        WebAssembly.compile(jpegDecodeWasm),
        WebAssembly.compile(pngWasm),
      ]);
      await initJpegDecoder(jpegModule as unknown as Parameters<typeof initJpegDecoder>[0]);
      await initPngDecoder(pngModule);
      await initPngEncoder(pngModule);
    })().catch((error: unknown) => {
      wasmReady = undefined;
      throw error;
    });
  }
  return wasmReady;
}

/**
 * 解码为 RGBA 像素。
 *
 * 解码走 WASM（mozjpeg / squoosh png），比纯 JS 解码快 1.8–4.6 倍；
 * 结果统一复制成独立、无偏移的 Uint8Array：WASM 返回的可能是 wasm 内存视图，
 * 直接透传给编码器（会按 `.buffer` 读）会读到错误数据。
 */
interface DecodedPixels {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

async function decodeToRgba(buffer: Buffer, mimeType: 'image/png' | 'image/jpeg'): Promise<RawImage> {
  await ensureWasm();
  const source = buffer as unknown as ArrayBuffer;
  const decoded = (mimeType === 'image/jpeg'
    ? await decodeJpeg(source)
    : await decodePng(source)) as unknown as DecodedPixels;
  return {
    data: new Uint8Array(decoded.data),
    width: decoded.width,
    height: decoded.height,
  };
}

/**
 * 压缩图片供模型/本地临时文件使用。
 *
 * 编解码组合（按实测选择）：
 * - JPEG 解码：mozjpeg WASM（比 jpeg-js 快约 4.6 倍）；
 * - PNG 解码：squoosh_png WASM（比 pngjs 快约 1.8 倍）；
 * - 缩放：可分离两趟 box filter（纯 JS，比 WASM resize 快约 4.5 倍）；
 * - JPEG 编码：jpeg-js（比 mozjpeg WASM 快约 1.7 倍）；
 * - PNG 编码：squoosh_png WASM（比 pngjs 快约 3 倍，无损）。
 * - 尺寸和体积都已达标的小图只读文件头，直接原样返回；
 * - GIF/WebP/未知格式：原样返回（图片本身已压缩）。
 */
export async function processImage(
  buffer: Buffer,
  contentType: string | undefined,
  options: ProcessImageOptions = {},
): Promise<ProcessedImage> {
  const mimeType = detectImageMimeType(contentType, buffer);
  const original: ProcessedImage = {
    buffer,
    mimeType: mimeType ?? normalizedContentType(contentType),
    extension: extensionForMimeType(mimeType),
    originalBytes: buffer.length,
    compressed: false,
  };
  if (!mimeType || (mimeType !== 'image/jpeg' && mimeType !== 'image/png')) {
    return original;
  }

  const maxDimension = options.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const jpegQuality = options.jpegQuality ?? DEFAULT_JPEG_QUALITY;
  const targetBytes = options.targetBytes ?? DEFAULT_TARGET_BYTES;

  // 快路径：先仅解析文件头宽高（微秒级），尺寸与体积都已达标时直接原样返回，
  // 避免无谓的解码；超大分辨率也在解码前直接拦截。
  const dims = mimeType === 'image/png' ? readPngDimensions(buffer) : readJpegDimensions(buffer);
  if (dims) {
    const { width, height } = dims;
    if (width <= 0 || height <= 0 || width * height > MAX_DECODE_PIXELS) {
      return original;
    }
    if (
      (maxDimension <= 0 || Math.max(width, height) <= maxDimension) &&
      buffer.length <= targetBytes
    ) {
      return { ...original, width, height };
    }
  }

  try {
    const encodeOptions: EncodeOptions = { maxDimension, jpegQuality, targetBytes };
    const encoded =
      mimeType === 'image/jpeg'
        ? await encodeJpegVariants(buffer, encodeOptions)
        : await encodePngVariants(buffer, encodeOptions);
    if (!encoded) return original;
    // 没缩放且没变小就保留原图，避免无意义的重新编码损失。
    if (!encoded.didResize && encoded.buffer.length >= buffer.length) {
      return original;
    }
    return {
      buffer: encoded.buffer,
      mimeType: encoded.mimeType,
      extension: extensionForMimeType(encoded.mimeType),
      width: encoded.width,
      height: encoded.height,
      originalBytes: buffer.length,
      compressed: true,
    };
  } catch {
    // 损坏/超大图片：直接落盘原始字节，不影响消息处理。
    return original;
  }
}

function normalizedContentType(contentType: string | undefined): string {
  const value = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return value || 'application/octet-stream';
}

async function encodeJpegVariants(
  buffer: Buffer,
  options: EncodeOptions,
): Promise<EncodedImage | undefined> {
  const decoded = await decodeToRgba(buffer, 'image/jpeg');
  const { width, height } = decoded;
  if (width <= 0 || height <= 0 || width * height > MAX_DECODE_PIXELS) return undefined;

  const base = fitWithin(width, height, options.maxDimension);
  const baseData =
    base.width === width && base.height === height
      ? decoded.data
      : resizeRgba(decoded.data, width, height, base.width, base.height);
  let best: EncodedImage | undefined;

  for (let index = 0; index < SCALES.length; index++) {
    const scale = SCALES[index]!;
    const targetWidth = Math.max(1, Math.round(base.width * scale));
    const targetHeight = Math.max(1, Math.round(base.height * scale));
    const rung =
      targetWidth === base.width && targetHeight === base.height
        ? baseData
        : resizeRgba(baseData, base.width, base.height, targetWidth, targetHeight);
    const quality = Math.max(45, options.jpegQuality - index * 6);

    const encoded = Buffer.from(
      jpeg.encode({ data: rung, width: targetWidth, height: targetHeight }, quality).data,
    );
    const candidate: EncodedImage = {
      buffer: encoded,
      mimeType: 'image/jpeg',
      width: targetWidth,
      height: targetHeight,
      didResize: targetWidth !== width || targetHeight !== height,
    };
    if (!best || candidate.buffer.length < best.buffer.length) best = candidate;
    if (candidate.buffer.length <= options.targetBytes) break;
  }

  return best;
}

async function encodePngVariants(
  buffer: Buffer,
  options: EncodeOptions,
): Promise<EncodedImage | undefined> {
  const decoded = await decodeToRgba(buffer, 'image/png');
  const { width, height } = decoded;
  if (width <= 0 || height <= 0 || width * height > MAX_DECODE_PIXELS) return undefined;

  const base = fitWithin(width, height, options.maxDimension);
  const baseData =
    base.width === width && base.height === height
      ? decoded.data
      : resizeRgba(decoded.data, width, height, base.width, base.height);
  const opaque = isOpaque(baseData);
  let best: EncodedImage | undefined;

  for (let index = 0; index < SCALES.length; index++) {
    const scale = SCALES[index]!;
    const targetWidth = Math.max(1, Math.round(base.width * scale));
    const targetHeight = Math.max(1, Math.round(base.height * scale));
    const rung =
      targetWidth === base.width && targetHeight === base.height
        ? baseData
        : resizeRgba(baseData, base.width, base.height, targetWidth, targetHeight);
    const didResize = targetWidth !== width || targetHeight !== height;

    // 第一档先试 PNG（截图/线稿可能压得比 JPEG 小）；不透明图的后续档位
    // 直接走 JPEG，不再为无望达标的 PNG 反复编码。
    if (!opaque || index === 0) {
      const encodedPng = await encodePngRgba(rung, targetWidth, targetHeight);
      const candidate: EncodedImage = {
        buffer: encodedPng,
        mimeType: 'image/png',
        width: targetWidth,
        height: targetHeight,
        didResize,
      };
      if (!best || candidate.buffer.length < best.buffer.length) best = candidate;
      if (best.buffer.length <= options.targetBytes) break;
    }

    if (opaque) {
      const quality = Math.max(45, options.jpegQuality - index * 6);
      const encodedJpeg = Buffer.from(
        jpeg.encode({ data: rung, width: targetWidth, height: targetHeight }, quality).data,
      );
      const candidate: EncodedImage = {
        buffer: encodedJpeg,
        mimeType: 'image/jpeg',
        width: targetWidth,
        height: targetHeight,
        didResize,
      };
      if (!best || candidate.buffer.length < best.buffer.length) best = candidate;
      if (best.buffer.length <= options.targetBytes) break;
    }
  }

  return best;
}

async function encodePngRgba(data: Uint8Array, width: number, height: number): Promise<Buffer> {
  const imageData = {
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
    width,
    height,
  };
  const encoded = await encodePng(imageData as unknown as Parameters<typeof encodePng>[0]);
  return Buffer.from(encoded);
}

/** 直接扫描 RGBA 的 alpha 通道判断是否完全不透明。 */
function isOpaque(data: Uint8Array): boolean {
  for (let i = 3; i < data.length; i += 4) {
    if (data[i]! < 255) return false;
  }
  return true;
}

/**
 * 可分离两趟面积平均（box filter）缩放 RGBA；只用于缩小。
 * 纯 JS 实现：在 2400×1600 基准图上比 WASM resize 快约 4.5 倍。
 */
function resizeRgba(
  data: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  // 第一趟：水平缩放 srcWidth -> dstWidth（高度保持 srcHeight），存入 Float32Array。
  const tmp = new Float32Array(srcHeight * dstWidth * 4);
  const scaleX = srcWidth / dstWidth;
  const invScaleX = 1 / scaleX;

  // 预计算每个目标列对应的源范围与边界权重。
  const xStarts = new Int32Array(dstWidth);
  const xEnds = new Int32Array(dstWidth);
  const xFirstW = new Float32Array(dstWidth);
  const xLastW = new Float32Array(dstWidth);
  for (let dx = 0; dx < dstWidth; dx++) {
    const sx0 = dx * scaleX;
    const sx1 = Math.min(srcWidth, sx0 + scaleX);
    const xStart = Math.floor(sx0);
    const xEnd = Math.ceil(sx1);
    xStarts[dx] = xStart;
    xEnds[dx] = xEnd;
    if (xEnd - xStart === 1) {
      xFirstW[dx] = sx1 - sx0;
      xLastW[dx] = 0;
    } else {
      xFirstW[dx] = xStart + 1 - sx0;
      xLastW[dx] = sx1 - (xEnd - 1);
    }
  }

  for (let sy = 0; sy < srcHeight; sy++) {
    const srcRowOffset = sy * srcWidth * 4;
    const tmpRowOffset = sy * dstWidth * 4;
    for (let dx = 0; dx < dstWidth; dx++) {
      const xStart = xStarts[dx]!;
      const xEnd = xEnds[dx]!;
      const last = xEnd - 1;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      const firstW = xFirstW[dx]!;
      const idx0 = srcRowOffset + xStart * 4;
      r += data[idx0]! * firstW;
      g += data[idx0 + 1]! * firstW;
      b += data[idx0 + 2]! * firstW;
      a += data[idx0 + 3]! * firstW;
      for (let sx = xStart + 1; sx < last; sx++) {
        const idx = srcRowOffset + sx * 4;
        r += data[idx]!;
        g += data[idx + 1]!;
        b += data[idx + 2]!;
        a += data[idx + 3]!;
      }
      if (last > xStart) {
        const lastW = xLastW[dx]!;
        const idxL = srcRowOffset + last * 4;
        r += data[idxL]! * lastW;
        g += data[idxL + 1]! * lastW;
        b += data[idxL + 2]! * lastW;
        a += data[idxL + 3]! * lastW;
      }
      const outIdx = tmpRowOffset + dx * 4;
      tmp[outIdx] = r * invScaleX;
      tmp[outIdx + 1] = g * invScaleX;
      tmp[outIdx + 2] = b * invScaleX;
      tmp[outIdx + 3] = a * invScaleX;
    }
  }

  // 第二趟：垂直缩放 srcHeight -> dstHeight。
  const out = new Uint8Array(dstWidth * dstHeight * 4);
  const scaleY = srcHeight / dstHeight;
  const invScaleY = 1 / scaleY;
  const dstRowStride = dstWidth * 4;

  for (let dy = 0; dy < dstHeight; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = Math.min(srcHeight, sy0 + scaleY);
    const yStart = Math.floor(sy0);
    const yEnd = Math.ceil(sy1);
    const lastY = yEnd - 1;
    const firstWY = yEnd - yStart === 1 ? sy1 - sy0 : yStart + 1 - sy0;
    const lastWY = lastY > yStart ? sy1 - lastY : 0;
    const outRowOffset = dy * dstRowStride;

    for (let dx = 0; dx < dstRowStride; dx += 4) {
      const i0 = yStart * dstRowStride + dx;
      let r = tmp[i0]! * firstWY;
      let g = tmp[i0 + 1]! * firstWY;
      let b = tmp[i0 + 2]! * firstWY;
      let a = tmp[i0 + 3]! * firstWY;
      for (let sy = yStart + 1; sy < lastY; sy++) {
        const idx = sy * dstRowStride + dx;
        r += tmp[idx]!;
        g += tmp[idx + 1]!;
        b += tmp[idx + 2]!;
        a += tmp[idx + 3]!;
      }
      if (lastY > yStart) {
        const iL = lastY * dstRowStride + dx;
        r += tmp[iL]! * lastWY;
        g += tmp[iL + 1]! * lastWY;
        b += tmp[iL + 2]! * lastWY;
        a += tmp[iL + 3]! * lastWY;
      }
      const outIdx = outRowOffset + dx;
      out[outIdx] = (r * invScaleY + 0.5) | 0;
      out[outIdx + 1] = (g * invScaleY + 0.5) | 0;
      out[outIdx + 2] = (b * invScaleY + 0.5) | 0;
      out[outIdx + 3] = (a * invScaleY + 0.5) | 0;
    }
  }

  return out;
}

/** 解码后的 RGBA 像素（每像素 4 字节，独立缓冲区）。 */
export interface RgbaImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/**
 * 把 PNG/JPEG 解码成 RGBA 像素，供需要像素级处理的代码（裁剪、缩放、转码）复用。
 * 其他格式返回 undefined，由调用方决定如何提示；超过处理上限时抛错。
 */
export async function decodeRgbaImage(
  buffer: Buffer,
  contentType?: string,
): Promise<RgbaImage | undefined> {
  const mimeType = detectImageMimeType(contentType, buffer);
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') return undefined;
  const decoded = await decodeToRgba(buffer, mimeType);
  if (
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.width * decoded.height > MAX_DECODE_PIXELS
  ) {
    throw new Error(
      `图片分辨率过大（${decoded.width}x${decoded.height}），超过 ${MAX_DECODE_PIXELS} 像素处理上限`,
    );
  }
  return decoded;
}

/** 把 RGBA 像素编码成 PNG 或 JPEG；JPEG 没有透明通道，调用方需先按背景色合成。 */
export async function encodeRgbaImage(
  image: RgbaImage,
  format: 'png' | 'jpeg',
  quality: number = DEFAULT_JPEG_QUALITY,
): Promise<Buffer> {
  if (format === 'png') {
    // 直接编码 PNG 时也需要先初始化 squoosh_png（不再依赖之前的解码路径）。
    await ensureWasm();
    return encodePngRgba(image.data, image.width, image.height);
  }
  const encoded = jpeg.encode(
    { data: image.data, width: image.width, height: image.height },
    quality,
  );
  return Buffer.from(encoded.data);
}

/** 缩放 RGBA 像素：缩小是面积平均，放大退化为最近邻。 */
export function resizeRgbaImage(image: RgbaImage, width: number, height: number): RgbaImage {
  if (width === image.width && height === image.height) return image;
  return {
    data: resizeRgba(image.data, image.width, image.height, width, height),
    width,
    height,
  };
}

function readPngDimensions(buffer: Buffer): Dimensions | undefined {
  if (buffer.length < 24) return undefined;
  if (
    buffer[0] !== 0x89 ||
    buffer[1] !== 0x50 ||
    buffer[2] !== 0x4e ||
    buffer[3] !== 0x47 ||
    buffer[12] !== 0x49 ||
    buffer[13] !== 0x48 ||
    buffer[14] !== 0x44 ||
    buffer[15] !== 0x52
  ) {
    return undefined;
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function readJpegDimensions(buffer: Buffer): Dimensions | undefined {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined;
  let offset = 2;
  const len = buffer.length;
  while (offset + 3 < len) {
    if (buffer[offset] !== 0xff) return undefined;
    while (offset < len && buffer[offset] === 0xff) offset++;
    if (offset >= len) return undefined;
    const marker = buffer[offset++]!;
    // 独立无长度段：SOI/EOI/RST0-7/TEM
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xda) return undefined; // SOS：进入扫描数据，未找到 SOF
    if (offset + 1 >= len) return undefined;
    const segLen = buffer.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > len) return undefined;
    // SOF0..SOF15（排除 DHT=0xC4, JPG=0xC8, DAC=0xCC）
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (offset + 7 > len) return undefined;
      return {
        height: buffer.readUInt16BE(offset + 3),
        width: buffer.readUInt16BE(offset + 5),
      };
    }
    offset += segLen;
  }
  return undefined;
}

function fitWithin(
  width: number,
  height: number,
  maxDimension: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (maxDimension <= 0 || longest <= maxDimension) return { width, height };
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)}MB`;
}
