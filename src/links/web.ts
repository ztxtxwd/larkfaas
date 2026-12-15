import { randomUUID } from 'node:crypto';
import { errorMessage } from '../utils/async.js';
import { assertPublicUrl as assertSharedPublicUrl, fetchPinned } from '../utils/http.js';
import { detectImageMimeType } from '../utils/image.js';
import type { Logger } from '../utils/log.js';

export interface WebFetcherOptions {
  timeoutMs: number;
  maxBytes: number;
  /** 单个图片响应上限；默认与 maxBytes 相同。 */
  maxImageBytes?: number;
  maxTextChars: number;
  allowPrivateUrls: boolean;
  userAgent?: string;
  logger?: Logger;
  /** 测试注入。 */
  fetchImpl?: typeof fetch;
}

export interface WebImageRef {
  url: string;
  alt?: string;
}

export interface WebPage {
  /** 请求的 URL。 */
  url: string;
  /** 跟随重定向后的最终 URL。 */
  finalUrl: string;
  title?: string;
  description?: string;
  text: string;
  contentType?: string;
  /** HTML 里出现的图片（绝对 URL）。 */
  images: WebImageRef[];
  truncated: boolean;
  /** 非 HTML/文本资源时给出说明，text 为空。 */
  unsupported?: string;
  /** URL 本身就是图片时保留原始字节，供 lark_read_url 落盘/查看。 */
  image?: { buffer: Buffer; mimeType: string };
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/**
 * 抓取普通网页并提取可读正文。
 *
 * 只做服务端 HTML 解析，不执行 JavaScript；SPA 站点可能只能拿到标题和骨架。
 * 通过手动跟随重定向，每一跳都重新做内网地址检查，避免被重定向到元数据服务。
 */
export class WebFetcher {
  private readonly fetchImpl: typeof fetch;
  private readonly hasInjectedFetch: boolean;
  private readonly userAgent: string;
  private readonly maxImageBytes: number;

  constructor(private readonly options: WebFetcherOptions) {
    this.hasInjectedFetch = options.fetchImpl !== undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.userAgent = options.userAgent?.trim() || DEFAULT_USER_AGENT;
    this.maxImageBytes = Math.max(options.maxBytes, options.maxImageBytes ?? options.maxBytes);
  }

  async fetch(rawUrl: string): Promise<WebPage> {
    let current: URL;
    try {
      current = new URL(rawUrl);
    } catch {
      throw new Error(`不是合法的 URL：${rawUrl}`);
    }

    for (let hop = 0; hop < 4; hop++) {
      // 注入 fetchImpl（测试）时走旧路径；默认用钉住解析结果的直连，
      // 校验与连接共用同一份解析结果，消除 DNS rebinding 窗口。
      // 钉住模式下先按图片上限缓冲，再由下方按类型上限复检，
      // 内存占用至多到图片上限（默认 10MB），不会绕过最终上限检查。
      const controller = this.hasInjectedFetch ? new AbortController() : undefined;
      const timer = controller
        ? setTimeout(() => controller.abort(), this.options.timeoutMs)
        : undefined;
      try {
        let response: Response;
        if (this.hasInjectedFetch) {
          await assertPublicUrl(current, this.options.allowPrivateUrls);
          try {
            response = await this.fetchImpl(current, {
              method: 'GET',
              redirect: 'manual',
              signal: controller!.signal,
              headers: {
                'user-agent': this.userAgent,
                accept:
                  'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.7,*/*;q=0.5',
                'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
              },
            });
          } catch (error) {
            if (controller!.signal.aborted) {
              throw new Error(`读取超时（${this.options.timeoutMs}ms）：${current.hostname}`);
            }
            throw new Error(`读取失败：${errorMessage(error)}`);
          }
        } else {
          response = await fetchPinned(current, {
            timeoutMs: this.options.timeoutMs,
            maxBytes: this.maxImageBytes,
            headers: {
              'user-agent': this.userAgent,
              accept:
                'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.7,*/*;q=0.5',
              'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
            },
            allowPrivate: this.options.allowPrivateUrls,
            deniedMessage: (host) =>
              `拒绝读取内网地址：${host}（如确需访问，设置 LARK_LINK_ALLOW_PRIVATE_URLS=true）`,
            timeoutMessage: `读取超时（${this.options.timeoutMs}ms）：${current.hostname}`,
            tooLargeMessage: (limit) => `资源过大（> ${formatBytes(limit)}）`,
            failurePrefix: '读取失败',
          });
        }

        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          const location = response.headers.get('location');
          if (!location) throw new Error(`读取失败：HTTP ${response.status} 缺少 Location`);
          try {
            current = new URL(location, current);
          } catch {
            throw new Error(`读取失败：非法重定向地址 ${location}`);
          }
          if (current.protocol !== 'http:' && current.protocol !== 'https:') {
            throw new Error(`读取失败：不支持重定向到 ${current.protocol}`);
          }
          continue;
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`读取失败：HTTP ${response.status} ${response.statusText}`.trim());
        }

        const headerMime =
          (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        const maxBytes = headerMime.startsWith('image/')
          ? this.maxImageBytes
          : this.options.maxBytes;
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(
            `资源过大（${formatBytes(declared)} > ${formatBytes(maxBytes)}）`,
          );
        }

        const buffer = await readBodyLimited(
          response,
          maxBytes,
          headerMime.startsWith('image/') ? '图片' : '网页',
        );
        return this.parse(current, response, buffer);
      } catch (error) {
        if (controller?.signal.aborted) {
          throw new Error(`读取超时（${this.options.timeoutMs}ms）：${current.hostname}`);
        }
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    throw new Error('读取失败：重定向次数过多');
  }

  private parse(current: URL, response: Response, buffer: Buffer): WebPage {
    const rawContentType = response.headers.get('content-type') ?? undefined;
    const mime = (rawContentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const head = buffer.subarray(0, 512).toString('latin1');
    const looksHtml = /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(head);
    const isHtml = mime.includes('html') || mime.includes('xhtml') || (!mime && looksHtml);
    const isXml = mime === 'application/xml' || mime === 'text/xml';
    const isText =
      isHtml ||
      isXml ||
      mime.startsWith('text/') ||
      mime === 'application/json' ||
      mime.endsWith('+json') ||
      mime === 'application/javascript' ||
      mime === 'application/x-ndjson';

    if (!isText) {
      const imageMime = mime.startsWith('image/')
        ? mime
        : detectImageMimeType(rawContentType, buffer);
      if (imageMime) {
        return {
          url: current.toString(),
          finalUrl: current.toString(),
          text: '',
          images: [],
          ...(rawContentType ? { contentType: rawContentType } : {}),
          truncated: false,
          unsupported: `这是一张图片（${imageMime}），需要查看时调用 lark_read_url`,
          image: { buffer, mimeType: imageMime },
        };
      }
      const label = mime || '未知类型';
      return {
        url: current.toString(),
        finalUrl: current.toString(),
        text: '',
        images: [],
        ...(rawContentType ? { contentType: rawContentType } : {}),
        truncated: false,
        unsupported: isReadableBinary(mime)
          ? `链接返回的是 ${label} 文件，暂不支持直接解析正文`
          : `链接返回的是 ${label}，不是可读网页`,
      };
    }

    const decoded = decodeBody(buffer, rawContentType, isHtml);
    if (isHtml) {
      const parsed = htmlToMarkdown(decoded, current);
      const limit = this.options.maxTextChars;
      return {
        url: current.toString(),
        finalUrl: current.toString(),
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.description ? { description: parsed.description } : {}),
        text: truncateText(parsed.text, limit).text,
        images: parsed.images,
        ...(rawContentType ? { contentType: rawContentType } : {}),
        truncated: parsed.text.length > limit,
      };
    }

    const text = decoded.trim();
    const limited = truncateText(text, this.options.maxTextChars);
    return {
      url: current.toString(),
      finalUrl: current.toString(),
      text: limited.text,
      images: [],
      ...(rawContentType ? { contentType: rawContentType } : {}),
      truncated: limited.truncated,
    };
  }
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

function isReadableBinary(mime: string): boolean {
  return (
    mime === 'application/pdf' ||
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/') ||
    mime === 'application/octet-stream' ||
    mime.includes('word') ||
    mime.includes('excel') ||
    mime.includes('powerpoint')
  );
}

/** 按 Content-Type / HTML meta 里的 charset 解码；失败时退回 UTF-8。 */
export function decodeBody(
  buffer: Buffer,
  contentType?: string,
  isHtml = false,
): string {
  let charset = charsetFromContentType(contentType);
  if (!charset && isHtml) {
    const head = buffer.subarray(0, 4096).toString('latin1');
    charset =
      /<meta[^>]+charset=["']?\s*([A-Za-z0-9._-]+)/i.exec(head)?.[1] ??
      /<meta[^>]+content=["'][^"']*charset=([A-Za-z0-9._-]+)/i.exec(head)?.[1] ??
      undefined;
  }
  const label = normalizeCharset(charset);
  let text: string;
  try {
    text = new TextDecoder(label).decode(buffer);
  } catch {
    text = new TextDecoder('utf-8').decode(buffer);
  }
  return text.replace(/^﻿/, '');
}

function charsetFromContentType(contentType: string | undefined): string | undefined {
  if (!contentType) return undefined;
  return /charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)/i.exec(contentType)?.[1];
}

function normalizeCharset(charset: string | undefined): string {
  const value = (charset ?? 'utf-8').trim().toLowerCase();
  if (value === 'utf8' || value === 'utf-8') return 'utf-8';
  if (value === 'gb2312' || value === 'gbk' || value === 'x-gbk') return 'gbk';
  if (value === 'gb18030') return 'gb18030';
  if (value === 'iso-8859-1' || value === 'latin1') return 'windows-1252';
  return value || 'utf-8';
}

export interface HtmlText {
  title?: string;
  description?: string;
  /** Markdown 正文，保留标题、列表、代码块、表格和图片链接。 */
  text: string;
  images: WebImageRef[];
}

/**
 * 轻量 HTML → Markdown：去掉脚本/导航/表单等噪声，保留标题层级、列表、
 * 代码块、表格、链接和图片。不追求完整 readability，也不执行 JavaScript。
 */
export function htmlToMarkdown(html: string, baseUrl?: URL | string): HtmlText {
  const title = decodeEntities(
    /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ??
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ??
      '',
  )
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const description = decodeEntities(
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ??
      /<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i.exec(html)?.[1] ??
      '',
  )
    .replace(/\s+/g, ' ')
    .trim();

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
    .replace(
      /<(script|style|noscript|template|svg|canvas|object|embed|form|button|select|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi,
      '',
    )
    .replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  const article =
    /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(cleaned)?.[1] ??
    /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned)?.[1];
  const useArticle = article ? inlinePlain(article).length >= 200 : false;
  const region = useArticle && article ? article : cleaned;

  const images: WebImageRef[] = [];
  const codeBlocks: string[] = [];
  let out = region;
  // 随机占位符前缀：页面正文里若恰好出现 @@LARK_CODE_0@@ 之类字面量，
  // 固定命名会让它抢走真正的代码块还原位置。
  const codeTokenPrefix = `@@LARK_CODE_${randomUUID().replace(/-/g, '')}_`;

  // 先保护代码块，避免后续标签清理破坏缩进和内容。
  out = out.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_full, inner: string) => {
    const codeTag = /<code\b[^>]*>/i.exec(inner)?.[0] ?? '';
    const codeClass = attrValue(codeTag, 'class') ?? '';
    const language =
      /(?:language-|lang-)([A-Za-z0-9_+#.-]+)/i.exec(codeClass)?.[1] ??
      /brush:\s*([A-Za-z0-9_+#.-]+)/i.exec(codeClass)?.[1] ??
      attrValue(codeTag, 'data-language') ??
      attrValue(codeTag, 'data-lang') ??
      '';
    const code = decodeEntities(
      inner.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''),
    ).replace(/^\n+|\n+$/g, '');
    const fence = code.includes('```') ? '~~~' : '```';
    codeBlocks.push(`${fence}${language}\n${code}\n${fence}`);
    return `\n\n${codeTokenPrefix}${codeBlocks.length - 1}@@\n\n`;
  });

  // 表格先转成 Markdown；单元格内的链接/加粗保留，图片只保留 alt。
  out = out.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_full, inner: string) =>
    renderHtmlTable(inner, baseUrl, images),
  );

  out = out.replace(/<img\b[^>]*>/gi, (tag: string) => {
    const raw =
      attrValue(tag, 'src') ??
      attrValue(tag, 'data-src') ??
      attrValue(tag, 'data-original') ??
      '';
    if (!raw || /^data:/i.test(raw)) return '';
    const width = Number(attrValue(tag, 'width'));
    const height = Number(attrValue(tag, 'height'));
    if (width === 1 || height === 1) return '';
    const url = resolveUrl(raw, baseUrl);
    if (!url) return '';
    const alt = decodeEntities(attrValue(tag, 'alt') ?? '');
    images.push({ url, ...(alt ? { alt } : {}) });
    return `![${alt || '图片'}](${url})`;
  });

  out = out.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
    (_full, attrs: string, inner: string) => {
      const href = attrValue(`<a ${attrs}>`, 'href');
      const text = inlinePlain(inner);
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return text;
      const url = resolveUrl(href, baseUrl);
      return url ? `[${text || url}](${url})` : text;
    },
  );

  out = out.replace(/<iframe\b[^>]*>/gi, (tag: string) => {
    const src = attrValue(tag, 'src');
    const url = src ? resolveUrl(src, baseUrl) : undefined;
    return url ? `\n[内嵌内容](${url})\n` : '';
  });
  out = out.replace(/<(video|audio)\b[^>]*>/gi, (tag: string, kind: string) => {
    const raw = attrValue(tag, 'src') ?? attrValue(tag, 'data-src');
    const url = raw ? resolveUrl(raw, baseUrl) : undefined;
    const poster = attrValue(tag, 'poster');
    const posterUrl = poster ? resolveUrl(poster, baseUrl) : undefined;
    if (posterUrl) images.push({ url: posterUrl, alt: `${kind} 封面` });
    const label = kind.toLowerCase() === 'audio' ? '音频' : '视频';
    return url ? `\n[${label}](${url})\n` : '';
  });

  out = out
    .replace(/<(strong|b)\b[^>]*>/gi, '**')
    .replace(/<\/(strong|b)>/gi, '**')
    .replace(/<(em|i)\b[^>]*>/gi, '*')
    .replace(/<\/(em|i)>/gi, '*')
    .replace(/<(del|s|strike)\b[^>]*>/gi, '~~')
    .replace(/<\/(del|s|strike)>/gi, '~~')
    .replace(/<code\b[^>]*>/gi, '`')
    .replace(/<\/code>/gi, '`');

  out = out
    .replace(/<h([1-6])\b[^>]*>/gi, (_full, level: string) => `\n\n${'#'.repeat(Number(level))} `)
    .replace(/<\/h[1-6]>/gi, '\n\n');

  out = out.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_full, inner: string) => {
    let index = 1;
    const body = inner
      .replace(/<li\b[^>]*>/gi, () => `\n${index++}. `)
      .replace(/<\/li>/gi, '');
    return `\n${body}\n`;
  });
  out = out
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<\/?(ul)\b[^>]*>/gi, '\n');

  out = out.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_full, inner: string) => {
    const text = inlinePlain(inner);
    return `\n\n${text
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')}\n\n`;
  });

  out = out
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\b[^>]*>/gi, '\n---\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<\/tr>/gi, '\n')
    .replace(
      /<\/(p|div|section|article|main|figure|figcaption|header|footer|table|blockquote)>/gi,
      '\n\n',
    )
    .replace(/<[^>]+>/g, '');

  out = decodeEntities(out);
  // 先做文本归一化（此时代码块还是单行占位符），再还原代码块，避免压掉缩进。
  out = normalizePlainText(out);
  codeBlocks.forEach((block, index) => {
    // 函数式替换：代码里的 $&、$'、$$ 不能被当作替换模式展开。
    out = out.replace(`${codeTokenPrefix}${index}@@`, () => `\n\n${block}\n\n`);
  });
  out = out.trim();

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    text: out,
    images: uniqueImages(images),
  };
}

function uniqueImages(images: WebImageRef[]): WebImageRef[] {
  const seen = new Set<string>();
  const out: WebImageRef[] = [];
  for (const image of images) {
    if (seen.has(image.url)) continue;
    seen.add(image.url);
    out.push(image);
  }
  return out;
}

/** 兼容旧调用方：现在返回 Markdown 正文。 */
export function htmlToText(html: string, baseUrl?: URL | string): HtmlText {
  return htmlToMarkdown(html, baseUrl);
}

function renderHtmlTable(
  inner: string,
  baseUrl: URL | string | undefined,
  images: WebImageRef[],
): string {
  const rows = [...inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((match) =>
    [...(match[1] ?? '').matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) =>
      tableCell(inlineMarkdown(cell[1] ?? '', baseUrl, images)),
    ),
  );
  const nonEmpty = rows.filter((row) => row.length > 0);
  if (nonEmpty.length === 0) return '';
  const width = Math.max(...nonEmpty.map((row) => row.length));
  const normalized = nonEmpty.map((row) =>
    Array.from({ length: width }, (_, index) => row[index] ?? ' '),
  );
  const header = normalized[0] ?? [];
  const body = normalized.slice(1);
  return [
    '',
    '',
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...body.map((row) => `| ${row.join(' | ')} |`),
    '',
    '',
  ].join('\n');
}

function inlineMarkdown(
  html: string,
  baseUrl: URL | string | undefined,
  images: WebImageRef[],
): string {
  let out = html.replace(/<img\b[^>]*>/gi, (tag: string) => {
    const raw =
      attrValue(tag, 'src') ??
      attrValue(tag, 'data-src') ??
      attrValue(tag, 'data-original') ??
      '';
    const alt = decodeEntities(attrValue(tag, 'alt') ?? '');
    const url = raw && !/^data:/i.test(raw) ? resolveUrl(raw, baseUrl) : undefined;
    if (!url) return alt ? `[图片 ${alt}]` : '[图片]';
    images.push({ url, ...(alt ? { alt } : {}) });
    return `![${alt || '图片'}](${url})`;
  });
  out = out.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
    (_full, attrs: string, inner: string) => {
      const href = attrValue(`<a ${attrs}>`, 'href');
      const text = inlinePlain(inner);
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return text;
      const url = resolveUrl(href, baseUrl);
      return url ? `[${text || url}](${url})` : text;
    },
  );
  out = out
    .replace(/<(strong|b)\b[^>]*>/gi, '**')
    .replace(/<\/(strong|b)>/gi, '**')
    .replace(/<(em|i)\b[^>]*>/gi, '*')
    .replace(/<\/(em|i)>/gi, '*');
  return inlinePlain(out);
}

function tableCell(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|') || ' ';
}

function inlinePlain(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

const ATTR_REGEX_CACHE = new Map<string, RegExp>();

function attrValue(tag: string, name: string): string | undefined {
  let re = ATTR_REGEX_CACHE.get(name);
  if (!re) {
    re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    ATTR_REGEX_CACHE.set(name, re);
  }
  const match = re.exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function resolveUrl(raw: string, base?: URL | string): string | undefined {
  try {
    return base ? new URL(decodeEntities(raw), base).toString() : new URL(decodeEntities(raw)).toString();
  } catch {
    return undefined;
  }
}

function normalizePlainText(text: string): string {
  return text
    .replace(/ /g, ' ')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  times: '×',
  divide: '÷',
  yen: '¥',
  euro: '€',
  pound: '£',
};

const ENTITY_RE = /&(?:#x([0-9a-f]+)|#(\d+)|([a-z][a-z0-9]+));/gi;

export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(ENTITY_RE, (full, hex?: string, dec?: string, name?: string) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (name !== undefined) {
      return NAMED_ENTITIES[name.toLowerCase()] ?? full;
    }
    return full;
  });
}

export async function readBodyLimited(
  response: Response,
  maxBytes: number,
  label = '网页',
): Promise<Buffer> {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new Error(`${label}过大（${formatBytes(buffer.length)} > ${formatBytes(maxBytes)}）`);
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
        throw new Error(`${label}过大（> ${formatBytes(maxBytes)}）`);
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

/** 禁止从内网/回环地址读取网页，避免被诱导访问云元数据等内部资源。 */
export async function assertPublicUrl(url: URL, allowPrivate: boolean): Promise<void> {
  await assertSharedPublicUrl(
    url,
    allowPrivate,
    (host) =>
      `拒绝读取内网地址：${host}（如确需访问，设置 LARK_LINK_ALLOW_PRIVATE_URLS=true）`,
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
