import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Lark } from '../lark/index.js';
import { errorMessage } from './async.js';
import { processImage, type ProcessedImage } from './image.js';
import type { Logger } from './log.js';

export interface ImageFile {
  imageKey: string;
  /** 临时文件绝对路径。 */
  path: string;
  mimeType: string;
  bytes: number;
  originalBytes: number;
  width?: number;
  height?: number;
  compressed: boolean;
}

export interface ImageSource {
  imageKey: string;
  /** 用于按 message resource 兜底下载。 */
  messageId?: string;
}

export interface ImageFileStoreOptions {
  /** 临时目录；默认 os.tmpdir()/larkfaas-images。 */
  dir?: string;
  maxDimension?: number;
  jpegQuality?: number;
  targetBytes?: number;
  /** 单张图片下载上限。 */
  maxDownloadBytes?: number;
  /** 临时文件保留时间。默认 24h。 */
  ttlMs?: number;
  /** 内存里最多缓存多少个 ImageFile 元数据。 */
  maxCached?: number;
  logger?: Logger;
}

/**
 * 把飞书图片下载、压缩并落到本地临时文件。
 *
 * 同一个 image_key 在进程内只下载/压缩一次；失败不会缓存，下次还能重试。
 * 工具和入站消息共用这个 store，因此历史图片、富文本图片、当前消息图片
 * 都会得到稳定且相同的临时路径。
 */
export class ImageFileStore {
  readonly dir: string;
  readonly maxDownloadBytes: number;
  private readonly maxDimension: number;
  private readonly jpegQuality: number;
  private readonly targetBytes: number;
  private readonly ttlMs: number;
  private readonly maxCached: number;
  private readonly logger?: Logger;
  private readonly cache = new Map<string, ImageFile>();
  private readonly cachedAt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<ImageFile>>();
  private pruneTimer?: NodeJS.Timeout;

  constructor(options: ImageFileStoreOptions = {}) {
    this.dir = options.dir?.trim() || path.join(os.tmpdir(), 'larkfaas-images');
    this.maxDimension = options.maxDimension ?? 1600;
    this.jpegQuality = options.jpegQuality ?? 82;
    this.targetBytes = options.targetBytes ?? 1_500_000;
    this.maxDownloadBytes = options.maxDownloadBytes ?? 5 * 1024 * 1024;
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    this.maxCached = options.maxCached ?? 512;
    if (options.logger) this.logger = options.logger;
  }

  /**
   * 已经落盘的图片；不会触发下载。
   * 缓存项超过 TTL 或文件已被外部清理时视为失效并逐出，返回 undefined。
   */
  get(imageKey: string): ImageFile | undefined {
    const cached = this.cache.get(imageKey);
    if (!cached) return undefined;
    if (this.isStale(imageKey, cached)) {
      this.cache.delete(imageKey);
      this.cachedAt.delete(imageKey);
      return undefined;
    }
    return cached;
  }

  /** 下载 + 压缩 + 写入临时文件；同一 key 并发调用共享同一个 Promise。 */
  async load(lark: Lark, source: ImageSource): Promise<ImageFile> {
    const pending = this.inflight.get(source.imageKey);
    if (pending) return pending;
    const cached = this.cache.get(source.imageKey);
    if (cached) {
      if (await this.isUsable(source.imageKey, cached)) return cached;
      this.cache.delete(source.imageKey);
      this.cachedAt.delete(source.imageKey);
      const raced = this.inflight.get(source.imageKey);
      if (raced) return raced;
    }

    const promise = this.downloadAndStore(lark, source).finally(() => {
      this.inflight.delete(source.imageKey);
    });
    this.inflight.set(source.imageKey, promise);
    return promise;
  }

  /**
   * 批量准备图片路径。按 limit 截断，单张失败只记日志，不阻塞其它图片。
   * 返回 image_key → ImageFile。
   */
  async loadMany(
    lark: Lark,
    sources: ImageSource[],
    options: { limit?: number } = {},
  ): Promise<Map<string, ImageFile>> {
    const unique = new Map<string, ImageSource>();
    for (const source of sources) {
      if (source.imageKey && !unique.has(source.imageKey)) {
        unique.set(source.imageKey, source);
      }
    }
    const limit = Math.max(0, options.limit ?? unique.size);
    const selected = [...unique.values()].slice(0, limit);
    const result = new Map<string, ImageFile>();
    if (selected.length === 0) return result;

    const concurrency = Math.min(6, selected.length);
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      for (;;) {
        const index = cursor++;
        const source = selected[index];
        if (!source) return;
        try {
          const file = await this.load(lark, source);
          result.set(source.imageKey, file);
        } catch (error) {
          this.logger?.debug('image download failed', {
            imageKey: source.imageKey,
            messageId: source.messageId ?? null,
            error: errorMessage(error),
          });
        }
      }
    });
    await Promise.all(workers);
    return result;
  }

  /** 把已知字节写入临时文件（测试 / 业务侧已有 buffer 时使用）。 */
  async fromBuffer(
    imageKey: string,
    buffer: Buffer,
    contentType: string | undefined,
  ): Promise<ImageFile> {
    const processed = await processImage(buffer, contentType, {
      maxDimension: this.maxDimension,
      jpegQuality: this.jpegQuality,
      targetBytes: this.targetBytes,
    });
    return this.persist(imageKey, processed);
  }

  private async downloadAndStore(lark: Lark, source: ImageSource): Promise<ImageFile> {
    let resource;
    try {
      resource = await lark.im.downloadImageByKey(source.imageKey, {
        maxBytes: this.maxDownloadBytes,
      });
    } catch (error) {
      if (!source.messageId) throw error;
      this.logger?.debug('download by image_key failed, falling back to message resource', {
        imageKey: source.imageKey,
        messageId: source.messageId,
        error: errorMessage(error),
      });
      resource = await lark.im.downloadResource(source.messageId, source.imageKey, 'image', {
        maxBytes: this.maxDownloadBytes,
      });
    }

    const processed = await processImage(resource.buffer, resource.contentType, {
      maxDimension: this.maxDimension,
      jpegQuality: this.jpegQuality,
      targetBytes: this.targetBytes,
    });
    return this.persist(source.imageKey, processed);
  }

  private async persist(imageKey: string, processed: ProcessedImage): Promise<ImageFile> {
    this.startPruneOnce();
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(this.dir, fileNameFor(imageKey, processed.extension));
    await writeFile(filePath, processed.buffer, { mode: 0o600 });
    const file: ImageFile = {
      imageKey,
      path: filePath,
      mimeType: processed.mimeType,
      bytes: processed.buffer.length,
      originalBytes: processed.originalBytes,
      ...(processed.width ? { width: processed.width } : {}),
      ...(processed.height ? { height: processed.height } : {}),
      compressed: processed.compressed,
    };
    this.remember(file);
    this.logger?.debug('image stored', {
      imageKey,
      path: filePath,
      bytes: file.bytes,
      originalBytes: file.originalBytes,
      compressed: file.compressed,
    });
    return file;
  }

  private remember(file: ImageFile): void {
    this.cache.delete(file.imageKey);
    this.cache.set(file.imageKey, file);
    this.cachedAt.set(file.imageKey, Date.now());
    while (this.cache.size > this.maxCached) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.cache.delete(oldest);
      this.cachedAt.delete(oldest);
    }
  }

  /** 缓存项是否过期或其文件已被清理（基于登记时间 + 文件存在性）。 */
  private isStale(imageKey: string, file: ImageFile): boolean {
    const storedAt = this.cachedAt.get(imageKey);
    if (storedAt === undefined || Date.now() - storedAt > this.ttlMs) return true;
    return !existsSync(file.path);
  }

  private async isUsable(imageKey: string, file: ImageFile): Promise<boolean> {
    const storedAt = this.cachedAt.get(imageKey);
    if (storedAt === undefined || Date.now() - storedAt > this.ttlMs) return false;
    try {
      return (await stat(file.path)).isFile();
    } catch {
      return false;
    }
  }

  /**
   * 首次落盘时立即清理一次过期文件，此后周期性清理（间隔不超过 1 小时、
   * 不小于 60 秒），保证长时间运行的进程不会只在启动时清一次而无限积压。
   * 清理同时逐出已过期/文件缺失的缓存项，避免返回指向已删文件的路径。
   */
  private startPruneOnce(): void {
    if (this.pruneTimer) return;
    const run = () =>
      void this.prune().catch((error) => {
        this.logger?.debug('image temp prune failed', { dir: this.dir, error: errorMessage(error) });
      });
    run();
    const intervalMs = Math.min(Math.max(60_000, this.ttlMs), 60 * 60 * 1000);
    this.pruneTimer = setInterval(run, intervalMs);
    this.pruneTimer.unref?.();
  }

  private async prune(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const entries = await readdir(this.dir);
    const now = Date.now();
    await Promise.all(
      entries.map(async (name) => {
        const filePath = path.join(this.dir, name);
        try {
          const info = await stat(filePath);
          if (info.isFile() && now - info.mtimeMs > this.ttlMs) {
            await unlink(filePath);
          }
        } catch {
          // 并发删除/文件消失都忽略。
        }
      }),
    );
    for (const [imageKey, file] of [...this.cache]) {
      if (this.isStale(imageKey, file)) {
        this.cache.delete(imageKey);
        this.cachedAt.delete(imageKey);
      }
    }
  }
}

function fileNameFor(imageKey: string, extension: string): string {
  const safe = imageKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'image';
  const hash = createHash('sha1').update(imageKey).digest('hex').slice(0, 8);
  return `${safe}-${hash}.${extension}`;
}
