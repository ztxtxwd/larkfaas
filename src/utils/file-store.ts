import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Lark } from '../lark/index.js';
import { errorMessage } from './async.js';
import {
  DEFAULT_FILE_PREVIEW_CHARS,
  extractTextPreview,
  type FileContentPreview,
  type TextPreview,
} from './file.js';
import type { Logger } from './log.js';

export interface FileFile {
  fileKey: string;
  fileName?: string;
  /** 临时文件绝对路径。 */
  path: string;
  mimeType: string;
  bytes: number;
  originalBytes: number;
  /** 是否识别为文本文件（可解析出文本预览）。 */
  isText: boolean;
  /** 已截断到 previewChars 的文本预览；二进制文件为空串。 */
  preview: string;
  /** 原文是否比预览更长。 */
  truncated: boolean;
}

export interface FileSource {
  fileKey: string;
  /** 飞书文件资源必须通过 message resource 接口下载。 */
  messageId: string;
  fileName?: string;
}

export interface FileFileStoreOptions {
  /** 临时目录；默认 os.tmpdir()/larkfaas-files。 */
  dir?: string;
  /** 上下文预览最多保留多少字符。默认 100。 */
  previewChars?: number;
  /** 单个文件下载上限。 */
  maxDownloadBytes?: number;
  /** 临时文件保留时间。默认 24h。 */
  ttlMs?: number;
  /** 内存里最多缓存多少个 FileFile 元数据。 */
  maxCached?: number;
  logger?: Logger;
}

/**
 * 把飞书文件下载并落到本地临时文件，同时提取前 N 个字符作为上下文预览。
 *
 * 和 ImageFileStore 一样按 file_key 去重：同一份文件在进程内只下载一次。
 * 预览只解码文件开头一小段，大文件不会因为读取预览而占满内存或上下文。
 */
export class FileFileStore {
  readonly dir: string;
  readonly previewChars: number;
  readonly maxDownloadBytes: number;
  private readonly ttlMs: number;
  private readonly maxCached: number;
  private readonly logger?: Logger;
  private readonly cache = new Map<string, FileFile>();
  private readonly cachedAt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<FileFile>>();
  private pruneTimer?: NodeJS.Timeout;

  constructor(options: FileFileStoreOptions = {}) {
    this.dir = options.dir?.trim() || path.join(os.tmpdir(), 'larkfaas-files');
    this.previewChars = options.previewChars ?? DEFAULT_FILE_PREVIEW_CHARS;
    this.maxDownloadBytes = options.maxDownloadBytes ?? 30 * 1024 * 1024;
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    this.maxCached = options.maxCached ?? 256;
    if (options.logger) this.logger = options.logger;
  }

  /**
   * 已经落盘的文件；不会触发下载。
   * 缓存项超过 TTL 或文件已被外部清理时视为失效并逐出，返回 undefined。
   */
  get(fileKey: string): FileFile | undefined {
    const cached = this.cache.get(fileKey);
    if (!cached) return undefined;
    if (this.isStale(fileKey, cached)) {
      this.cache.delete(fileKey);
      this.cachedAt.delete(fileKey);
      return undefined;
    }
    return cached;
  }

  /** 下载 + 落盘 + 提取预览；同一 key 并发调用共享同一个 Promise。 */
  async load(lark: Lark, source: FileSource): Promise<FileFile> {
    const pending = this.inflight.get(source.fileKey);
    if (pending) return pending;
    const cached = this.cache.get(source.fileKey);
    if (cached) {
      if (await this.isUsable(source.fileKey, cached)) return cached;
      this.cache.delete(source.fileKey);
      this.cachedAt.delete(source.fileKey);
      const raced = this.inflight.get(source.fileKey);
      if (raced) return raced;
    }

    const promise = this.downloadAndStore(lark, source).finally(() => {
      this.inflight.delete(source.fileKey);
    });
    this.inflight.set(source.fileKey, promise);
    return promise;
  }

  /**
   * 批量准备文件。按 limit 截断，单个失败只记日志，不阻塞其它文件。
   * 返回 file_key → FileFile。
   */
  async loadMany(
    lark: Lark,
    sources: FileSource[],
    options: { limit?: number } = {},
  ): Promise<Map<string, FileFile>> {
    const unique = new Map<string, FileSource>();
    for (const source of sources) {
      if (source.fileKey && source.messageId && !unique.has(source.fileKey)) {
        unique.set(source.fileKey, source);
      }
    }
    const limit = Math.max(0, options.limit ?? unique.size);
    const selected = [...unique.values()].slice(0, limit);
    const result = new Map<string, FileFile>();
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
          result.set(source.fileKey, file);
        } catch (error) {
          this.logger?.debug('file download failed', {
            fileKey: source.fileKey,
            messageId: source.messageId,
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
    fileKey: string,
    buffer: Buffer,
    contentType: string | undefined,
    fileName?: string,
  ): Promise<FileFile> {
    return this.persist(fileKey, fileName, buffer, contentType);
  }

  /** 按需重新读取本地文件，返回最多 maxChars 个字符。 */
  async readText(file: FileFile, maxChars: number): Promise<TextPreview> {
    const buffer = await readFile(file.path);
    return extractTextPreview(buffer, file.mimeType, file.fileName, maxChars);
  }

  private async downloadAndStore(lark: Lark, source: FileSource): Promise<FileFile> {
    const resource = await lark.im.downloadResource(source.messageId, source.fileKey, 'file', {
      maxBytes: this.maxDownloadBytes,
    });
    const fileName = source.fileName ?? resource.fileName;
    return this.persist(source.fileKey, fileName, resource.buffer, resource.contentType);
  }

  private async persist(
    fileKey: string,
    fileName: string | undefined,
    buffer: Buffer,
    contentType: string | undefined,
  ): Promise<FileFile> {
    this.startPruneOnce();
    const mimeType = normalizedContentType(contentType);
    const preview = extractTextPreview(buffer, contentType, fileName, this.previewChars);

    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(this.dir, fileNameFor(fileKey, fileName));
    await writeFile(filePath, buffer, { mode: 0o600 });

    const file: FileFile = {
      fileKey,
      ...(fileName ? { fileName } : {}),
      path: filePath,
      mimeType,
      bytes: buffer.length,
      originalBytes: buffer.length,
      isText: preview.isText,
      preview: preview.text,
      truncated: preview.truncated,
    };
    this.remember(file);
    this.logger?.debug('file stored', {
      fileKey,
      fileName: fileName ?? null,
      path: filePath,
      bytes: file.bytes,
      isText: file.isText,
      previewChars: file.preview.length,
      truncated: file.truncated,
    });
    return file;
  }

  private remember(file: FileFile): void {
    this.cache.delete(file.fileKey);
    this.cache.set(file.fileKey, file);
    this.cachedAt.set(file.fileKey, Date.now());
    while (this.cache.size > this.maxCached) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.cache.delete(oldest);
      this.cachedAt.delete(oldest);
    }
  }

  /** 缓存项是否过期或其文件已被清理（基于登记时间 + 文件存在性）。 */
  private isStale(fileKey: string, file: FileFile): boolean {
    const storedAt = this.cachedAt.get(fileKey);
    if (storedAt === undefined || Date.now() - storedAt > this.ttlMs) return true;
    return !existsSync(file.path);
  }

  private async isUsable(fileKey: string, file: FileFile): Promise<boolean> {
    const storedAt = this.cachedAt.get(fileKey);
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
        this.logger?.debug('file temp prune failed', { dir: this.dir, error: errorMessage(error) });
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
    for (const [fileKey, file] of [...this.cache]) {
      if (this.isStale(fileKey, file)) {
        this.cache.delete(fileKey);
        this.cachedAt.delete(fileKey);
      }
    }
  }
}

/** 把 FileFile 转成消息占位符可用的 path + 预览。 */
export function filePreviewInfo(file: FileFile): FileContentPreview {
  return {
    path: file.path,
    ...(file.isText ? { preview: file.preview, truncated: file.truncated } : {}),
  };
}

function fileNameFor(fileKey: string, fileName: string | undefined): string {
  const hash = createHash('sha1').update(fileKey).digest('hex').slice(0, 8);
  const base = path.basename((fileName ?? '').trim() || 'file');
  const extension = path.extname(base).toLowerCase().replace(/[^\p{L}\p{N}.]/gu, '').slice(0, 16);
  const stem = base
    .slice(0, base.length - path.extname(base).length)
    .replace(/[^\p{L}\p{N}_-]/gu, '_')
    .slice(0, 48) || 'file';
  return `${stem}-${hash}${extension}`;
}

function normalizedContentType(contentType: string | undefined): string {
  const value = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return value || 'application/octet-stream';
}
