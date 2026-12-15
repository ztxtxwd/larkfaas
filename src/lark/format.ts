import { looksLikeMarkdown, singleLine, stripMarkdown, truncate } from '../utils/text.js';

export type OutboundMsgType =
  | 'text'
  | 'post'
  | 'image'
  | 'file'
  | 'audio'
  | 'media'
  | 'sticker'
  | 'interactive'
  | 'share_chat'
  | 'share_user'
  | 'system';

export interface OutboundMessage {
  msgType: OutboundMsgType;
  /** 对象会在发送时 JSON.stringify；飞书要求 content 是字符串。 */
  content: unknown;
  /** 仅用于日志/卡片摘要，不发给飞书。 */
  summary?: string;
}

export interface PostNode {
  tag: string;
  text?: string;
  href?: string;
  user_id?: string;
  user_name?: string;
  image_key?: string;
  file_key?: string;
  emoji_type?: string;
  language?: string;
  [key: string]: unknown;
}

export interface PostContent {
  zh_cn: {
    title?: string;
    content: PostNode[][];
  };
}

/**
 * 出站 mention 目标。飞书文本/富文本要求 open_id（ou_ 开头）；
 * `all: true` 表示 @所有人。name 同时用于在正文里定位 `@名字`。
 */
export interface MentionTarget {
  openId?: string;
  name?: string;
  all?: boolean;
}

export interface TextMessageOptions {
  /** 把正文中的 `@名字` 转成飞书 mention 标签。 */
  mentions?: MentionTarget[];
}

export interface PostInput {
  title?: string;
  /** 支持传纯文本（按行拆段）或完整的 post 段落结构。 */
  paragraphs: string | Array<string | PostNode[]>;
  /** 把正文中的 `@名字` 转成富文本 at 节点。 */
  mentions?: MentionTarget[];
}

export interface MarkdownCardOptions {
  title?: string;
  /** 卡片 header 主题色，默认 blue。 */
  template?: string;
  /** 把正文中的 `@名字` 转成卡片 markdown 的 `<at id=...></at>`。 */
  mentions?: MentionTarget[];
}

function mentionLabel(mention: MentionTarget): string {
  return `@${mention.all ? mention.name?.trim() || '所有人' : mention.name?.trim() || '用户'}`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 文本消息的 mention 标签：`<at user_id="ou_x">昵称</at>`。 */
export function atUser(openId: string, name: string): string {
  return `<at user_id="${escapeAttr(openId)}">${escapeText(name)}</at>`;
}

/** @所有人。 */
export function atAll(): string {
  return '<at user_id="all">所有人</at>';
}

/** 富文本 at 节点。 */
export function postMentionNode(mention: MentionTarget): PostNode {
  if (mention.all) {
    return { tag: 'at', user_id: 'all', user_name: mention.name?.trim() || '所有人' };
  }
  const openId = mention.openId?.trim();
  if (!openId) return { tag: 'text', text: mentionLabel(mention) };
  return { tag: 'at', user_id: openId, user_name: mention.name?.trim() || '用户' };
}

function textMentionTag(mention: MentionTarget): string {
  if (mention.all) return atAll();
  const openId = mention.openId?.trim();
  return openId ? atUser(openId, mention.name?.trim() || '用户') : mentionLabel(mention);
}

function cardMentionTag(mention: MentionTarget): string {
  if (mention.all) return '<at id=all></at>';
  const openId = mention.openId?.trim();
  return openId ? `<at id=${escapeAttr(openId)}></at>` : mentionLabel(mention);
}

/** `@名字` 的匹配；英文/数字结尾时要求词边界，避免 @Tom 命中 @Tommy。 */
function mentionTokenRegex(name: string, flags = ''): RegExp {
  const boundary = /[A-Za-z0-9_]$/.test(name) ? '(?![A-Za-z0-9_])' : '';
  return new RegExp(`${escapeRegExp(`@${name}`)}${boundary}`, flags);
}

/**
 * 把正文里的 `@名字` 替换成目标格式的 mention 结构。
 *
 * 单趟扫描所有 token（而非逐个 mention 做字符串替换）：后渲染的替换结果
 * 不会被当成正文再扫一遍，避免名字里含 `@另一人` 时生成嵌套 `<at>` 标签。
 * @所有人同时认 `@所有人` 与 `@all` 两种写法，与 findUnplacedMentions 一致。
 */
function replaceMentionTokens(
  text: string,
  mentions: MentionTarget[],
  render: (mention: MentionTarget) => string,
): string {
  if (mentions.length === 0) return text;
  const targets: Array<{ mention: MentionTarget; token: string }> = [];
  for (const mention of mentions) {
    const name = mention.name?.trim() || (mention.all ? '所有人' : '');
    if (name) targets.push({ mention, token: `@${name}` });
    if (mention.all) targets.push({ mention, token: '@all' });
  }
  if (targets.length === 0) return text;
  targets.sort((a, b) => b.token.length - a.token.length);
  const pattern = new RegExp(
    targets
      .map((target) => {
        const boundary = /[A-Za-z0-9_]$/.test(target.token) ? '(?![A-Za-z0-9_])' : '';
        return `${escapeRegExp(target.token)}${boundary}`;
      })
      .join('|'),
    'g',
  );
  return text.replace(pattern, (match) => {
    const target = targets.find((item) => item.token === match);
    return target ? render(target.mention) : match;
  });
}

/** 纯文本消息的 mention 处理。 */
export function applyTextMentions(text: string, mentions: MentionTarget[]): string {
  return replaceMentionTokens(text, mentions, textMentionTag);
}

/** 卡片 markdown 的 mention 处理；同时把文本风格的 at 标签转成卡片语法。 */
export function applyCardMentions(markdown: string, mentions: MentionTarget[]): string {
  return textMentionsToCardMarkdown(replaceMentionTokens(markdown, mentions, cardMentionTag));
}

/**
 * `<at user_id="ou_x">张三</at>` → `<at id=ou_x></at>`。
 * 卡片 markdown 的 mention 语法不带引号、由客户端渲染昵称。
 */
export function textMentionsToCardMarkdown(markdown: string): string {
  return markdown.replace(
    /<at\b[^>]*\b(?:user_id|open_id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>[\s\S]*?<\/at>/gi,
    (match, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined) => {
      const id = (doubleQuoted ?? singleQuoted ?? bare ?? '').trim();
      if (!id) return match;
      return id === 'all' ? '<at id=all></at>' : `<at id=${escapeAttr(id)}></at>`;
    },
  );
}

function splitTextNodeByMentions(text: string, mentions: MentionTarget[]): PostNode[] {
  const targets = mentions.flatMap((mention) => {
    const name = mention.name?.trim() || (mention.all ? '所有人' : '');
    const out: Array<{ mention: MentionTarget; token: string }> = [];
    if (name) out.push({ mention, token: `@${name}` });
    if (mention.all) out.push({ mention, token: '@all' });
    return out;
  });
  if (targets.length === 0) return [{ tag: 'text', text }];
  targets.sort((a, b) => b.token.length - a.token.length);
  const pattern = new RegExp(
    targets
      .map((target) => {
        const boundary = /[A-Za-z0-9_]$/.test(target.token) ? '(?![A-Za-z0-9_])' : '';
        return `${escapeRegExp(target.token)}${boundary}`;
      })
      .join('|'),
    'g',
  );
  const nodes: PostNode[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push({ tag: 'text', text: text.slice(last, index) });
    const target = targets.find((item) => item.token === match[0]);
    nodes.push(target ? postMentionNode(target.mention) : { tag: 'text', text: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) nodes.push({ tag: 'text', text: text.slice(last) });
  return nodes.length > 0 ? nodes : [{ tag: 'text', text }];
}

/**
 * 把 post 段落里的 `@名字` 转成可发送的节点：
 * - text 节点拆成 text / at 节点；
 * - md 节点使用飞书 markdown 扩展语法 `<at user_id="ou_x">昵称</at>`。
 */
export function applyPostMentions(
  paragraphs: PostNode[][],
  mentions: MentionTarget[],
): PostNode[][] {
  if (mentions.length === 0) return paragraphs;
  return paragraphs.map((nodes) =>
    nodes.flatMap((node) => {
      if (node.tag === 'text' && typeof node.text === 'string') {
        return splitTextNodeByMentions(node.text, mentions);
      }
      if (
        (node.tag === 'md' || node.tag === 'markdown') &&
        typeof node.text === 'string'
      ) {
        return [
          {
            ...node,
            text: replaceMentionTokens(node.text, mentions, textMentionTag),
          },
        ];
      }
      return [node];
    }),
  );
}

/**
 * 处理任意 post content（事件里的平铺结构或发送接口的 locale 包装）。
 * 只改 text 节点，其他节点原样保留。
 */
export function applyPostContentMentions(
  content: unknown,
  mentions: MentionTarget[],
): unknown {
  if (mentions.length === 0 || !content || typeof content !== 'object' || Array.isArray(content)) {
    return content;
  }
  const record = content as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    return {
      ...record,
      content: applyPostMentions(record.content as PostNode[][], mentions),
    };
  }
  const out: Record<string, unknown> = { ...record };
  for (const [key, value] of Object.entries(record)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const body = value as Record<string, unknown>;
    if (Array.isArray(body.content)) {
      out[key] = {
        ...body,
        content: applyPostMentions(body.content as PostNode[][], mentions),
      };
    }
  }
  return out;
}

/** 找出提供了 mention 但正文里没有 `@名字` 位置的目标，用于工具层报错。 */
export function findUnplacedMentions(text: string, mentions: MentionTarget[]): MentionTarget[] {
  return mentions.filter((mention) => {
    const name = mention.name?.trim() || (mention.all ? '所有人' : '');
    if (name && mentionTokenRegex(name).test(text)) return false;
    if (mention.all && text.includes('@all')) return false;
    if (mention.openId) {
      const id = escapeRegExp(mention.openId.trim());
      const tag = new RegExp(
        `<at\\b[^>]*\\b(?:user_id|open_id|id)\\s*=\\s*["']?${id}["'\\s>]`,
        'i',
      );
      if (tag.test(text)) return false;
    }
    return true;
  });
}

/** 纯文本按空行拆成 post 段落；发送端和 text+image 合成富文本共用。 */
export function textToPostParagraphs(text: string): PostNode[][] {
  return text
    .split(/\n{2,}/)
    .map((block) => [{ tag: 'text', text: block }] as PostNode[])
    .filter((nodes) => nodes.some((node) => (node.text ?? '').trim().length > 0));
}

export const LarkMessages = {
  text(text: string, options: TextMessageOptions = {}): OutboundMessage {
    const content = options.mentions?.length ? applyTextMentions(text, options.mentions) : text;
    return { msgType: 'text', content: { text: content }, summary: text };
  },

  /** 富文本消息（post）。 */
  post(input: PostInput): OutboundMessage {
    let paragraphs: PostNode[][] =
      typeof input.paragraphs === 'string'
        ? textToPostParagraphs(input.paragraphs)
        : input.paragraphs.map((paragraph) =>
            typeof paragraph === 'string'
              ? [{ tag: 'text', text: paragraph }]
              : paragraph,
          );
    if (input.mentions?.length) paragraphs = applyPostMentions(paragraphs, input.mentions);
    const content: PostContent = {
      zh_cn: {
        ...(input.title ? { title: input.title } : {}),
        content: paragraphs.length > 0 ? paragraphs : [[{ tag: 'text', text: '' }]],
      },
    };
    return {
      msgType: 'post',
      content,
      summary: input.title ?? paragraphs.flat().map((n) => n.text ?? n.user_name ?? '').join(' '),
    };
  },

  /**
   * Markdown 渲染成飞书卡片（schema 2.0 的 markdown 组件）。
   * 飞书原生文本消息不渲染 markdown，这是最接近聊天体验的做法。
   */
  markdown(markdown: string, options: MarkdownCardOptions = {}): OutboundMessage {
    return {
      msgType: 'interactive',
      content: buildMarkdownCard(markdown, options),
      summary: markdown,
    };
  },

  /** 直接发送任意卡片 JSON（schema 1.0 / 2.0 均可）。 */
  card(card: Record<string, unknown>): OutboundMessage {
    return { msgType: 'interactive', content: card };
  },

  image(imageKey: string): OutboundMessage {
    return { msgType: 'image', content: { image_key: imageKey }, summary: '[图片]' };
  },

  file(fileKey: string): OutboundMessage {
    return { msgType: 'file', content: { file_key: fileKey }, summary: '[文件]' };
  },

  /** 飞书语音消息 content 只认 file_key；时长在上传文件时传 duration。 */
  audio(fileKey: string): OutboundMessage {
    return { msgType: 'audio', content: { file_key: fileKey }, summary: '[语音]' };
  },

  /** 飞书视频消息（msg_type=media）；image_key 是可选的视频封面。 */
  media(fileKey: string, options: { imageKey?: string } = {}): OutboundMessage {
    return {
      msgType: 'media',
      content: {
        file_key: fileKey,
        ...(options.imageKey ? { image_key: options.imageKey } : {}),
      },
      summary: '[视频]',
    };
  },

  sticker(fileKey: string): OutboundMessage {
    return { msgType: 'sticker', content: { file_key: fileKey }, summary: '[表情]' };
  },

  shareChat(chatId: string): OutboundMessage {
    return { msgType: 'share_chat', content: { chat_id: chatId }, summary: '[群名片]' };
  },

  shareUser(userId: string): OutboundMessage {
    return { msgType: 'share_user', content: { user_id: userId }, summary: '[个人名片]' };
  },

  /**
   * 系统分割线（msg_type=system）。飞书只允许在单聊里发送，
   * 且需要 im:message:send_sys_msg 权限。
   */
  systemDivider(text?: string): OutboundMessage {
    const label = text?.trim();
    return {
      msgType: 'system',
      content: {
        type: 'divider',
        ...(label ? { params: { divider_text: { text: label } } } : {}),
        options: { need_rollup: true },
      },
      summary: label ? `[分割线] ${label}` : '[分割线]',
    };
  },
};

export function buildMarkdownCard(markdown: string, options: MarkdownCardOptions = {}): Record<string, unknown> {
  const content = options.mentions?.length
    ? applyCardMentions(markdown, options.mentions)
    : textMentionsToCardMarkdown(markdown);
  const summary =
    truncate(
      singleLine(stripMarkdown(markdown).replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ''), 300),
      180,
    ) || '回复';
  return {
    schema: '2.0',
    config: {
      summary: { content: summary },
    },
    ...(options.title
      ? {
          header: {
            title: { tag: 'plain_text', content: options.title },
            template: options.template ?? 'blue',
          },
        }
      : {}),
    body: {
      elements: [{ tag: 'markdown', content }],
    },
  };
}

/** 自动选择纯文本或 markdown 卡片。 */
export function autoMessage(text: string, options: TextMessageOptions = {}): OutboundMessage {
  return looksLikeMarkdown(text)
    ? LarkMessages.markdown(text, options)
    : LarkMessages.text(text, options);
}

export function toContentString(message: OutboundMessage): string {
  return typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
}

/** 卡片/富文本大小限制较紧，把长 markdown 拆成多张卡。 */
export function splitMarkdownForCards(markdown: string, maxChars = 8000): string[] {
  if (markdown.length <= maxChars) return [markdown];
  const chunks: string[] = [];
  let rest = markdown;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n## ', maxChars);
    if (cut < maxChars * 0.3) cut = rest.lastIndexOf('\n', maxChars);
    if (cut < maxChars * 0.3) cut = maxChars;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}
