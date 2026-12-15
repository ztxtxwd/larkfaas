import type { LarkMention, LarkMessage, LarkSender } from './types.js';
import type { FileContentPreview } from '../utils/file.js';
import {
  cleanText,
  formatClock,
  safeJsonParse,
  singleLine,
  truncate,
} from '../utils/text.js';

export interface ParsedImageRef {
  messageId: string;
  imageKey: string;
}

export interface ParsedFileRef {
  messageId: string;
  fileKey: string;
  fileName?: string;
}

export interface ParsedAttachment {
  type: 'file' | 'audio' | 'media' | 'sticker';
  fileKey: string;
  fileName?: string;
  durationMs?: number;
  coverImageKey?: string;
}

/** 入站消息里被 @ 的对象，已尽量补全 open_id / 昵称。 */
export interface ParsedMention {
  /** 事件 content 中的占位符，如 @_user_1。 */
  key?: string;
  name?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
  /** @所有人。 */
  all?: boolean;
  /** 是否 @ 了当前机器人。 */
  bot?: boolean;
}

export interface ParsedContent {
  /** 给模型看的紧凑文本。 */
  text: string;
  /** 文本/富文本里的 @ 对象；顺序大致按出现位置。 */
  mentions: ParsedMention[];
  images: ParsedImageRef[];
  /** 文件引用；历史/富文本里的文件会下载并附上截断预览。 */
  files: ParsedFileRef[];
  attachments: ParsedAttachment[];
  mergeForwardId?: string;
  /** 群名片/个人名片的目标；handler 可据此补上名称。 */
  shareTarget?: { type: 'chat' | 'user'; id: string };
  kind: string;
}

export interface NormalizeMessageOptions {
  /** 合并转发子消息可能没有 chat_id，用父消息补齐。 */
  fallbackChatId?: string;
  fallbackChatType?: string;
}

type RawRecord = Record<string, unknown>;

function asRecord(value: unknown): RawRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RawRecord)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function normalizeSender(raw: RawRecord | undefined): LarkSender {
  if (!raw) return { id: '', idType: '', senderType: 'user' };
  const senderType = asString(raw.sender_type) ?? 'user';
  const senderId = raw.sender_id;
  if (typeof senderId === 'string') {
    return {
      id: senderId,
      idType: asString(raw.id_type) ?? 'open_id',
      senderType,
      tenantKey: asString(raw.tenant_key),
    };
  }
  const ids = asRecord(senderId);
  const id =
    asString(raw.id) ??
    asString(ids?.open_id) ??
    asString(ids?.user_id) ??
    asString(ids?.union_id) ??
    asString(ids?.app_id) ??
    '';
  const idType =
    asString(raw.id_type) ??
    (ids?.open_id ? 'open_id' : ids?.user_id ? 'user_id' : ids?.union_id ? 'union_id' : '');
  return { id, idType, senderType, tenantKey: asString(raw.tenant_key) };
}

function normalizeMentions(raw: unknown): LarkMention[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const record = asRecord(item);
    if (!record) return [];
    const key = asString(record.key);
    if (!key) return [];
    const id = record.id;
    const idRecord = asRecord(id);
    return [
      {
        key,
        name: asString(record.name),
        openId:
          typeof id === 'string'
            ? record.id_type === 'open_id'
              ? id
              : undefined
            : asString(idRecord?.open_id),
        userId:
          typeof id === 'string'
            ? record.id_type === 'user_id'
              ? id
              : undefined
            : asString(idRecord?.user_id),
        unionId:
          typeof id === 'string'
            ? record.id_type === 'union_id'
              ? id
              : undefined
            : asString(idRecord?.union_id),
      },
    ];
  });
}

/** 把事件 / 列表接口的不同字段形状归一为 LarkMessage。 */
export function normalizeMessage(
  raw: RawRecord | undefined,
  options: NormalizeMessageOptions = {},
): LarkMessage | undefined {
  if (!raw) return undefined;
  const messageId = asString(raw.message_id);
  if (!messageId) return undefined;
  const body = asRecord(raw.body);
  // 部分事件版本把新版内容放在 content_v2；post 的 content_v2 也可能在 JSON 里。
  const content =
    asString(raw.content) ??
    asString(raw.content_v2) ??
    asString(body?.content) ??
    asString(body?.content_v2) ??
    (raw.content && typeof raw.content === 'object'
      ? JSON.stringify(raw.content)
      : raw.content_v2 && typeof raw.content_v2 === 'object'
        ? JSON.stringify(raw.content_v2)
        : body?.content && typeof body.content === 'object'
          ? JSON.stringify(body.content)
          : body?.content_v2 && typeof body.content_v2 === 'object'
            ? JSON.stringify(body.content_v2)
            : '');
  const chatId = asString(raw.chat_id) ?? options.fallbackChatId ?? '';
  return {
    messageId,
    chatId,
    chatType: asString(raw.chat_type) ?? options.fallbackChatType,
    threadId: asString(raw.thread_id),
    rootId: asString(raw.root_id),
    parentId: asString(raw.parent_id) ?? asString(raw.upper_message_id),
    msgType: asString(raw.msg_type) ?? asString(raw.message_type) ?? 'unknown',
    content,
    createTime: asNumber(raw.create_time) ?? Date.now(),
    updateTime: asNumber(raw.update_time),
    deleted: raw.deleted === true,
    sender: normalizeSender(asRecord(raw.sender)),
    mentions: normalizeMentions(raw.mentions),
  };
}

export interface HydrateMentionsOptions {
  /** 去掉对机器人的 @，避免污染指令/正文。 */
  botOpenId?: string;
  botName?: string;
  /** 只去掉机器人，不把其他 @ 换成名字。 */
  stripOnly?: boolean;
}

export interface ResolvedMentions {
  text: string;
  mentions: ParsedMention[];
}

/** 文本消息里 @ 占位符，如 @_user_1；历史接口和事件都用它。 */
const MENTION_PLACEHOLDER_RE = /@_user_\d+/g;
/** @所有人 的占位符是 @_all（mentions 数组里可能为 key，也可能为空）。 */
const MENTION_ALL_PLACEHOLDER = '@_all';

/** 少数场景（content_v2 / 卡片 markdown）里会出现 <at user_id="ou_x">名字</at> 标签。 */
const AT_TAG_RE = /<at\b([^>]*)>([\s\S]*?)<\/at>/gi;
const AT_ATTR_RE = /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;

function parseAtAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(AT_ATTR_RE)) {
    const key = match[1]?.toLowerCase();
    if (key) attrs[key] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function isAllMentionName(name: string | undefined): boolean {
  const normalized = name?.trim();
  return normalized === '所有人' || normalized === 'all' || normalized === 'All';
}

function isAllMentionKey(key: string | undefined): boolean {
  return key === MENTION_ALL_PLACEHOLDER || key === '@all';
}

/** 按占位符 / id / 昵称从 mentions 里找原始记录。 */
function findRawMention(
  mentions: LarkMention[],
  id: string | undefined,
  name: string | undefined,
): LarkMention | undefined {
  if (id) {
    // 标签里已经有具体 id 时只按 id 匹配，避免同名的其他人覆盖正确 open_id。
    return mentions.find(
      (mention) =>
        mention.key === id ||
        mention.openId === id ||
        mention.userId === id ||
        mention.unionId === id,
    );
  }
  const normalized = name?.replace(/^@/, '').trim();
  if (!normalized || normalized.startsWith('@_user_')) return undefined;
  return mentions.find((mention) => mention.name?.trim() === normalized);
}

function mentionIsBot(
  mention: ParsedMention,
  rawId: string | undefined,
  options: HydrateMentionsOptions,
): boolean {
  if (options.botOpenId) {
    if (mention.openId === options.botOpenId) return true;
    if (rawId === options.botOpenId) return true;
  }
  return Boolean(options.botName && mention.name === options.botName);
}

function parsedMentionFromRaw(
  raw: LarkMention,
  options: HydrateMentionsOptions,
): ParsedMention {
  const name = raw.name?.trim() || undefined;
  const all =
    isAllMentionKey(raw.key) ||
    (isAllMentionName(name) && !raw.openId && !raw.userId && !raw.unionId);
  const mention: ParsedMention = {
    key: raw.key,
    ...(name || all ? { name: name ?? '所有人' } : {}),
    ...(raw.openId ? { openId: raw.openId } : {}),
    ...(raw.userId ? { userId: raw.userId } : {}),
    ...(raw.unionId ? { unionId: raw.unionId } : {}),
    ...(all ? { all: true } : {}),
  };
  if (mentionIsBot(mention, raw.key, options)) mention.bot = true;
  return mention;
}

function parsedMentionIdentity(mention: ParsedMention): string | undefined {
  return (
    mention.openId ??
    mention.userId ??
    mention.unionId ??
    mention.key ??
    (mention.name ? `name:${mention.name}` : undefined)
  );
}

/**
 * 把文本里的 @ 还原成可读的 `@昵称`，同时收集被 @ 的人。
 *
 * 同时兼容两种入站表示：
 * - 事件 / 历史接口的文本占位符 `@_user_1` + `mentions` 数组；
 * - content_v2 / 卡片 markdown 里的 `<at user_id="ou_x">昵称</at>`。
 *
 * `stripOnly` 保持旧行为：只去掉机器人，不改写其他占位符；但 `<at>` 标签
 * 始终会被还原，避免把标签本身交给模型。
 */
export function resolveMentions(
  text: string,
  mentions: LarkMention[],
  options: HydrateMentionsOptions = {},
): ResolvedMentions {
  const collected: ParsedMention[] = [];
  const seen = new Set<string>();
  const record = (mention: ParsedMention): void => {
    const identity = parsedMentionIdentity(mention);
    if (!identity || seen.has(identity)) return;
    seen.add(identity);
    collected.push(mention);
  };

  let out = text.replace(AT_TAG_RE, (_full, attrsRaw: string, inner: string) => {
    const attrs = parseAtAttributes(attrsRaw);
    const rawId = (attrs.user_id ?? attrs.open_id ?? attrs.id ?? attrs.userid ?? '').trim();
    const innerName = inner.replace(/^@/, '').trim();
    const known = findRawMention(mentions, rawId, innerName);
    const all =
      rawId === 'all' ||
      isAllMentionKey(rawId) ||
      (isAllMentionName(innerName) && !rawId) ||
      Boolean(
        known &&
          isAllMentionName(known.name) &&
          !known.openId &&
          !known.userId &&
          !known.unionId,
      );
    const name =
      known?.name?.trim() ||
      (innerName && !innerName.startsWith('@_user_') ? innerName : undefined) ||
      (all ? '所有人' : undefined);
    const mention: ParsedMention = {
      ...(rawId.startsWith('@_user_') ? { key: rawId } : {}),
      ...(name ? { name } : {}),
      ...(known?.openId ? { openId: known.openId } : rawId.startsWith('ou_') ? { openId: rawId } : {}),
      ...(known?.userId ? { userId: known.userId } : {}),
      ...(known?.unionId ? { unionId: known.unionId } : {}),
      ...(all ? { all: true } : {}),
    };
    if (mentionIsBot(mention, rawId, options)) mention.bot = true;
    record(mention);
    if (mention.bot) return '';
    return `@${name ?? '用户'}`;
  });

  // 同一个消息里可能同时有 @_user_1 和 @_user_10，先替换长的。
  const sorted = [...mentions].sort((a, b) => b.key.length - a.key.length);
  for (const raw of sorted) {
    // 即使占位符没出现在正文里，也把它计入 mentions，方便模型知道这条消息 @ 了谁。
    record(parsedMentionFromRaw(raw, options));
    if (!out.includes(raw.key)) continue;
    const mention = parsedMentionFromRaw(raw, options);
    if (mention.bot) {
      out = out.replaceAll(raw.key, '');
    } else if (!options.stripOnly) {
      out = out.replaceAll(raw.key, () => `@${mention.name ?? '用户'}`);
    }
  }

  // @所有人 时飞书可能返回空的 mentions 数组，只有正文里的 @_all 占位符。
  if (!options.stripOnly && out.includes(MENTION_ALL_PLACEHOLDER)) {
    out = out.replaceAll(MENTION_ALL_PLACEHOLDER, '@所有人');
    record({ name: '所有人', all: true });
  }

  // mentions 数组缺失时也不能把内部占位符直接交给模型。
  if (!options.stripOnly) out = out.replace(MENTION_PLACEHOLDER_RE, '@用户');

  return {
    text: out.replace(/[ \t]+\n/g, '\n').trim(),
    mentions: collected,
  };
}

/** 把文本里的 @_user_1 占位符换成 @昵称。 */
export function hydrateMentions(
  text: string,
  mentions: LarkMention[],
  options: HydrateMentionsOptions = {},
): string {
  return resolveMentions(text, mentions, options).text;
}

/**
 * 接收事件里的 post 是平铺的 `{ title, content }`；发送消息和多语言
 * 历史接口会再包一层 locale（`zh_cn` / `en_us` …）。两种都要认。
 * 新版事件还会同时给 `content_v2`（保留 markdown），优先使用它。
 */
function postBody(post: RawRecord): RawRecord | undefined {
  if (Array.isArray(post.content) || Array.isArray(post.content_v2)) return post;
  for (const key of ['zh_cn', 'zh_CN', 'en_us', 'en_US']) {
    const record = asRecord(post[key]);
    if (record && (Array.isArray(record.content) || Array.isArray(record.content_v2))) {
      return record;
    }
  }
  for (const value of Object.values(post)) {
    const record = asRecord(value);
    if (record && (Array.isArray(record.content) || Array.isArray(record.content_v2))) {
      return record;
    }
  }
  return undefined;
}

/** content_v2 比 content 更能保留 markdown / 列表 / 表格；没有时退回 content。 */
function postParagraphs(body: RawRecord): unknown[] {
  if (Array.isArray(body.content_v2) && body.content_v2.length > 0) return body.content_v2;
  return Array.isArray(body.content) ? body.content : [];
}

/** 文件占位符；parse 和 path/preview 注入共用，保证文本能精确匹配。 */
export function filePlaceholder(file: { fileKey?: string; fileName?: string }): string {
  const name = file.fileName?.trim();
  return `[文件${name ? ` ${name}` : ''}${file.fileKey ? ` file_key=${file.fileKey}` : ''}]`;
}

/** post 文本节点的 style 是 bold/italic/underline/lineThrough 数组。 */
function styledPostText(node: RawRecord): string {
  let text = asString(node.text) ?? '';
  const styles = Array.isArray(node.style)
    ? node.style.filter((style): style is string => typeof style === 'string')
    : [];
  if (!text || styles.length === 0) return text;
  // 顺序从内到外，避免 ** 和 * 互相吞掉。
  if (styles.includes('lineThrough')) text = `~~${text}~~`;
  if (styles.includes('italic')) text = `*${text}*`;
  if (styles.includes('bold')) text = `**${text}**`;
  if (styles.includes('underline')) text = `<u>${text}</u>`;
  return text;
}

const CODE_LANGUAGE_ALIASES: Record<string, string> = {
  PLAINTEXT: '',
  TEXT: '',
  DEFAULT: '',
  JAVASCRIPT: 'javascript',
  TYPESCRIPT: 'typescript',
  PYTHON: 'python',
  GO: 'go',
  JAVA: 'java',
  KOTLIN: 'kotlin',
  SWIFT: 'swift',
  PHP: 'php',
  RUBY: 'ruby',
  RUST: 'rust',
  C: 'c',
  CPP: 'cpp',
  CSHARP: 'csharp',
  BASH: 'bash',
  SHELL: 'shell',
  SQL: 'sql',
  JSON: 'json',
  XML: 'xml',
  YAML: 'yaml',
  HTML: 'html',
  CSS: 'css',
  THRIFT: 'thrift',
};

function codeLanguage(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return '';
  const alias = CODE_LANGUAGE_ALIASES[value.toUpperCase()];
  return alias ?? value.toLowerCase();
}

/** 代码块用围栏交给模型，保留语言信息；代码里自带 ``` 时换 ~~~。 */
function postCodeBlock(node: RawRecord): string {
  const code = asString(node.text) ?? '';
  const language = codeLanguage(asString(node.language));
  const fence = code.includes('```') ? '~~~' : '```';
  return `\n${fence}${language}\n${code}\n${fence}\n`;
}

/** post 的 media 节点：文件 key、封面和时长都对模型/转发有用。 */
function postMediaPlaceholder(node: RawRecord): string {
  const key = asString(node.file_key);
  const cover = asString(node.image_key);
  const name = asString(node.file_name);
  const duration = asNumber(node.duration);
  const label = ['视频', name, duration ? `${Math.round(duration / 1000)}s` : '']
    .filter(Boolean)
    .join(' ');
  const video = `[${label}${key ? ` file_key=${key}` : ''}]`;
  // 封面用图片占位符，applyImagePaths 才能把本地路径补进来。
  return cover ? `${video} [图片 image_key=${cover}]` : video;
}

/** md 节点里的图片语法 `![alt](img_xxx)`；只把飞书 key 当成可下载图片。 */
const MD_IMAGE_RE = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;

function collectMarkdownImages(text: string, messageId: string, out: ParsedImageRef[]): void {
  for (const match of text.matchAll(MD_IMAGE_RE)) {
    const key = match[1]?.trim();
    if (key && /^img_[A-Za-z0-9_-]+$/.test(key) && !out.some((image) => image.imageKey === key)) {
      out.push({ messageId, imageKey: key });
    }
  }
}

function postNodeText(node: RawRecord): string {
  const tag = asString(node.tag);
  switch (tag) {
    case 'text':
      return styledPostText(node);
    case 'a': {
      const text = asString(node.text) ?? asString(node.href) ?? '';
      const href = asString(node.href);
      return href && text !== href ? `${text} (${href})` : text;
    }
    case 'at': {
      const id = asString(node.user_id) ?? asString(node.open_id) ?? '';
      const name = asString(node.user_name)?.trim() ?? '';
      // 统一转成文本消息的 @ 标签，再交给 resolveMentions 还原昵称、
      // 去掉机器人 @。这样富文本里的 @_user_1 占位符也能正确识别。
      const safeId = id.replace(/[&"<>]/g, '');
      const safeName = name.replace(/[&<>]/g, '');
      return `<at user_id="${safeId}">${safeName}</at>`;
    }
    case 'img': {
      const key = asString(node.image_key);
      return key ? `[图片 image_key=${key}]` : '[图片]';
    }
    case 'media':
      return postMediaPlaceholder(node);
    case 'file': {
      const key = asString(node.file_key);
      const name = asString(node.file_name);
      return filePlaceholder({ ...(key ? { fileKey: key } : {}), ...(name ? { fileName: name } : {}) });
    }
    case 'emotion': {
      const type = asString(node.emoji_type);
      return `[表情${type ? ` ${type}` : ''}]`;
    }
    case 'code_block':
      return postCodeBlock(node);
    case 'hr':
      return '---';
    case 'md':
    case 'markdown':
      return asString(node.text) ?? asString(node.content) ?? '';
    default:
      return asString(node.text) ?? asString(node.content) ?? '';
  }
}

function parsePost(
  content: RawRecord,
  messageId: string,
): Pick<ParsedContent, 'text' | 'images' | 'files' | 'attachments'> {
  const bodyRecord = postBody(content);
  if (!bodyRecord) {
    return { text: '[富文本]', images: [], files: [], attachments: [] };
  }
  const title = asString(bodyRecord.title)?.trim();
  const paragraphs = postParagraphs(bodyRecord);
  const lines: string[] = [];
  const images: ParsedImageRef[] = [];
  const files: ParsedFileRef[] = [];
  const attachments: ParsedAttachment[] = [];

  for (const paragraph of paragraphs) {
    // 官方结构是二维数组；容忍单段被拍平成一维的情况。
    const nodes = Array.isArray(paragraph) ? paragraph : [paragraph];
    let line = '';
    for (const item of nodes) {
      const node = asRecord(item);
      if (!node) continue;
      const tag = asString(node.tag);
      if (tag === 'img') {
        const key = asString(node.image_key);
        if (key) images.push({ messageId, imageKey: key });
      } else if (tag === 'media') {
        const key = asString(node.file_key);
        const cover = asString(node.image_key);
        const duration = asNumber(node.duration);
        if (key) {
          attachments.push({
            type: 'media',
            fileKey: key,
            ...(cover ? { coverImageKey: cover } : {}),
            ...(duration ? { durationMs: duration } : {}),
          });
        }
        // 视频封面按图片一并下载；当前消息会作为缩略图交给模型。
        if (cover) images.push({ messageId, imageKey: cover });
      } else if (tag === 'md' || tag === 'markdown') {
        collectMarkdownImages(
          asString(node.text) ?? asString(node.content) ?? '',
          messageId,
          images,
        );
      } else if (tag === 'file') {
        const key = asString(node.file_key);
        const name = asString(node.file_name);
        if (key) {
          const file: ParsedFileRef = {
            messageId,
            fileKey: key,
            ...(name ? { fileName: name } : {}),
          };
          files.push(file);
          attachments.push({ type: 'file', fileKey: key, ...(name ? { fileName: name } : {}) });
        }
      }
      line += postNodeText(node);
    }
    if (line.trim()) lines.push(line.trimEnd());
  }

  const body = lines.join('\n').trim();
  const text = [title ? `**${title}**` : '', body].filter(Boolean).join('\n');
  return { text: text || '[富文本]', images, files, attachments };
}

const CARD_TEXT_KEYS = new Set([
  'content',
  'text',
  'title',
  'subtitle',
  'placeholder',
  'label',
  'option',
  'user_name',
]);
const CARD_CONTAINER_KEYS = new Set([
  'elements',
  'i18n_elements',
  'fields',
  'columns',
  'column_set',
  'body',
  'header',
  'i18n_header',
  'note',
  'actions',
  'action',
  'div',
  'table',
  'rows',
  'cells',
  'options',
  'select_static',
  'overflow',
  'date_picker',
]);

function collectText(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || out.length >= 20) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && !/^https?:\/\//.test(trimmed)) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, depth + 1);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  const tag = asString(record.tag);
  if (tag === 'img' || tag === 'image') {
    out.push('[图片]');
    return;
  }
  if (tag === 'hr' || tag === 'divider') return;
  for (const [key, child] of Object.entries(record)) {
    // config 里的 summary 单独提取，避免重复；schema/tag 等结构字段不是内容。
    if (key === 'config' || key === 'schema' || key === 'tag') continue;
    if (CARD_TEXT_KEYS.has(key)) {
      if (typeof child === 'string') {
        const trimmed = child.trim();
        if (trimmed) out.push(trimmed);
      } else {
        collectText(child, out, depth + 1);
      }
    } else if (CARD_CONTAINER_KEYS.has(key)) {
      collectText(child, out, depth + 1);
    }
  }
}

function cardTitle(parsed: RawRecord): string | undefined {
  const header = asRecord(parsed.header);
  const headerTitle = header?.title;
  return (
    asString(parsed.title) ??
    asString(asRecord(headerTitle)?.content) ??
    asString(headerTitle) ??
    asString(
      asRecord(asRecord(asRecord(parsed.i18n_header)?.zh_cn)?.title)?.content,
    )
  );
}

/** 卡片只保留摘要/标题/正文文本，避免把整份 JSON 塞给模型。 */
export function summarizeCard(content: string): string {
  if (!content.trim()) return '[卡片]';
  const parsed = safeJsonParse<RawRecord>(content);
  if (!parsed) return `[卡片] ${singleLine(content, 160)}`;
  const config = asRecord(parsed.config);
  const summary =
    asString(asRecord(config?.summary)?.content) ?? asString(config?.summary);
  const title = cardTitle(parsed);
  const collected: string[] = [];
  collectText(parsed, collected);
  const unique = [...new Set(collected.map((t) => singleLine(t, 300)).filter(Boolean))];
  // 标题在 collected 里也会出现，去重后再拼正文。
  const body = unique
    .filter((text) => text !== summary && text !== title)
    .slice(0, 6)
    .join(' / ');
  const parts = [summary, title, body].filter((t): t is string => Boolean(t));
  if (parts.length === 0) {
    // 卡片实体（type=card）没有可读文本时至少保留卡片 id。
    const cardId = asString(asRecord(parsed.data)?.card_id);
    return cardId ? `[卡片 card_id=${cardId}]` : '[卡片]';
  }
  return `[卡片] ${truncate(parts.join(' — '), 800)}`;
}

/** 系统消息的模板变量既可能是字符串，也可能是用户数组。 */
function systemValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        typeof item === 'string' ? item.trim() : (asString(asRecord(item)?.name) ?? '').trim(),
      )
      .filter(Boolean)
      .join('、');
  }
  const record = asRecord(value);
  return (asString(record?.text) ?? asString(record?.name) ?? '').trim();
}

function summarizeSystem(content: RawRecord): string {
  const params = asRecord(content.params);
  const divider = asRecord(params?.divider_text) ?? asRecord(content.divider_text);
  const dividerText =
    asString(divider?.text) ?? asString(asRecord(divider?.i18n_text)?.zh_CN) ?? '';
  if (dividerText) return `[系统消息 ${singleLine(dividerText, 120)}]`;
  const template = asString(content.template);
  if (template) {
    const rendered = template.replace(/\{(\w+)\}/g, (_full, key: string) =>
      systemValue(content[key]),
    );
    if (rendered.trim()) return `[系统消息 ${singleLine(rendered, 200)}]`;
  }
  return '[系统消息]';
}

function summarizeTodoSummary(summary: unknown, messageId: string): string {
  if (typeof summary === 'string') {
    const parsed = safeJsonParse<RawRecord>(summary);
    if (
      parsed &&
      (Array.isArray(parsed.content) || Array.isArray(parsed.content_v2))
    ) {
      return summarizeTodoSummary(parsed, messageId);
    }
    return singleLine(summary, 300);
  }
  const record = asRecord(summary);
  if (!record) return '';
  const parsed = parsePost(record, messageId);
  if (parsed.text !== '[富文本]') return singleLine(parsed.text, 300);
  return singleLine(asString(record.title) ?? '', 300);
}

function summarizeCalendar(content: RawRecord): string {
  const summary = asString(content.summary)?.trim() ?? '';
  const start = asString(content.start_time)?.trim() ?? '';
  const end = asString(content.end_time)?.trim() ?? '';
  const range = start ? `${start}${end && end !== start ? `~${end}` : ''}` : '';
  return `[日程${summary ? ` ${singleLine(summary, 160)}` : ''}${range ? ` ${singleLine(range, 80)}` : ''}]`;
}

function genericText(record: RawRecord): string {
  const keys = [
    'text',
    'title',
    'summary',
    'name',
    'file_name',
    'content',
    'topic',
    'description',
    'template',
  ];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object') {
      const collected: string[] = [];
      collectText(value, collected);
      if (collected.length > 0) return collected.join(' / ');
    }
  }
  return '';
}

/**
 * 把消息内容解析成紧凑文本 + 附件引用。
 * 原则：只给模型「它需要的信息」，不为每种消息保留原始 JSON。
 */
export function parseMessageContent(message: LarkMessage, options: HydrateMentionsOptions = {}): ParsedContent {
  const content = safeJsonParse<RawRecord>(message.content) ?? {};
  const mentions: ParsedMention[] = [];
  const images: ParsedImageRef[] = [];
  const files: ParsedFileRef[] = [];
  const attachments: ParsedAttachment[] = [];
  let text = '';
  let kind = message.msgType;
  let mergeForwardId: string | undefined;
  let shareTarget: ParsedContent['shareTarget'];

  switch (message.msgType) {
    case 'text': {
      const resolved = resolveMentions(asString(content.text) ?? '', message.mentions, options);
      text = resolved.text;
      mentions.push(...resolved.mentions);
      break;
    }
    case 'post': {
      const parsed = parsePost(content, message.messageId);
      const resolved = resolveMentions(parsed.text, message.mentions, options);
      text = resolved.text;
      mentions.push(...resolved.mentions);
      images.push(...parsed.images);
      files.push(...parsed.files);
      attachments.push(...parsed.attachments);
      break;
    }
    case 'image': {
      const key = asString(content.image_key);
      if (key) images.push({ messageId: message.messageId, imageKey: key });
      text = key ? `[图片 image_key=${key}]` : '[图片]';
      break;
    }
    case 'file': {
      const key = asString(content.file_key);
      const name = asString(content.file_name);
      if (key) {
        files.push({
          messageId: message.messageId,
          fileKey: key,
          ...(name ? { fileName: name } : {}),
        });
        attachments.push({ type: 'file', fileKey: key, ...(name ? { fileName: name } : {}) });
      }
      text = filePlaceholder({ ...(key ? { fileKey: key } : {}), ...(name ? { fileName: name } : {}) });
      break;
    }
    case 'audio': {
      const key = asString(content.file_key);
      const duration = asNumber(content.duration);
      if (key) attachments.push({ type: 'audio', fileKey: key, durationMs: duration });
      text = `[语音${duration ? ` ${Math.round(duration / 1000)}s` : ''}${key ? ` file_key=${key}` : ''}]`;
      break;
    }
    case 'media': {
      const key = asString(content.file_key);
      const name = asString(content.file_name);
      const cover = asString(content.image_key);
      const duration = asNumber(content.duration);
      if (key) {
        attachments.push({
          type: 'media',
          fileKey: key,
          fileName: name,
          durationMs: duration,
          coverImageKey: cover,
        });
      }
      const label = [
        '视频',
        name,
        duration ? `${Math.round(duration / 1000)}s` : '',
      ]
        .filter(Boolean)
        .join(' ');
      text = `[${label}${key ? ` file_key=${key}` : ''}]`;
      // 封面作为图片下载；当前消息会作为缩略图交给模型，历史里可显示路径。
      if (cover) {
        images.push({ messageId: message.messageId, imageKey: cover });
        text += ` [图片 image_key=${cover}]`;
      }
      break;
    }
    case 'sticker': {
      const key = asString(content.file_key);
      if (key) attachments.push({ type: 'sticker', fileKey: key });
      // file_key 让模型可以原样转发收到的表情包（飞书不允许机器人下载表情资源）。
      text = `[表情${key ? ` file_key=${key}` : ''}]`;
      break;
    }
    case 'interactive': {
      text = summarizeCard(message.content);
      break;
    }
    case 'share_chat': {
      const chatId = asString(content.chat_id);
      if (chatId) shareTarget = { type: 'chat', id: chatId };
      text = `[群名片${chatId ? ` chat_id=${chatId}` : ''}]`;
      break;
    }
    case 'share_user': {
      const userId = asString(content.user_id);
      if (userId) shareTarget = { type: 'user', id: userId };
      text = `[个人名片${userId ? ` open_id=${userId}` : ''}]`;
      break;
    }
    case 'merge_forward': {
      mergeForwardId = asString(content.message_id) ?? message.messageId;
      text = '[合并转发的聊天记录]';
      break;
    }
    case 'system': {
      text = summarizeSystem(content);
      break;
    }
    case 'location': {
      const name = asString(content.name) ?? '';
      const address = asString(content.address) ?? '';
      text = `[位置 ${[name, address].filter(Boolean).join(' ')}]`;
      break;
    }
    case 'video_chat': {
      const topic = asString(content.topic) ?? '';
      text = `[视频会议${topic ? ` ${topic}` : ''}]`;
      break;
    }
    case 'todo': {
      const summary = summarizeTodoSummary(content.summary, message.messageId);
      const due = asString(content.due_time)?.trim();
      text = `[任务${summary ? ` ${summary}` : ''}${due ? ` 截止 ${singleLine(due, 80)}` : ''}]`;
      break;
    }
    case 'calendar':
    case 'general_calendar':
    case 'share_calendar_event': {
      text = summarizeCalendar(content);
      break;
    }
    case 'share_calendar': {
      const generic = genericText(content);
      text = `[日程共享${generic ? ` ${singleLine(generic, 160)}` : ''}]`;
      break;
    }
    case 'folder': {
      const key = asString(content.file_key);
      const name = asString(content.file_name);
      text = `[文件夹${name ? ` ${name}` : ''}${key ? ` file_key=${key}` : ''}（飞书接口不支持下载文件夹）]`;
      break;
    }
    case 'vote':
    case 'hongbao':
    case 'commercialized_hongbao': {
      const generic = genericText(content);
      text = `[${message.msgType}${generic ? ` ${singleLine(generic, 200)}` : ''}]`;
      break;
    }
    default: {
      const generic = genericText(content);
      text = `[${message.msgType}${generic ? ` ${singleLine(generic, 200)}` : ''}]`;
      break;
    }
  }

  return {
    text: cleanText(text).trim() || `[${kind}]`,
    mentions,
    images,
    files,
    attachments,
    ...(mergeForwardId ? { mergeForwardId } : {}),
    ...(shareTarget ? { shareTarget } : {}),
    kind,
  };
}

export interface FormatMessageOptions {
  names?: Map<string, string>;
  botOpenId?: string;
  botName?: string;
  includeIds?: boolean;
  includeKeys?: boolean;
  /** 是否在图片/文件占位符后追加本地临时文件路径；默认跟随 includeKeys。 */
  includePaths?: boolean;
  /** image_key → 本地临时文件路径。 */
  imagePaths?: Map<string, string>;
  /** file_key → 本地路径 + 截断后的文本预览。 */
  filePreviews?: Map<string, FileContentPreview>;
  timeZone?: string;
  maxChars?: number;
}

/**
 * 从一组消息里按从新到旧收集文件引用，同一个 file_key 只保留一次。
 * 历史/合并转发/单条消息的展示共用，保证超限时优先保留最近的文件。
 */
export function collectFileRefs(messages: LarkMessage[]): ParsedFileRef[] {
  const seen = new Set<string>();
  const refs: ParsedFileRef[] = [];
  for (const message of [...messages].reverse()) {
    if (message.deleted) continue;
    for (const file of parseMessageContent(message).files) {
      if (seen.has(file.fileKey)) continue;
      seen.add(file.fileKey);
      refs.push(file);
    }
  }
  return refs;
}

/**
 * 把 `[文件 报告.txt file_key=file_x]` 补成本地路径和前 N 个字符的预览。
 * 预览里的换行/连续空白会被压成单行，保证历史列表仍然一行一条消息。
 */
export function applyFilePreviews(
  text: string,
  files: ParsedFileRef[],
  previews: Map<string, FileContentPreview>,
  options: { includePaths?: boolean } = {},
): string {
  if (previews.size === 0) return text;
  let out = text;
  const seen = new Set<string>();
  for (const file of files) {
    if (!file.fileKey || seen.has(file.fileKey)) continue;
    seen.add(file.fileKey);
    const preview = previews.get(file.fileKey);
    if (!preview) continue;
    const placeholder = filePlaceholder(file);
    if (!out.includes(placeholder)) continue;
    const parts = [placeholder.slice(0, -1)];
    if (options.includePaths !== false && preview.path) parts.push(`path=${preview.path}`);
    if (preview.preview) {
      const content = singleLine(preview.preview, preview.preview.length + 1);
      parts.push(`预览: ${content}${preview.truncated ? '…' : ''}`);
    }
    if (parts.length === 1) continue;
    const replacement = `${parts.join(' ')}]`;
    out = out.replaceAll(placeholder, () => replacement);
  }
  return out;
}

/**
 * 把 `[图片 image_key=img_x]` 补成 `[图片 image_key=img_x path=/tmp/...]`。
 * 占位符由 parseMessageContent 生成，这里只做文本层替换，不改解析逻辑。
 */
export function applyImagePaths(
  text: string,
  images: ParsedImageRef[],
  imagePaths: Map<string, string>,
): string {
  if (imagePaths.size === 0) return text;
  let out = text;
  for (const image of images) {
    const filePath = imagePaths.get(image.imageKey);
    if (!filePath) continue;
    const placeholder = `[图片 image_key=${image.imageKey}]`;
    if (out.includes(placeholder)) {
      const replacement = `[图片 image_key=${image.imageKey} path=${filePath}]`;
      out = out.replaceAll(placeholder, () => replacement);
    }
  }
  return out;
}

export function senderDisplayName(message: LarkMessage, options: FormatMessageOptions = {}): string {
  if (message.sender.senderType === 'app' || message.sender.senderType === 'bot') {
    // 其他应用/机器人也可能出现在历史里；没有可靠的 app 名称时统一叫「机器人」。
    return options.botOpenId && message.sender.id === options.botOpenId
      ? (options.botName ?? '机器人')
      : '机器人';
  }
  const name = options.names?.get(message.sender.id);
  if (name) return name;
  if (message.sender.id) return `用户(${message.sender.id.slice(0, 10)}…)`;
  return '用户';
}

/** 单条消息 → 历史里的紧凑一行（不包含完整 JSON）。 */
export function formatMessageLine(message: LarkMessage, options: FormatMessageOptions = {}): string {
  const parsed = parseMessageContent(message, {
    botOpenId: options.botOpenId,
    botName: options.botName,
  });
  const includePaths = options.includePaths ?? options.includeKeys !== false;
  let text = parsed.text;
  if (includePaths && options.imagePaths) {
    text = applyImagePaths(text, parsed.images, options.imagePaths);
  }
  if (options.filePreviews) {
    text = applyFilePreviews(text, parsed.files, options.filePreviews, { includePaths });
  }
  if (options.includeKeys === false) {
    text = stripKeysFromText(text, includePaths);
  }
  if (!text.trim()) return '';
  const maxChars = options.maxChars ?? 500;
  const time = formatClock(message.createTime, options.timeZone ?? 'Asia/Shanghai');
  const sender = senderDisplayName(message, options);
  const ids = options.includeIds ? ` (mid=${message.messageId})` : '';
  // 历史里被 @ 的人可能成为后续发送的目标；includeIds 时附上 open_id。
  const mentionIds = options.includeIds
    ? parsed.mentions
        .filter((mention) => mention.openId && !mention.bot)
        .slice(0, 5)
        .map((mention) => `${mention.name ?? '用户'}=${mention.openId}`)
    : [];
  const mentionInfo = mentionIds.length > 0 ? ` mentions: ${mentionIds.join(', ')}` : '';
  const multiline = truncate(text, maxChars).replace(/\n/g, '\n    ');
  return `[${time}] ${sender}: ${multiline}${ids}${mentionInfo}`;
}

function stripKeysFromText(text: string, keepPaths = false): string {
  let out = text.replace(/\s*(image_key|file_key|cover_image_key)=[A-Za-z0-9_-]+/g, '');
  if (!keepPaths) out = out.replace(/\s*path=[^\s\]]+/g, '');
  return out;
}

export interface HistoryFormatOptions extends FormatMessageOptions {
  /** 排除当前触发消息。 */
  excludeMessageId?: string;
  /** 总字符预算。 */
  maxTotalChars?: number;
}

export function formatHistory(
  messages: LarkMessage[],
  options: HistoryFormatOptions = {},
): string {
  const maxTotalChars = options.maxTotalChars ?? 12_000;
  const lines: string[] = [];
  let used = 0;
  for (const message of messages) {
    if (message.deleted) continue;
    if (options.excludeMessageId && message.messageId === options.excludeMessageId) continue;
    const line = formatMessageLine(message, options);
    if (!line) continue;
    if (used + line.length > maxTotalChars) {
      lines.push('…（更早的消息已省略）');
      break;
    }
    lines.push(line);
    used += line.length;
  }
  return lines.join('\n');
}
