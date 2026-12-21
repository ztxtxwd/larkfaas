import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { Config } from '../config.js';
import type { Lark } from '../lark/index.js';
import type { LinkService } from '../links/index.js';
import { loadForwardedImage, type UserOAuthService } from '../oauth/index.js';
import {
  LarkMessages,
  applyPostContentMentions,
  applyTextMentions,
  buildMediaMessage,
  collectFileRefs,
  findUnplacedMentions,
  formatMessageLine,
  mediaOptionsFromConfig,
  textToPostParagraphs,
  uploadFileSource,
  uploadImageSource,
  type MediaKind,
  type MediaUploadOptions,
  type MentionTarget,
  type OutboundMessage,
  type OutboundMsgType,
} from '../lark/index.js';
import { parseMessageContent, type ParsedContent, type ParsedFileRef } from '../lark/message.js';
import type { LarkMessage } from '../lark/types.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { looksLikeMarkdown, truncate } from '../utils/text.js';
import type { FileContentPreview } from '../utils/file.js';
import { filePreviewInfo, type FileFile, type FileFileStore } from '../utils/file-store.js';
import { detectImageMimeType, formatBytes } from '../utils/image.js';
import type { ImageFile, ImageFileStore } from '../utils/image-store.js';
import { errorMessage } from '../utils/async.js';
import { Logger } from '../utils/log.js';
import type { LarkReplySenderLike } from './reply.js';

export interface RunContext {
  chatId: string;
  chatType?: string;
  threadId?: string;
  /** 当前最新一条用户消息，工具默认操作它。 */
  messageId: string;
  senderOpenId?: string;
  senderName?: string;
  replySender?: LarkReplySenderLike;
}

export interface ToolDeps {
  lark: Lark;
  config: Config;
  images: ImageFileStore;
  files: FileFileStore;
  oauth?: UserOAuthService;
  /** 消息里的链接/飞书云文档读取；未启用时不注册 lark_read_url。 */
  links?: LinkService;
  logger: Logger;
  botName: string;
  botOpenId?: string;
  getContext: () => RunContext | undefined;
  resolveNames: (openIds: string[]) => Promise<Map<string, string>>;
  /**
   * 本会话已出现过的媒体 key（image_key/file_key/附件 key）与已签发本地路径。
   * LARK_ALLOW_CROSS_CHAT=false 时，发送媒体只允许引用这里登记过的 key/路径，
   * 防止模型拿另一个会话的 key 或临时文件路径直接外发（入站临时目录是全进程共用的）。由会话持有。
   */
  knownMediaKeys?: Set<string>;
  issuedMediaPaths?: Set<string>;
}

function noteMediaKey(deps: ToolDeps, key: string | undefined): void {
  if (key) deps.knownMediaKeys?.add(key);
}

function noteMediaPath(deps: ToolDeps, filePath: string | undefined): void {
  if (filePath) deps.issuedMediaPaths?.add(path.resolve(filePath));
}

function noteParsedMedia(deps: ToolDeps, parsed: ParsedContent): void {
  for (const image of parsed.images) noteMediaKey(deps, image.imageKey);
  for (const file of parsed.files) noteMediaKey(deps, file.fileKey);
  for (const attachment of parsed.attachments) noteMediaKey(deps, attachment.fileKey);
}

function textResult(
  text: string,
  details: Record<string, unknown> = {},
): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: 'text', text }], details };
}

function requireContext(deps: ToolDeps): RunContext {
  const context = deps.getContext();
  if (!context) throw new Error('当前没有可用的飞书会话上下文');
  return context;
}

function stringParam(params: Record<string, unknown>, name: string): string | undefined {
  const value = params[name];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`${name} 必须是字符串`);
  return value.trim() || undefined;
}

function numberParam(params: Record<string, unknown>, name: string): number | undefined {
  const value = params[name];
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error(`${name} 必须是数字`);
  return n;
}

function boolParam(params: Record<string, unknown>, name: string): boolean | undefined {
  const value = params[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} 必须是布尔值`);
}

function objectParam(
  params: Record<string, unknown>,
  name: string,
): Record<string, unknown> | undefined {
  const value = params[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    throw new Error(`${name} 必须是 JSON 对象`);
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error(`${name} 必须是 JSON 对象`);
}

function coerceObjectArgs(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const params = { ...(raw as Record<string, unknown>) };
  for (const key of ['card', 'content'] as const) {
    const value = params[key];
    if (typeof value === 'string') {
      try {
        const parsed: unknown = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          params[key] = parsed;
        }
      } catch {
        // 留给执行阶段给出更明确的错误。
      }
    }
  }
  return params;
}

/** 工具参数里的 mentions：正文用 @名字 标位置，这里补 open_id。 */
function mentionParams(params: Record<string, unknown>): MentionTarget[] {
  const raw = params.mentions;
  if (raw === undefined || raw === null) return [];
  const parsed = typeof raw === 'string' ? safeJsonArray(raw) : raw;
  // 容忍模型传单个对象而不是数组。
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? [parsed]
      : parsed;
  if (!Array.isArray(items)) throw new Error('mentions 必须是数组');
  return items.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`mentions[${index}] 必须是对象`);
    }
    const record = item as Record<string, unknown>;
    const all =
      record.all === true ||
      record.open_id === 'all' ||
      record.openId === 'all' ||
      record.user_id === 'all';
    const openId = all
      ? undefined
      : stringParam(record, 'open_id') ??
        stringParam(record, 'openId') ??
        stringParam(record, 'user_id');
    const name = stringParam(record, 'name');
    if (!all && !openId) {
      throw new Error(`mentions[${index}] 缺少 open_id（ou_ 开头）；@所有人请用 {"all":true}`);
    }
    if (!all && !name) {
      throw new Error(`mentions[${index}] 缺少 name；正文里需要用它写成 @名字`);
    }
    return {
      ...(all ? { all: true } : {}),
      ...(openId ? { openId } : {}),
      ...(name ? { name } : {}),
    };
  });
}

function safeJsonArray(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function assertMentionsPlaced(text: string, mentions: MentionTarget[]): void {
  const missing = findUnplacedMentions(text, mentions);
  if (missing.length === 0) return;
  const labels = missing
    .map((mention) => `@${mention.name?.trim() || (mention.all ? '所有人' : '用户')}`)
    .join('、');
  throw new Error(`正文里没有找到 ${labels}；请用 @名字 标出要 @ 的位置，或在 open_id 对应的 <at> 标签中直接指定`);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstString(
  record: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function withoutKeys(
  record: Record<string, unknown>,
  keys: string[],
): Record<string, unknown> {
  const out = { ...record };
  for (const key of keys) delete out[key];
  return out;
}

const POST_NODE_TAGS: Record<string, string> = {
  image: 'img',
  link: 'a',
  code: 'code_block',
  divider: 'hr',
  markdown: 'md',
};

/** 图片/视频节点在 post 里必须独占一段。 */
function splitMediaParagraphs(
  nodes: Array<Record<string, unknown>>,
): Array<Array<Record<string, unknown>>> {
  const paragraphs: Array<Array<Record<string, unknown>>> = [];
  let current: Array<Record<string, unknown>> = [];
  for (const node of nodes) {
    if (node.tag === 'img' || node.tag === 'media') {
      if (current.length > 0) {
        paragraphs.push(current);
        current = [];
      }
      paragraphs.push([node]);
    } else {
      current.push(node);
    }
  }
  if (current.length > 0) paragraphs.push(current);
  return paragraphs;
}

/**
 * 原生 post 节点里允许直接用本地路径/URL 表示媒体，发送前统一上传并换回
 * 飞书 key。这样模型不需要先单独发一条消息才能拿到 image_key/file_key。
 */
async function materializePostContent(
  deps: ToolDeps,
  content: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const out = { ...content };
  const bodies: Record<string, unknown>[] = [];
  if (Array.isArray(out.content) || Array.isArray(out.content_v2)) {
    bodies.push(out);
  } else {
    for (const [key, value] of Object.entries(out)) {
      const record = asRecord(value);
      if (record && (Array.isArray(record.content) || Array.isArray(record.content_v2))) {
        const body = { ...record };
        bodies.push(body);
        out[key] = body;
      }
    }
  }
  if (bodies.length === 0) {
    throw new Error(
      'type=post 的 content 需要是 {content:[[节点...]]} 或 {zh_cn:{content:[[节点...]]}}',
    );
  }

  for (const body of bodies) {
    const paragraphs = Array.isArray(body.content_v2) && body.content_v2.length > 0
      ? body.content_v2
      : body.content;
    if (!Array.isArray(paragraphs)) continue;
    const materialized = await Promise.all(
      paragraphs.map(async (paragraph) => {
        const nodes = Array.isArray(paragraph) ? paragraph : [paragraph];
        return Promise.all(
          nodes.map((node) => {
            const record = asRecord(node);
            if (!record) throw new Error('post 段落里的节点必须是对象');
            return materializePostNode(deps, record);
          }),
        );
      }),
    );
    // 飞书要求 img / media 节点各占一个段落；模型把它们写在行内时自动拆开。
    body.content = materialized.flatMap(splitMediaParagraphs);
    if (body.content !== paragraphs) delete body.content_v2;
  }
  return out;
}

/** 顶层 title 参数也能用于原生 post，避免模型把标题写在 content 外面。 */
function applyPostTitle(content: Record<string, unknown>, title: string): void {
  if (Array.isArray(content.content) || Array.isArray(content.content_v2)) {
    if (typeof content.title !== 'string' || !content.title) content.title = title;
    return;
  }
  for (const value of Object.values(content)) {
    const body = asRecord(value);
    if (
      body &&
      (Array.isArray(body.content) || Array.isArray(body.content_v2)) &&
      (typeof body.title !== 'string' || !body.title)
    ) {
      body.title = title;
    }
  }
}

async function materializePostNode(
  deps: ToolDeps,
  node: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const originalTag = typeof node.tag === 'string' ? node.tag.trim() : '';
  if (!originalTag) throw new Error('post 节点缺少 tag（text/a/at/img/media/emotion/code_block/hr/md）');
  const tag = POST_NODE_TAGS[originalTag] ?? originalTag;
  const options = mediaOptions(deps);

  switch (tag) {
    case 'img': {
      const source = firstString(node, ['image', 'src', 'path', 'source']);
      let out = withoutKeys(node, ['image', 'src', 'path', 'source']);
      if (typeof out.image_key !== 'string' || !out.image_key) {
        if (!source) {
          throw new Error('post 的 img 节点需要 image_key，或 image/path/src 本地路径/URL');
        }
        const fileName = firstString(node, ['file_name']);
        const uploaded = await uploadImageSource(
          deps.lark.im,
          { source, ...(fileName ? { fileName } : {}) },
          options,
        );
        out = { ...out, image_key: uploaded.imageKey };
      }
      return { ...out, tag: 'img' };
    }
    case 'media': {
      const source = firstString(node, ['file', 'video', 'src', 'path', 'source']);
      const coverSource = firstString(node, [
        'cover',
        'cover_image',
        'cover_path',
        'cover_src',
      ]);
      let out = withoutKeys(node, [
        'file',
        'video',
        'src',
        'path',
        'source',
        'cover',
        'cover_image',
        'cover_path',
        'cover_src',
      ]);
      if (typeof out.file_key !== 'string' || !out.file_key) {
        if (!source) {
          throw new Error('post 的 media 节点需要 file_key，或 file/path/src 本地 MP4 路径/URL');
        }
        const fileName = firstString(node, ['file_name']);
        const durationMs = numberParam(node, 'duration_ms') ?? numberParam(node, 'duration');
        const uploaded = await uploadFileSource(
          deps.lark.im,
          {
            source,
            ...(fileName ? { fileName } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
          options,
          'video',
        );
        out = {
          ...out,
          file_key: uploaded.fileKey,
          ...(uploaded.fileName ? { file_name: uploaded.fileName } : {}),
        };
      }
      if ((typeof out.image_key !== 'string' || !out.image_key) && coverSource) {
        const cover = await uploadImageSource(
          deps.lark.im,
          { source: coverSource },
          options,
        );
        out = { ...out, image_key: cover.imageKey };
      }
      return { ...out, tag: 'media' };
    }
    case 'file': {
      // 发送接口文档没有 file 节点，但历史富文本里可能出现；保留兼容。
      const source = firstString(node, ['file', 'src', 'path', 'source']);
      let out = withoutKeys(node, ['file', 'src', 'path', 'source']);
      if ((typeof out.file_key !== 'string' || !out.file_key) && source) {
        const fileName = firstString(node, ['file_name']);
        const uploaded = await uploadFileSource(
          deps.lark.im,
          { source, ...(fileName ? { fileName } : {}) },
          options,
          'file',
        );
        out = {
          ...out,
          file_key: uploaded.fileKey,
          ...(uploaded.fileName ? { file_name: uploaded.fileName } : {}),
        };
      }
      return { ...out, tag: 'file' };
    }
    case 'a': {
      const href = firstString(node, ['href', 'url']);
      return { ...withoutKeys(node, ['url']), tag: 'a', ...(href ? { href } : {}) };
    }
    case 'at': {
      const userId =
        typeof node.user_id === 'string' && node.user_id
          ? node.user_id
          : firstString(node, ['open_id', 'id']);
      if (!userId) {
        throw new Error('post 的 at 节点需要 user_id 或 open_id（@所有人用 user_id=all）');
      }
      return {
        ...withoutKeys(node, ['open_id', 'id']),
        tag: 'at',
        user_id: userId,
      };
    }
    case 'code_block': {
      const text =
        typeof node.text === 'string'
          ? node.text
          : (firstString(node, ['code']) ?? '');
      const language = firstString(node, ['language', 'lang']);
      return {
        ...withoutKeys(node, ['code', 'lang']),
        tag: 'code_block',
        text,
        ...(language ? { language } : {}),
      };
    }
    case 'emotion': {
      const emoji = firstString(node, ['emoji_type', 'emoji']);
      return {
        ...withoutKeys(node, ['emoji']),
        tag: 'emotion',
        ...(emoji ? { emoji_type: emoji } : {}),
      };
    }
    case 'md':
    case 'markdown': {
      const text =
        typeof node.text === 'string'
          ? node.text
          : (firstString(node, ['content']) ?? '');
      if (!text) throw new Error('post 的 md 节点需要 text');
      return {
        ...withoutKeys(node, ['content']),
        tag: 'md',
        text: await materializeMarkdownImages(deps, text),
      };
    }
    default:
      return originalTag === tag ? node : { ...node, tag };
  }
}

const MD_IMAGE = /(!\[[^\]]*\]\()([^)\s]+)((?:\s+["'][^"']*["'])?\))/g;

/** md 节点里的 `![alt](img_key)` 也允许写本地路径/URL，发送前自动上传。 */
async function materializeMarkdownImages(deps: ToolDeps, text: string): Promise<string> {
  if (!text.includes('![')) return text;
  let out = text;
  for (const match of [...text.matchAll(MD_IMAGE)]) {
    const source = match[2]?.trim();
    if (!source || /^img_[A-Za-z0-9_-]+$/.test(source)) continue;
    if (!looksLikeImageSource(source)) continue;
    const uploaded = await uploadImageSource(
      deps.lark.im,
      { source },
      mediaOptions(deps),
    );
    // 用函数式替换：alt/路径里的 $&、$' 等不能被当作替换模式展开。
    out = out.replace(match[0]!, () => `${match[1]}${uploaded.imageKey}${match[3]}`);
  }
  return out;
}

function looksLikeImageSource(source: string): boolean {
  if (/^(https?:\/\/|data:)/i.test(source)) return true;
  if (source.startsWith('/') || source.startsWith('./') || source.startsWith('../')) {
    return true;
  }
  return /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|heic)$/i.test(source);
}

async function buildMessage(
  deps: ToolDeps,
  params: Record<string, unknown>,
  mentions: MentionTarget[],
): Promise<OutboundMessage> {
  const card = objectParam(params, 'card');
  const markdown = stringParam(params, 'markdown');
  const text = stringParam(params, 'text');
  const rawType = stringParam(params, 'type');
  const rawContent = objectParam(params, 'content');
  const image = stringParam(params, 'image');
  const file = stringParam(params, 'file');
  const video = stringParam(params, 'video');
  const audio = stringParam(params, 'audio');
  const sticker = stringParam(params, 'sticker');
  const fileName = stringParam(params, 'file_name');
  const durationMs = numberParam(params, 'duration_ms');
  const cover = stringParam(params, 'cover');
  const title = stringParam(params, 'title');

  const media: Array<{ kind: MediaKind; source: string }> = [];
  if (image) media.push({ kind: 'image', source: image });
  if (file) media.push({ kind: 'file', source: file });
  if (video) media.push({ kind: 'video', source: video });
  if (audio) media.push({ kind: 'audio', source: audio });
  if (sticker) media.push({ kind: 'sticker', source: sticker });
  if (media.length > 1) {
    throw new Error('image / file / video / audio / sticker 一次只能传一种');
  }

  if (Boolean(rawType) !== Boolean(rawContent)) {
    throw new Error('type 和 content 需要同时提供');
  }
  const primary = [Boolean(card), Boolean(markdown), Boolean(rawType)].filter(Boolean).length;
  if (primary > 1) throw new Error('card / markdown / type+content 只能选一种');
  if (media.length > 0 && primary > 0) {
    throw new Error(
      'image / file / video / audio / sticker 不能和 card / markdown / type+content 同时使用',
    );
  }
  if (!text && primary === 0 && media.length === 0) {
    throw new Error(
      '需要提供 text、markdown、card、image/file/video/audio/sticker 或 type+content 之一',
    );
  }
  if (text && (card || markdown || rawType)) {
    throw new Error('text / markdown / card / type+content 只能选一种（text 只能和 image 搭配）');
  }

  const target = media[0];
  if (target && text && target.kind !== 'image') {
    throw new Error('text 只能和 image 一起发送（合成带图片的富文本）；其它媒体请单独发送');
  }
  if (mentions.length > 0 && card) {
    throw new Error('mentions 不支持完整卡片 JSON；请用 markdown + mentions，或自行在卡片里使用 <at id=ou_xxx></at>');
  }
  if (mentions.length > 0 && rawType && rawType !== 'text' && rawType !== 'post') {
    throw new Error(`mentions 只支持 text / markdown / type=text|post，收到 type=${rawType}`);
  }
  if (mentions.length > 0 && target) {
    if (target.kind !== 'image' || !text) {
      throw new Error('mentions 只能用于 text / post / 带文字的图片消息');
    }
  }
  if (fileName && !(target && (target.kind === 'file' || target.kind === 'video' || target.kind === 'audio'))) {
    throw new Error('file_name 只用于 file / video / audio');
  }
  if (
    durationMs !== undefined &&
    !(target && (target.kind === 'video' || target.kind === 'audio'))
  ) {
    throw new Error('duration_ms 只用于 audio / video');
  }
  if (cover && target?.kind !== 'video') {
    throw new Error('cover 只用于 video');
  }

  if (target) {
    const mediaInput = {
      source: target.source,
      ...(fileName && target.kind !== 'image' && target.kind !== 'sticker'
        ? { fileName }
        : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(cover ? { cover } : {}),
    };
    const options = mediaOptions(deps);
    if (target.kind === 'image' && text) {
      assertMentionsPlaced(text, mentions);
      const uploaded = await uploadImageSource(deps.lark.im, mediaInput, options);
      const paragraphs = textToPostParagraphs(text);
      paragraphs.push([{ tag: 'img', image_key: uploaded.imageKey }]);
      return LarkMessages.post({
        ...(title ? { title } : {}),
        paragraphs,
        ...(mentions.length > 0 ? { mentions } : {}),
      });
    }
    return buildMediaMessage(deps.lark.im, target.kind, mediaInput, options);
  }

  if (card) return LarkMessages.card(card);
  if (markdown) {
    assertMentionsPlaced(markdown, mentions);
    return LarkMessages.markdown(markdown, {
      ...(title ? { title } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
    });
  }
  if (text) {
    assertMentionsPlaced(text, mentions);
    if (deps.config.lark.replyFormat === 'card' || (deps.config.lark.replyFormat === 'auto' && looksLikeMarkdown(text))) {
      return LarkMessages.markdown(text, {
        ...(title ? { title } : {}),
        ...(mentions.length > 0 ? { mentions } : {}),
      });
    }
    return LarkMessages.text(text, mentions.length > 0 ? { mentions } : {});
  }
  if (rawType && rawContent) {
    if (rawType === 'text' && mentions.length > 0) {
      const rawText = typeof rawContent.text === 'string' ? rawContent.text : '';
      assertMentionsPlaced(rawText, mentions);
      return {
        msgType: 'text',
        content: { ...rawContent, text: applyTextMentions(rawText, mentions) },
      };
    }
    if (rawType === 'post') {
      const content = await materializePostContent(deps, rawContent);
      if (title) applyPostTitle(content, title);
      if (mentions.length > 0) {
        assertMentionsPlaced(JSON.stringify(content), mentions);
        return {
          msgType: 'post',
          content: applyPostContentMentions(content, mentions),
        };
      }
      return { msgType: 'post', content };
    }
    // 飞书原生类型叫 media；允许模型写成更直观的 video。
    const msgType = (rawType === 'video' ? 'media' : rawType) as OutboundMsgType;
    return { msgType, content: rawContent };
  }
  throw new Error('消息参数不完整');
}

function mediaOptions(deps: ToolDeps): MediaUploadOptions {
  return { ...mediaOptionsFromConfig(deps.config.lark), logger: deps.logger };
}

const STRICT_MEDIA_KEY_RES = [
  /^img_[A-Za-z0-9_-]{3,}$/,
  /^file_[A-Za-z0-9_-]{3,}$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
];

function looksLikePathText(source: string): boolean {
  return path.isAbsolute(source) || source.includes('/') || source.includes('\\') || source.startsWith('~');
}

function isFeishuKeyLike(source: string): boolean {
  if (STRICT_MEDIA_KEY_RES.some((re) => re.test(source))) return true;
  if (looksLikePathText(source)) return false;
  return /^[A-Za-z0-9_-]{20,}$/.test(source);
}

function isUnderDir(resolved: string, dir: string): boolean {
  return resolved === dir || resolved.startsWith(dir + path.sep);
}

function assertKnownMediaSource(deps: ToolDeps, raw: string): void {
  const source = raw.trim();
  if (!source) return;
  if (/^(https?:\/\/|data:)/i.test(source)) return;
  if (isFeishuKeyLike(source)) {
    if (!deps.knownMediaKeys?.has(source)) {
      throw new Error('当前配置禁止发送未在本会话出现过的媒体 key（LARK_ALLOW_CROSS_CHAT=false）');
    }
    return;
  }
  if (looksLikePathText(source)) {
    const resolved = path.resolve(source);
    if (isUnderDir(resolved, path.resolve(deps.config.lark.outboxDir))) return;
    const inboundDirs = [
      path.resolve(deps.config.lark.imageDir),
      path.resolve(deps.config.lark.fileDir),
    ];
    if (
      inboundDirs.some((dir) => isUnderDir(resolved, dir)) &&
      !deps.issuedMediaPaths?.has(resolved)
    ) {
      throw new Error('当前配置禁止发送未在本会话签发的临时文件路径（LARK_ALLOW_CROSS_CHAT=false）');
    }
  }
}

const STRICT_MEDIA_SOURCE_KEYS = new Set([
  'image_key',
  'img_key',
  'file_key',
  'image',
  'file',
  'video',
  'src',
  'path',
  'source',
  'cover',
  'cover_image',
  'cover_path',
  'cover_src',
]);

function collectMediaCandidates(node: unknown, out: string[], depth = 0): void {
  if (depth > 12 || node === null || node === undefined) return;
  if (typeof node === 'string') {
    for (const match of node.matchAll(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g)) {
      if (match[1]) out.push(match[1]);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectMediaCandidates(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (STRICT_MEDIA_SOURCE_KEYS.has(key) && typeof value === 'string') out.push(value);
    collectMediaCandidates(value, out, depth + 1);
  }
}

/**
 * 严格模式下发送前的媒体来源检查：裸飞书 key 与入站临时路径都是能力凭证，
 * 只允许引用本会话出现过的 key / 已签发路径（outbox 与 URL/data: 不受此限）。
 * 必须在 buildMessage（会读文件/上传）之前执行。
 */
function assertSendMediaSourcesKnown(deps: ToolDeps, params: Record<string, unknown>): void {
  if (deps.config.lark.allowCrossChat) return;
  const candidates: string[] = [];
  for (const field of ['image', 'file', 'video', 'audio', 'sticker', 'cover']) {
    const value = params[field];
    if (typeof value === 'string') candidates.push(value);
  }
  for (const field of ['content', 'card'] as const) {
    let value: unknown = params[field];
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value) as unknown;
      } catch {
        value = undefined;
      }
    }
    collectMediaCandidates(value, candidates);
  }
  for (const candidate of candidates) assertKnownMediaSource(deps, candidate);
}

async function sendMessageTool(deps: ToolDeps, params: Record<string, unknown>) {
  const context = requireContext(deps);
  const chatId = stringParam(params, 'chat_id');
  const threadId = stringParam(params, 'thread_id');
  const replyTo = stringParam(params, 'reply_to_message_id');
  const replyInThread = boolParam(params, 'reply_in_thread');

  if (!deps.config.lark.allowCrossChat) {
    if (chatId && chatId !== context.chatId) {
      throw new Error('当前配置禁止向其他会话发送消息（LARK_ALLOW_CROSS_CHAT=false）');
    }
    if (threadId) assertThreadAllowed(context, deps, threadId);
    if (replyTo) await assertMessageInCurrentChat(deps, context, replyTo);
    assertSendMediaSourcesKnown(deps, params);
  }

  const message = await buildMessage(deps, params, mentionParams(params));

  let sent;
  if (replyTo) {
    const inThread =
      replyInThread ?? Boolean(threadId || context.threadId || deps.config.lark.replyInThread);
    sent = await deps.lark.im.replyMessage(replyTo, { message, replyInThread: inThread });
  } else if (threadId && threadId !== context.threadId) {
    sent = await deps.lark.im.sendToThread(threadId, message);
  } else if (threadId && threadId === context.threadId) {
    sent = await deps.lark.im.replyMessage(context.messageId, { message, replyInThread: true });
  } else if (chatId && chatId !== context.chatId) {
    sent = await deps.lark.im.sendToChat(chatId, message);
  } else if (chatId) {
    sent = await deps.lark.im.sendToChat(chatId, message);
  } else {
    if (!context.replySender) {
      throw new Error('当前会话没有飞书发送目标（chat_id/message_id），无法发送默认回复');
    }
    sent = await context.replySender.sendNow(message);
  }

  // 本次上传/引用产生的 key 记入会话登记，后续发送可合法复用。
  for (const match of JSON.stringify(message.content).matchAll(
    /\b(?:img|file)_[A-Za-z0-9_-]{3,}\b/g,
  )) {
    noteMediaKey(deps, match[0]);
  }
  context.replySender?.noteToolSent();
  return textResult(
    `已发送（message_id=${sent.messageId}${sent.threadId ? `，thread_id=${sent.threadId}` : ''}）`,
    { messageId: sent.messageId, chatId: sent.chatId, threadId: sent.threadId ?? null },
  );
}

/** 严格模式下，显式操作非当前消息前先确认它属于当前 chat；无法确认时失败关闭。 */
async function assertMessageInCurrentChat(
  deps: ToolDeps,
  context: RunContext,
  messageId: string,
): Promise<void> {
  if (deps.config.lark.allowCrossChat || messageId === context.messageId) return;
  const messages = await deps.lark.im.getMessage(messageId);
  const target = messages.find((message) => message.messageId === messageId) ?? messages.at(-1);
  if (!target?.chatId) {
    // 查不到或响应缺 chat_id 时不能放行：归属不明即按跨会话拒绝。
    throw new Error('当前配置禁止操作归属不明的消息（LARK_ALLOW_CROSS_CHAT=false）');
  }
  if (target.chatId !== context.chatId) {
    throw new Error('当前配置禁止操作其他会话的消息（LARK_ALLOW_CROSS_CHAT=false）');
  }
}

function assertThreadAllowed(context: RunContext, deps: ToolDeps, threadId: string): void {
  if (deps.config.lark.allowCrossChat) return;
  if (threadId !== context.threadId) {
    throw new Error('当前配置禁止操作其他话题（LARK_ALLOW_CROSS_CHAT=false）');
  }
}

/**
 * 历史/消息记录里出现过的图片统一下载压缩到本地，返回 image_key → 临时路径。
 * 单张失败不影响整条工具结果。
 */
async function collectImagePaths(
  deps: ToolDeps,
  messages: LarkMessage[],
): Promise<Map<string, string>> {
  const limit = deps.config.lark.maxImageFiles;
  if (limit <= 0) return new Map();
  const refs = new Map<string, { imageKey: string; messageId: string }>();
  // 从新到旧收集，超限时优先保留最近消息里的图片。
  for (const message of [...messages].reverse()) {
    if (message.deleted) continue;
    for (const image of parseMessageContent(message).images) {
      noteMediaKey(deps, image.imageKey);
      if (!refs.has(image.imageKey)) refs.set(image.imageKey, image);
    }
  }
  if (refs.size === 0) return new Map();
  const files = await deps.images.loadMany(deps.lark, [...refs.values()], { limit });
  for (const file of files.values()) noteMediaPath(deps, file.path);
  return new Map([...files].map(([imageKey, file]) => [imageKey, file.path]));
}

/**
 * 历史/消息记录里出现过的文件统一下载，返回 file_key → 本地路径 + 截断预览。
 * 与图片一致：从新到旧收集，超限时优先保留最近消息里的文件。
 */
async function collectFilePreviews(
  deps: ToolDeps,
  messages: LarkMessage[],
): Promise<Map<string, FileContentPreview>> {
  const limit = deps.config.lark.maxFiles;
  if (limit <= 0) return new Map();
  const refs = collectFileRefs(messages);
  if (refs.length === 0) return new Map();
  for (const ref of refs) noteMediaKey(deps, ref.fileKey);
  const files = await deps.files.loadMany(deps.lark, refs, { limit });
  for (const file of files.values()) noteMediaPath(deps, file.path);
  return new Map([...files].map(([fileKey, file]) => [fileKey, filePreviewInfo(file)]));
}

async function historyResult(
  deps: ToolDeps,
  messages: LarkMessage[],
  options: { excludeMessageId?: string; title: string; hasMore?: boolean },
): Promise<string> {
  if (messages.length === 0) return `${options.title}\n(无消息)`;
  for (const message of messages) noteParsedMedia(deps, parseMessageContent(message));
  const ids = messages
    .filter((m) => m.sender.senderType !== 'app' && m.sender.senderType !== 'bot')
    .map((m) => m.sender.id)
    .filter(Boolean);
  const [imagePaths, filePreviews, names] = await Promise.all([
    collectImagePaths(deps, messages),
    collectFilePreviews(deps, messages),
    deps.config.lark.resolveNames && ids.length > 0
      ? deps.resolveNames(ids)
      : Promise.resolve(new Map<string, string>()),
  ]);
  const lines = messages
    .map((message) =>
      formatMessageLine(message, {
        names,
        botName: deps.botName,
        botOpenId: deps.botOpenId,
        includeIds: true,
        includeKeys: true,
        includePaths: true,
        imagePaths,
        filePreviews,
        timeZone: deps.config.lark.timeZone,
        maxChars: 600,
      }),
    )
    .filter(Boolean);
  const header = [
    options.title,
    `共 ${messages.length} 条${options.hasMore ? '（还有更早的消息）' : ''}，按时间升序：`,
  ].join('\n');
  return truncate(`${header}\n${lines.join('\n')}`, deps.config.lark.maxToolChars);
}

export function createLarkTools(deps: ToolDeps): AgentTool<any>[] {
  const sendMessage: AgentTool<any> = {
    name: 'lark_send_message',
    label: '发送飞书消息',
    description:
      '向当前会话或指定 chat/thread 发送消息，也可以回复指定消息。' +
      '文本/富文本四选一：text（纯文本）、markdown（渲染成卡片）、card（完整卡片 JSON 对象）、type+content（原生消息类型）。' +
      'type 支持飞书可发送的全部类型：text / post / image / file / audio / media（也可写 video）/ sticker / interactive / share_chat / share_user / system（仅单聊分割线）。' +
      '原生 post 的 content 是 {title?, content:[[节点...]]} 或 {zh_cn:{title?,content}}。节点：text(text,style)、a(text,href)、at(user_id)、img(image_key)、media(file_key,image_key?)、emotion(emoji_type)、code_block(language,text)、hr、md(text)。' +
      'img/media 节点也可以不传 key，改用 image/file/video/path/src 传本地路径或 http(s) URL，工具会自动上传并回填 image_key/file_key；md 节点里的 ![alt](本地路径/URL) 也会自动上传。' +
      '媒体参数：image / file / video / audio / sticker，值是本地路径、http(s) URL 或飞书 key（image 用 img_ 开头，其余用 file_ 开头或 UUID）。' +
      '本地路径只能来自允许目录（入站临时目录或 LARK_OUTBOX_DIR）；text + image 会合成一条带图片的富文本。' +
      'video 只支持 MP4，audio 只支持 OPUS；sticker 只能转发机器人收到的表情 file_key。' +
      '要 @ 人时：正文里写「@名字」，并传 mentions=[{name, open_id}]；@所有人传 {"all":true}。工具会生成飞书对应的 mention 语法。' +
      '默认目标：当前会话；传 thread_id 发到话题；传 reply_to_message_id 以回复形式发送。' +
      '调用成功后本轮结束前系统不会再自动发送你的最终文字，如需补充请再调用本工具。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '纯文本内容' },
        markdown: { type: 'string', description: 'Markdown 内容，会渲染成飞书卡片' },
        title: {
          type: 'string',
          description: 'markdown 卡片或原生 post 的标题（可选）',
        },
        card: {
          type: 'object',
          additionalProperties: true,
          description: '完整飞书卡片 JSON（schema 1.0 或 2.0）',
        },
        type: {
          type: 'string',
          enum: [
            'text',
            'post',
            'image',
            'file',
            'audio',
            'media',
            'video',
            'sticker',
            'interactive',
            'share_chat',
            'share_user',
            'system',
          ],
          description: '原生消息类型；与 content 搭配',
        },
        content: {
          type: 'object',
          additionalProperties: true,
          description: '原生消息 content 对象，例如 {"image_key":"img_..."}',
        },
        image: {
          type: 'string',
          description:
            '图片：本地路径（入站临时目录或 LARK_OUTBOX_DIR）、http(s) URL、data URL 或 image_key（img_ 开头）。与 text 同时提供时合成富文本。',
        },
        file: {
          type: 'string',
          description: '文件：本地路径、http(s) URL 或 file_key。',
        },
        video: {
          type: 'string',
          description: '视频（仅 MP4）：本地路径、http(s) URL 或 file_key。',
        },
        audio: {
          type: 'string',
          description: '语音（仅 OPUS）：本地路径、http(s) URL 或 file_key。',
        },
        sticker: {
          type: 'string',
          description: '表情包 file_key；目前飞书只允许转发机器人收到的表情。',
        },
        file_name: {
          type: 'string',
          description: 'file / video / audio 发送时展示的文件名。',
        },
        duration_ms: {
          type: 'number',
          description: '语音或视频时长（毫秒）；语音缺省时尝试从 Ogg Opus 解析。',
        },
        cover: {
          type: 'string',
          description: '视频封面：本地路径、http(s) URL 或 image_key。',
        },
        mentions: {
          type: 'array',
          description:
            '正文中要 @ 的用户。正文里必须写对应的「@名字」标出位置；@所有人用 {"all":true}。' +
            'open_id 可从消息的 mentions 行或历史里的 mentions 信息获取。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '显示名，也是正文里的 @名字' },
              open_id: { type: 'string', description: '用户 open_id（ou_ 开头）' },
              all: { type: 'boolean', description: '是否 @所有人' },
            },
            additionalProperties: false,
          },
        },
        chat_id: { type: 'string', description: '目标 chat_id；默认当前会话' },
        thread_id: { type: 'string', description: '目标 thread_id；默认当前话题/会话' },
        reply_to_message_id: {
          type: 'string',
          description: '要回复的 message_id；默认不引用，只发到当前会话',
        },
        reply_in_thread: {
          type: 'boolean',
          description: '回复时是否以话题形式发送；默认在当前话题内或按系统配置',
        },
      },
      additionalProperties: false,
    },
    // 兼容模型把 card/content 序列化成字符串传入。
    prepareArguments: coerceObjectArgs,
    execute: async (_toolCallId, raw) => sendMessageTool(deps, raw as Record<string, unknown>),
  };

  const reactionExamples = ['THUMBSUP'];
  if (deps.config.lark.doneReaction) reactionExamples.push(deps.config.lark.doneReaction);
  reactionExamples.push('OnIt', 'OK', 'HEART', 'Fire');
  const reactionExampleText = [...new Set(reactionExamples)].join('、');
  const addReaction: AgentTool<any> = {
    name: 'lark_add_reaction',
    label: '添加表情回复',
    description:
      `给指定消息添加飞书表情回复，默认操作当前用户消息。emoji_type 使用飞书枚举（大小写敏感），如 ${reactionExampleText}。`,
    parameters: {
      type: 'object',
      properties: {
        emoji_type: { type: 'string', description: '飞书 emoji_type，例如 THUMBSUP' },
        message_id: { type: 'string', description: '目标 message_id；默认当前用户消息' },
      },
      required: ['emoji_type'],
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const context = requireContext(deps);
      const params = raw as Record<string, unknown>;
      const emoji = stringParam(params, 'emoji_type');
      if (!emoji) throw new Error('emoji_type 不能为空');
      const messageId = stringParam(params, 'message_id') ?? context.messageId;
      await assertMessageInCurrentChat(deps, context, messageId);
      const reactionId = await deps.lark.im.addReaction(messageId, emoji);
      return textResult(`已添加表情回复（reaction_id=${reactionId}）`, { reactionId, messageId });
    },
  };

  const removeReaction: AgentTool<any> = {
    name: 'lark_remove_reaction',
    label: '移除表情回复',
    description:
      '移除机器人自己加在指定消息上的表情回复。可传 reaction_id 精确删除，或传 emoji_type 删除该类型的所有机器人表情回复。默认操作当前用户消息。',
    parameters: {
      type: 'object',
      properties: {
        emoji_type: { type: 'string', description: '按 emoji_type 删除' },
        reaction_id: { type: 'string', description: '按 reaction_id 精确删除' },
        message_id: { type: 'string', description: '目标 message_id；默认当前用户消息' },
      },
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const context = requireContext(deps);
      const params = raw as Record<string, unknown>;
      const messageId = stringParam(params, 'message_id') ?? context.messageId;
      await assertMessageInCurrentChat(deps, context, messageId);
      const reactionId = stringParam(params, 'reaction_id');
      if (reactionId) {
        await deps.lark.im.removeReaction(messageId, reactionId);
        return textResult('已移除表情回复（1 条）', { removed: 1 });
      }
      const emoji = stringParam(params, 'emoji_type');
      if (!emoji) throw new Error('需要提供 reaction_id 或 emoji_type');
      const removed = await deps.lark.im.removeReactionByEmoji(messageId, emoji);
      return textResult(`已移除表情回复（${removed} 条）`, { removed });
    },
  };

  const getChatHistory: AgentTool<any> = {
    name: 'lark_get_chat_history',
    label: '读取群聊记录',
    description:
      '读取当前或指定 chat 的最近消息，按时间升序返回，带发送者昵称和 message_id。图片会下载压缩到本地临时文件，占位符里带 path。用于了解上下文或查找要回复的消息。',
    parameters: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: '目标 chat_id；默认当前会话' },
        limit: { type: 'number', description: '返回条数，默认 20，最大 100' },
        before: {
          type: 'string',
          description: '只取该时间之前的消息：毫秒时间戳或 ISO 时间字符串',
        },
      },
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const context = requireContext(deps);
      const params = raw as Record<string, unknown>;
      const chatId = stringParam(params, 'chat_id') ?? context.chatId;
      if (!deps.config.lark.allowCrossChat && chatId !== context.chatId) {
        throw new Error('当前配置禁止读取其他会话（LARK_ALLOW_CROSS_CHAT=false）');
      }
      const limit = Math.max(1, Math.min(100, Math.floor(numberParam(params, 'limit') ?? 20)));
      const before = parseBefore(params.before);
      const result = await deps.lark.im.getChatHistory(chatId, {
        limit,
        ...(before ? { beforeMs: before } : {}),
      });
      const text = await historyResult(deps, result.messages, {
        excludeMessageId: context.messageId,
        title: `chat_id=${chatId}`,
        hasMore: result.hasMore,
      });
      return textResult(text, { count: result.messages.length, hasMore: result.hasMore });
    },
  };

  const getThreadHistory: AgentTool<any> = {
    name: 'lark_get_thread_history',
    label: '读取话题记录',
    description:
      '读取当前或指定 thread/topic 的消息，按时间升序返回。图片会下载压缩到本地临时文件，占位符里带 path。默认读取当前消息所在话题。',
    parameters: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '目标 thread_id；默认当前话题' },
        limit: { type: 'number', description: '返回条数，默认 20，最大 100' },
      },
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const context = requireContext(deps);
      const params = raw as Record<string, unknown>;
      const threadId = stringParam(params, 'thread_id') ?? context.threadId;
      if (!threadId) throw new Error('当前消息不在话题里；请提供 thread_id');
      if (!deps.config.lark.allowCrossChat && threadId !== context.threadId) {
        throw new Error('当前配置禁止读取其他话题（LARK_ALLOW_CROSS_CHAT=false）');
      }
      const limit = Math.max(1, Math.min(100, Math.floor(numberParam(params, 'limit') ?? 20)));
      const result = await deps.lark.im.getThreadHistory(threadId, { limit });
      const text = await historyResult(deps, result.messages, {
        excludeMessageId: context.messageId,
        title: `thread_id=${threadId}`,
        hasMore: result.hasMore,
      });
      return textResult(text, { count: result.messages.length, hasMore: result.hasMore });
    },
  };

  const getMessage: AgentTool<any> = {
    name: 'lark_get_message',
    label: '读取单条消息',
    description:
      '按 message_id 读取消息详情；合并转发会展开其子消息。图片会下载压缩到本地临时文件，占位符里带 path。用于查看历史卡片、合并转发或某条消息的完整内容。',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: '目标 message_id' },
      },
      required: ['message_id'],
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const context = requireContext(deps);
      const params = raw as Record<string, unknown>;
      const messageId = stringParam(params, 'message_id');
      if (!messageId) throw new Error('message_id 不能为空');
      const messages = await deps.lark.im.getMessage(messageId);
      if (messages.length === 0) return textResult('没有找到消息');
      if (!deps.config.lark.allowCrossChat) {
        // 只按根消息归属判断：合并转发在当前会话时，子消息保留来源 chat_id
        // 也不应误拒；根消息 chat_id 缺失则失败关闭。
        const root = messages.find((message) => message.messageId === messageId) ?? messages[0]!;
        if (!root.chatId || root.chatId !== context.chatId) {
          throw new Error('当前配置禁止读取其他会话的消息（LARK_ALLOW_CROSS_CHAT=false）');
        }
      }
      for (const message of messages) noteParsedMedia(deps, parseMessageContent(message));
      const ids = messages
        .filter((m) => m.sender.senderType !== 'app' && m.sender.senderType !== 'bot')
        .map((m) => m.sender.id)
        .filter(Boolean);
      const names =
        deps.config.lark.resolveNames && ids.length > 0
          ? await deps.resolveNames(ids)
          : new Map<string, string>();
      const imagePaths = await collectImagePaths(deps, messages);
      const filePreviews = await collectFilePreviews(deps, messages);
      const lines = messages.map((message) =>
        formatMessageLine(message, {
          names,
          botName: deps.botName,
          botOpenId: deps.botOpenId,
          includeIds: true,
          includeKeys: true,
          includePaths: true,
          imagePaths,
          filePreviews,
          timeZone: deps.config.lark.timeZone,
          maxChars: 3000,
        }),
      );
      return textResult(
        truncate(lines.filter(Boolean).join('\n'), deps.config.lark.maxToolChars),
        { count: messages.length },
      );
    },
  };

  const readImage: AgentTool<any> = {
    name: 'lark_read_image',
    label: '查看图片',
    description:
      '下载图片、压缩后保存到本地临时文件，并在输出里给出本地路径（path）。模型支持图片输入时会同时把图片内容提供给你；不支持时仍然可以用路径把图片交给其它工具/流程。' +
      '默认查看当前消息的图片；查看历史图片时传 message_id，或用 image_key 指定。一次最多 2 张。',
    parameters: {
      type: 'object',
      properties: {
        message_id: {
          type: 'string',
          description: '图片所在 message_id；默认当前消息。按 message resource 兜底下载时也会用到',
        },
        image_key: { type: 'string', description: '指定图片 image_key；不传则读取该消息里的图片' },
      },
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const context = requireContext(deps);
      const params = raw as Record<string, unknown>;
      const messageId = stringParam(params, 'message_id') ?? context.messageId;
      const imageKey = stringParam(params, 'image_key');

      // 保持跨会话保护：先确认目标消息属于当前会话（chat_id 缺失时失败关闭）。
      const messages = await deps.lark.im.getMessage(messageId);
      const target = messages.find((m) => m.messageId === messageId) ?? messages.at(-1);
      if (!target) throw new Error('没有找到消息');
      if (
        !deps.config.lark.allowCrossChat &&
        (!target.chatId || target.chatId !== context.chatId)
      ) {
        throw new Error('当前配置禁止读取其他会话的图片（LARK_ALLOW_CROSS_CHAT=false）');
      }

      const targetImages = parseMessageContent(target).images;
      if (imageKey && !targetImages.some((image) => image.imageKey === imageKey)) {
        // image_key 本身是下载能力：必须属于这条消息，禁止拿任意 key 绕过 message 归属检查。
        throw new Error('image_key 不属于这条消息');
      }
      const keys = [
        ...new Set(imageKey ? [imageKey] : targetImages.map((image) => image.imageKey)),
      ].slice(0, 2);
      if (keys.length === 0) throw new Error('这条消息里没有图片');

      const vision = deps.config.model.input.includes('image');
      const content: Array<TextContent | ImageContent> = [];
      const files: ImageFile[] = [];
      const errors: string[] = [];

      const isForwardedChild = Boolean(
        target.parentId && target.chatId && target.chatId !== context.chatId,
      );

      for (const key of keys) {
        let file: ImageFile | undefined;
        try {
          file = await deps.images.load(deps.lark, { imageKey: key, messageId });
        } catch (error) {
          if (!isForwardedChild || !deps.oauth?.enabled || !context.senderOpenId) {
            errors.push(`${key}: ${errorMessage(error)}`);
            continue;
          }
          try {
            const accessToken = await deps.oauth.getAccessToken(context.senderOpenId);
            if (!accessToken) {
              errors.push(
                `${key}: 合并转发里的图片需要发送者完成飞书用户授权；如果聊天里已出现授权卡片，请点击卡片里的按钮（也可以发送 /login 触发授权）`,
              );
              continue;
            }
            file = await loadForwardedImage(
              {
                lark: deps.lark,
                images: deps.images,
                logger: deps.logger,
                windowMs: deps.config.oauth.historyWindowMs,
              },
              accessToken,
              target,
              key,
            );
          } catch (fallbackError) {
            errors.push(`${key}: ${errorMessage(fallbackError)}`);
            continue;
          }
        }

        if (!file) continue;
        files.push(file);
        noteMediaKey(deps, key);
        noteMediaPath(deps, file.path);
        const size = file.compressed
          ? `${formatBytes(file.originalBytes)} → ${formatBytes(file.bytes)}`
          : formatBytes(file.bytes);
        const dimensions = file.width && file.height ? `，${file.width}x${file.height}` : '';
        content.push({
          type: 'text',
          text: `图片已保存到本地：${file.path}（image_key=${key}，${size}${dimensions}）`,
        });
        if (vision) {
          const buffer = await readFile(file.path);
          const mimeType = detectImageMimeType(file.mimeType, buffer);
          if (mimeType) {
            content.push({
              type: 'image',
              data: buffer.toString('base64'),
              mimeType,
            });
          } else {
            content.push({
              type: 'text',
              text: `图片 ${key} 的格式无法作为图片内容提供（${file.mimeType}）`,
            });
          }
        }
      }

      if (files.length === 0) {
        throw new Error(`图片下载失败${errors.length ? `：${errors.join('；')}` : ''}`);
      }
      return {
        content,
        details: {
          count: files.length,
          files: files.map((file) => ({
            imageKey: file.imageKey,
            path: file.path,
            mimeType: file.mimeType,
            bytes: file.bytes,
            originalBytes: file.originalBytes,
            width: file.width ?? null,
            height: file.height ?? null,
            compressed: file.compressed,
          })),
          ...(errors.length > 0 ? { errors } : {}),
        },
      };
    },
  };

  const readFileTool: AgentTool<any> = {
    name: 'lark_read_file',
    label: '读取文件',
    description:
      '下载消息里的文件到本地临时文件，并返回文本内容（超过工具结果上限会截断）。' +
      `历史/富文本里的文件只带前 ${deps.config.lark.filePreviewChars} 个字符的预览；需要完整内容时用 file_key 调用本工具。` +
      '默认读取当前消息里的文件；一次最多 2 个。',
    parameters: {
      type: 'object',
      properties: {
        message_id: {
          type: 'string',
          description: '文件所在 message_id；默认当前消息',
        },
        file_key: { type: 'string', description: '指定文件 file_key；不传则读取该消息里的文件' },
      },
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const context = requireContext(deps);
      const params = raw as Record<string, unknown>;
      const messageId = stringParam(params, 'message_id') ?? context.messageId;
      const fileKey = stringParam(params, 'file_key');

      // 保持跨会话保护：先确认目标消息属于当前会话（chat_id 缺失时失败关闭）。
      const messages = await deps.lark.im.getMessage(messageId);
      const target = messages.find((message) => message.messageId === messageId) ?? messages.at(-1);
      if (!target) throw new Error('没有找到消息');
      if (
        !deps.config.lark.allowCrossChat &&
        (!target.chatId || target.chatId !== context.chatId)
      ) {
        throw new Error('当前配置禁止读取其他会话的文件（LARK_ALLOW_CROSS_CHAT=false）');
      }

      const parsed = parseMessageContent(target);
      let refs: ParsedFileRef[];
      if (fileKey) {
        const known = parsed.files.find((file) => file.fileKey === fileKey);
        if (!known) throw new Error('file_key 不属于这条消息');
        refs = [known];
      } else {
        refs = parsed.files;
      }
      refs = refs.slice(0, 2);
      if (refs.length === 0) throw new Error('这条消息里没有文件');

      const content: TextContent[] = [];
      const files: FileFile[] = [];
      const errors: string[] = [];
      const budget = Math.max(500, Math.floor(deps.config.lark.maxToolChars / refs.length));

      for (const ref of refs) {
        try {
          const file = await deps.files.load(deps.lark, ref);
          files.push(file);
          noteMediaKey(deps, ref.fileKey);
          noteMediaPath(deps, file.path);
          const size = formatBytes(file.bytes);
          content.push({
            type: 'text',
            text: `文件已保存到本地：${file.path}（file_key=${ref.fileKey}${file.fileName ? `，${file.fileName}` : ''}，${size}）`,
          });
          if (!file.isText) {
            content.push({
              type: 'text',
              text: `该文件不是可解析的文本格式（${file.mimeType}），仅提供本地路径。`,
            });
            continue;
          }
          const preview = await deps.files.readText(file, budget);
          content.push({
            type: 'text',
            text: preview.text.trim()
              ? `内容${preview.truncated ? '（已截断）' : ''}：\n${preview.text}`
              : '文件内容为空或无法解码为文本。',
          });
        } catch (error) {
          errors.push(`${ref.fileKey}: ${errorMessage(error)}`);
        }
      }

      if (files.length === 0) {
        throw new Error(`文件读取失败${errors.length ? `：${errors.join('；')}` : ''}`);
      }
      return {
        content,
        details: {
          count: files.length,
          files: files.map((file) => ({
            fileKey: file.fileKey,
            fileName: file.fileName ?? null,
            path: file.path,
            mimeType: file.mimeType,
            bytes: file.bytes,
            isText: file.isText,
            truncated: file.truncated,
          })),
          ...(errors.length > 0 ? { errors } : {}),
        },
      };
    },
  };

  const readUrl: AgentTool<any> = {
    name: 'lark_read_url',
    label: '读取链接内容',
    description:
      '读取用户消息里出现的链接背后的完整内容。自动识别普通网页和飞书云文档：' +
      '网页返回标题与正文；新版/旧版飞书文档返回全文；电子表格按工作表或范围返回单元格；' +
      '多维表格按数据表分页返回记录；知识库链接会自动解析到底层文档；云盘文件夹返回文件清单。' +
      '长内容会截断，结果末尾会说明如何用 offset、range 或 page_token 继续读取。' +
      '文档里的代码块、表格、图片等会尽量保留；文档图片会下载到本地，模型支持视觉时同时展示图片，也把本地 path 提供给工具。' +
      '用户消息里的「[链接内容]」只是预览，需要全文时调用本工具。',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: '要读取的链接；直接使用用户消息或「[链接内容]」里出现的 URL。',
        },
        offset: {
          type: 'number',
          description: '网页/文档从第几个字符开始读；用于继续读取被截断的正文。',
        },
        max_chars: {
          type: 'number',
          description: `本次最多返回多少个字符；默认 ${deps.config.lark.maxToolChars}。`,
        },
        sheet: {
          type: 'string',
          description: '电子表格的工作表名称或 sheet_id；不传则使用链接里的工作表或第一个可见工作表。',
        },
        range: {
          type: 'string',
          description:
            '电子表格的 A1 范围，例如 A1:D50 或 sheet_id!A1:D50；不传会读取默认范围。',
        },
        table: {
          type: 'string',
          description: '多维表格的数据表名称或 table_id；不传则读取第一个数据表。',
        },
        page_token: {
          type: 'string',
          description: '多维表格记录或云盘文件夹的分页 token；使用上一次结果里的值继续读。',
        },
        page_size: {
          type: 'number',
          description: '多维表格记录或云盘文件夹每页条数，默认 50。',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    execute: async (_toolCallId, raw) => {
      const links = deps.links;
      if (!links) throw new Error('链接读取未启用');
      const params = raw as Record<string, unknown>;
      const url = stringParam(params, 'url');
      if (!url) throw new Error('url 不能为空');

      const offset = numberParam(params, 'offset');
      const maxChars = numberParam(params, 'max_chars');
      const sheet = stringParam(params, 'sheet');
      const range = stringParam(params, 'range');
      const table = stringParam(params, 'table');
      const pageToken = stringParam(params, 'page_token');
      const pageSize = numberParam(params, 'page_size');

      const result = await links.read(url, {
        ...(offset !== undefined ? { offset } : {}),
        maxChars: Math.min(
          Math.max(500, Math.floor(maxChars ?? deps.config.lark.maxToolChars)),
          deps.config.lark.maxToolChars,
        ),
        ...(sheet ? { sheet } : {}),
        ...(range ? { range } : {}),
        ...(table ? { table } : {}),
        ...(pageToken ? { pageToken } : {}),
        ...(pageSize !== undefined ? { pageSize: Math.floor(pageSize) } : {}),
      });

      const content: Array<TextContent | ImageContent> = [
        { type: 'text', text: result.text },
      ];
      const imageFiles = result.images ?? [];
      for (const image of imageFiles) noteMediaPath(deps, image.path);
      if (imageFiles.length > 0 && deps.config.model.input.includes('image')) {
        // 和 lark_read_image 一致：一次最多展示 2 张，避免上下文被图片挤爆。
        for (const image of imageFiles.slice(0, 2)) {
          try {
            const buffer = await readFile(image.path);
            const mimeType = detectImageMimeType(image.mimeType, buffer);
            if (mimeType) {
              content.push({
                type: 'image',
                data: buffer.toString('base64'),
                mimeType,
              });
            } else {
              content.push({
                type: 'text',
                text: `图片 ${image.path} 的格式无法作为图片内容提供（${image.mimeType}）`,
              });
            }
          } catch (error) {
            content.push({
              type: 'text',
              text: `图片读取失败：${image.path}（${errorMessage(error)}）`,
            });
          }
        }
      }

      return {
        content,
        details: {
          url: result.url,
          kind: result.kind,
          ...(result.title ? { title: result.title } : {}),
          ...result.details,
          ...(result.images
            ? {
                images: result.images.map((image) => ({
                  path: image.path,
                  mimeType: image.mimeType,
                  ...(image.alt ? { alt: image.alt } : {}),
                  ...(image.bytes !== undefined ? { bytes: image.bytes } : {}),
                })),
              }
            : {}),
          ...(result.next ? { next: result.next } : {}),
        },
      };
    },
  };

  return [
    sendMessage,
    addReaction,
    removeReaction,
    getChatHistory,
    getThreadHistory,
    getMessage,
    readImage,
    readFileTool,
    ...(deps.links ? [readUrl] : []),
  ];
}

function parseBefore(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
    const asDate = Date.parse(value);
    if (!Number.isNaN(asDate)) return asDate;
  }
  throw new Error('before 需要是毫秒时间戳或 ISO 时间字符串');
}

export type { AgentTool };
