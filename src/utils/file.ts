import { cleanText } from './text.js';

/** 文件在上下文里的压缩表示：默认只保留前 N 个字符。 */
export interface FileContentPreview {
  /** 本地临时文件路径；没有落盘时不传。 */
  path?: string;
  /** 已截断的文本预览。 */
  preview?: string;
  /** 文件内容是否比预览更长。 */
  truncated?: boolean;
}

export interface TextPreview {
  /** 前 maxChars 个字符。 */
  text: string;
  /** 是否识别为文本文件。 */
  isText: boolean;
  /** 原文是否还有更多内容。 */
  truncated: boolean;
}

const TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'log', 'csv', 'tsv',
  'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'properties', 'env', 'xml', 'html', 'htm', 'xhtml', 'css', 'scss', 'sass',
  'less', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue',
  'svelte', 'py', 'pyi', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts',
  'scala', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'm',
  'mm', 'pl', 'lua', 'r', 'jl', 'dart', 'ex', 'exs', 'erl', 'hrl', 'hs',
  'clj', 'cljs', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql',
  'graphql', 'gql', 'proto', 'diff', 'patch', 'tex', 'bib', 'srt', 'vtt',
  'ass', 'ipynb', 'svg',
]);

/** 常见无扩展名文本文件。 */
const TEXT_FILE_NAMES = new Set([
  'makefile', 'dockerfile', 'license', 'readme', 'changelog', 'procfile',
  'gemfile', 'rakefile', 'vagrantfile', 'gitignore', 'dockerignore',
  'editorconfig', 'npmrc', 'nvmrc',
]);

/** 明显不是文本的扩展名；即使是 UTF-8 可解码的二进制也直接跳过。 */
const BINARY_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'rtf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'zst', 'jar',
  'war', 'apk', 'ipa', 'dmg', 'iso', 'exe', 'dll', 'so', 'dylib', 'bin',
  'dat', 'db', 'sqlite', 'sqlite3', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'bmp', 'tif', 'tiff', 'ico', 'heic', 'avif', 'mp3', 'wav', 'flac', 'aac',
  'ogg', 'opus', 'm4a', 'wma', 'mp4', 'mov', 'avi', 'mkv', 'webm', 'flv',
  'wmv', 'm4v', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'class', 'pyc', 'o',
  'a', 'lib', 'obj', 'psd', 'sketch', 'fig',
]);

const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/graphql',
  'application/x-httpd-php',
  'application/x-sh',
  'application/x-csh',
  'application/x-tex',
  'application/x-ndjson',
  'application/csv',
]);

/** 默认预览字符数：文件很大时只看开头，避免占满上下文。 */
export const DEFAULT_FILE_PREVIEW_CHARS = 100;

/**
 * 提取文件开头 maxChars 个字符，供「会话列表 / 富文本」这类紧凑展示使用。
 *
 * 只解码开头一小段字节（UTF-8 最多 4 字节/字符），大文件不会被整个读进内存；
 * 识别为二进制（PDF/Office/图片等）时返回 isText=false，不产生误导性的乱码预览。
 */
export function extractTextPreview(
  buffer: Buffer,
  contentType: string | undefined,
  fileName: string | undefined,
  maxChars: number = DEFAULT_FILE_PREVIEW_CHARS,
): TextPreview {
  const limit = Math.max(1, Math.floor(maxChars));
  if (!isTextFile(buffer, contentType, fileName)) {
    return { text: '', isText: false, truncated: false };
  }
  return decodeHead(buffer, limit);
}

/** 按扩展名 / MIME / 字节特征判断是否值得当作文本读取。 */
export function isTextFile(
  buffer: Buffer,
  contentType: string | undefined,
  fileName: string | undefined,
): boolean {
  if (buffer.length === 0) return true;
  // UTF-16 文本天然带 NUL 字节；先按 BOM 放行，避免被当成二进制。
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return true;
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return true;
  const head = buffer.length > 1024 ? buffer.subarray(0, 1024) : buffer;
  // NUL 或大量控制字符是最可靠的二进制信号，优先于可能不准的扩展名。
  if (looksBinary(head)) return false;

  const extension = fileExtension(fileName);
  if (extension && TEXT_EXTENSIONS.has(extension)) return true;
  if (extension && BINARY_EXTENSIONS.has(extension)) return false;

  const mimeType = normalizeContentType(contentType);
  if (TEXT_MIME_TYPES.has(mimeType) || mimeType.startsWith('text/')) return true;
  if (
    mimeType.startsWith('image/') ||
    mimeType.startsWith('audio/') ||
    mimeType.startsWith('video/') ||
    mimeType === 'application/pdf' ||
    mimeType === 'application/zip' ||
    mimeType === 'application/octet-stream'
  ) {
    // octet-stream 很常见，但走到这里说明字节特征不像二进制；继续按文本处理。
    if (mimeType === 'application/octet-stream') return true;
    return false;
  }
  return true;
}

function decodeHead(buffer: Buffer, maxChars: number): TextPreview {
  if (buffer.length === 0) return { text: '', isText: true, truncated: false };

  // BOM：UTF-8 / UTF-16。飞书下载接口的 content-type 经常不可靠，以字节为准。
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return decodeWith('utf-8', buffer.subarray(3), maxChars * 4 + 4, maxChars);
  }
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return decodeWith('utf-16le', buffer.subarray(2), maxChars * 2 + 2, maxChars);
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    return decodeWith('utf-16be', buffer.subarray(2), maxChars * 2 + 2, maxChars);
  }
  return decodeWith('utf-8', buffer, maxChars * 4 + 4, maxChars);
}

const DECODERS = {
  'utf-8': new TextDecoder('utf-8', { fatal: false }),
  'utf-16le': new TextDecoder('utf-16le', { fatal: false }),
  'utf-16be': new TextDecoder('utf-16be', { fatal: false }),
} as const;

function decodeWith(
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be',
  buffer: Buffer,
  maxBytes: number,
  maxChars: number,
): TextPreview {
  const head = buffer.length > maxBytes ? buffer.subarray(0, maxBytes) : buffer;
  const headIsPartial = head.length < buffer.length;
  let text = DECODERS[encoding].decode(head);
  // 字节截断可能把一个多字节字符切成两半，丢掉末尾的替换字符。
  if (headIsPartial && text.endsWith('�')) text = text.slice(0, -1);
  text = cleanText(text);
  const truncated = headIsPartial || text.length > maxChars;
  return { text: text.slice(0, maxChars), isText: true, truncated };
}

function looksBinary(head: Buffer): boolean {
  const len = head.length;
  let control = 0;
  for (let i = 0; i < len; i++) {
    const byte = head[i]!;
    if (byte === 0) return true;
    // 允许 \t \n \v \f \r 和 ANSI 日志里的 ESC（0x1b）。
    if (byte < 0x20 && (byte < 0x09 || byte > 0x0d) && byte !== 0x1b) control += 1;
  }
  return control / len > 0.05;
}

function fileExtension(fileName: string | undefined): string | undefined {
  const name = fileName?.trim();
  if (!name) return undefined;
  const base = name.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot >= 0) {
    const extension = base.slice(dot + 1).toLowerCase();
    return extension || undefined;
  }
  return TEXT_FILE_NAMES.has(base.toLowerCase()) ? 'txt' : undefined;
}

function normalizeContentType(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}
