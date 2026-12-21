import { randomUUID } from 'node:crypto';
import { LarkApiError, LarkHttpClient } from './client.js';
import { toContentString, type OutboundMessage } from './format.js';
import { normalizeMessage } from './message.js';
import type {
  DownloadResourceResult,
  LarkMessage,
  LarkMessageListOptions,
  LarkMessageListResult,
  LarkReaction,
  LarkSentMessage,
} from './types.js';
import { errorMessage } from '../utils/async.js';
import { Logger } from '../utils/log.js';

interface RawMessageItem extends Record<string, unknown> {
  message_id?: string;
}

interface RawListResponse {
  code: number;
  msg?: string;
  data?: {
    items?: RawMessageItem[];
    has_more?: boolean;
    page_token?: string;
  };
}

interface RawSentResponse {
  code: number;
  msg?: string;
  data?: {
    message_id?: string;
    chat_id?: string;
    thread_id?: string;
    create_time?: string | number;
  };
}

interface RawReactionItem {
  reaction_id?: string;
  operator?: { operator_id?: string; operator_type?: string };
  reaction_type?: { emoji_type?: string };
  action_time?: string | number;
}

interface RawReactionResponse {
  code: number;
  msg?: string;
  data?: {
    reaction_id?: string;
    items?: RawReactionItem[];
    has_more?: boolean;
    page_token?: string;
  };
}

export interface SendMessageInput {
  receiveId: string;
  receiveIdType?: 'chat_id' | 'open_id' | 'user_id' | 'email';
  message: OutboundMessage;
  /** 飞书幂等键，1 小时内相同 uuid 至多成功发送一条；不传则自动生成。 */
  uuid?: string;
}

export interface ReplyMessageInput {
  message: OutboundMessage;
  replyInThread?: boolean;
  uuid?: string;
}

export interface SendOptions {
  uuid?: string;
  /** 回复时是否以话题形式回复。 */
  replyInThread?: boolean;
}

/** 分页硬上限：防止 has_more 恒真 / page_token 重复时无限循环（每页最多 50 条）。 */
const MAX_PAGES = 100;

export type FileUploadType = 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';

/**
 * 飞书 IM API 的薄封装。
 *
 * 设计目标：
 * - agent 工具与硬编码逻辑共用同一套方法；
 * - 每个方法对应一个明确的飞书接口，不把「发送」「回复」「发到话题」混在一起；
 * - 返回值统一成 LarkSentMessage / LarkMessage，便于上层做会话状态。
 */
export class LarkIm {
  constructor(
    private readonly client: LarkHttpClient,
    private readonly logger: Logger,
  ) {}

  async sendMessage(input: SendMessageInput): Promise<LarkSentMessage> {
    const payload = await this.client.request<RawSentResponse>({
      method: 'POST',
      path: '/im/v1/messages',
      query: { receive_id_type: input.receiveIdType ?? 'chat_id' },
      json: {
        receive_id: input.receiveId,
        msg_type: input.message.msgType,
        content: toContentString(input.message),
        uuid: input.uuid ?? randomUUID(),
      },
    });
    return this.sentFrom(payload, input.receiveId);
  }

  async replyMessage(
    messageId: string,
    input: ReplyMessageInput,
  ): Promise<LarkSentMessage> {
    const payload = await this.client.request<RawSentResponse>({
      method: 'POST',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      json: {
        msg_type: input.message.msgType,
        content: toContentString(input.message),
        ...(typeof input.replyInThread === 'boolean'
          ? { reply_in_thread: input.replyInThread }
          : {}),
        uuid: input.uuid ?? randomUUID(),
      },
    });
    return this.sentFrom(payload, '');
  }

  /** 发到指定 chat（不引用任何消息）。 */
  async sendToChat(chatId: string, message: OutboundMessage, options: SendOptions = {}): Promise<LarkSentMessage> {
    return this.sendMessage({ receiveId: chatId, receiveIdType: 'chat_id', message, uuid: options.uuid });
  }

  /**
   * 发到指定话题。飞书没有 receive_id_type=thread_id，
   * 只能拿到话题里最新一条消息，再以 reply_in_thread=true 回复进去。
   */
  async sendToThread(
    threadId: string,
    message: OutboundMessage,
    options: SendOptions = {},
  ): Promise<LarkSentMessage> {
    const latest = await this.getThreadHistory(threadId, { limit: 1 });
    const anchor = latest.messages.at(-1);
    if (!anchor) {
      throw new LarkApiError(`话题 ${threadId} 里没有可回复的消息`, { path: '/im/v1/messages' });
    }
    this.logger.debug('send to thread via anchor', { threadId, anchor: anchor.messageId });
    return this.replyMessage(anchor.messageId, {
      message,
      replyInThread: true,
      uuid: options.uuid,
    });
  }

  /** 回复指定消息；默认沿用调用方给的话题设置。 */
  async reply(
    messageId: string,
    message: OutboundMessage,
    options: { replyInThread?: boolean; uuid?: string } = {},
  ): Promise<LarkSentMessage> {
    return this.replyMessage(messageId, {
      message,
      replyInThread: options.replyInThread,
      uuid: options.uuid,
    });
  }

  /** 编辑已发送的文本消息（飞书只支持 text/post，且单条最多编辑 20 次）。 */
  async updateText(messageId: string, text: string): Promise<void> {
    await this.client.request({
      method: 'PUT',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}`,
      json: { msg_type: 'text', content: JSON.stringify({ text }) },
    });
  }

  async recallMessage(messageId: string): Promise<void> {
    await this.client.request({
      method: 'DELETE',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}`,
    });
  }

  async addReaction(messageId: string, emojiType: string): Promise<string> {
    assertEmojiType(emojiType);
    const payload = await this.client.request<RawReactionResponse>({
      method: 'POST',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      json: { reaction_type: { emoji_type: emojiType } },
    });
    const reactionId = payload.data?.reaction_id;
    if (!reactionId) throw new LarkApiError('添加表情回复成功但响应里没有 reaction_id');
    return reactionId;
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.client.request({
      method: 'DELETE',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
    });
  }

  /**
   * 移除机器人自己的表情回复：优先用 addReaction 返回的 reaction_id 直接 DELETE，
   * 只需要 im:message.reactions:write_only；没有 reaction_id 或按 id 删除失败时，
   * 回退到 list + emoji 过滤删除（需要额外的 reactions:read 权限）。
   */
  async removeOwnReaction(
    messageId: string,
    emojiType: string,
    reactionId?: string,
  ): Promise<number> {
    if (reactionId) {
      try {
        await this.removeReaction(messageId, reactionId);
        return 1;
      } catch (error) {
        this.logger.warn('remove reaction by id failed, falling back to emoji', {
          messageId,
          reactionId,
          error: errorMessage(error),
        });
      }
    }
    if (!emojiType) return 0;
    return this.removeReactionByEmoji(messageId, emojiType);
  }

  /**
   * 按 emoji 类型移除机器人自己加的表情回复。
   * 飞书删除接口只认 reaction_id，所以先列出再过滤、逐条删除。
   */
  async removeReactionByEmoji(messageId: string, emojiType: string): Promise<number> {
    assertEmojiType(emojiType);
    let pageToken: string | undefined;
    let removed = 0;
    let pages = 0;
    do {
      pages += 1;
      const payload = await this.client.request<RawReactionResponse>({
        method: 'GET',
        path: `/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        query: {
          reaction_type: emojiType,
          page_size: 50,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      const items = payload.data?.items ?? [];
      for (const item of items) {
        if (!item.reaction_id) continue;
        if (!this.isOwnReaction(item)) continue;
        try {
          await this.removeReaction(messageId, item.reaction_id);
          removed += 1;
        } catch (error) {
          this.logger.warn('remove reaction failed', {
            messageId,
            reactionId: item.reaction_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const nextToken = payload.data?.has_more ? payload.data?.page_token : undefined;
      if (nextToken && nextToken === pageToken) {
        this.logger.warn('reaction pagination stuck, stopping', { messageId });
        break;
      }
      pageToken = nextToken;
    } while (pageToken && pages < MAX_PAGES);
    return removed;
  }

  async listReactions(
    messageId: string,
    options: { emojiType?: string; limit?: number } = {},
  ): Promise<LarkReaction[]> {
    const limit = clamp(options.limit ?? 100, 1, 200);
    const out: LarkReaction[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      pages += 1;
      const payload = await this.client.request<RawReactionResponse>({
        method: 'GET',
        path: `/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        query: {
          ...(options.emojiType ? { reaction_type: options.emojiType } : {}),
          page_size: Math.min(50, limit - out.length),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      for (const item of payload.data?.items ?? []) {
        if (!item.reaction_id) continue;
        out.push({
          reactionId: item.reaction_id,
          emojiType: item.reaction_type?.emoji_type ?? '',
          operatorType: item.operator?.operator_type,
          operatorId: item.operator?.operator_id,
          actionTime: toNumber(item.action_time),
        });
        if (out.length >= limit) break;
      }
      const nextToken = payload.data?.has_more ? payload.data?.page_token : undefined;
      if (nextToken && nextToken === pageToken) {
        this.logger.warn('reaction pagination stuck, stopping', { messageId });
        break;
      }
      pageToken = nextToken;
    } while (pageToken && out.length < limit && pages < MAX_PAGES);
    return out;
  }

  /** 获取指定 chat 的消息记录（按时间升序返回）。 */
  async getChatHistory(
    chatId: string,
    options: LarkMessageListOptions = {},
  ): Promise<LarkMessageListResult> {
    return this.listMessages('chat', chatId, options);
  }

  /**
   * 用 user_access_token 读取 chat 历史。
   * 机器人不在群里时，合并转发里的图片需要靠发送者的用户身份回来源群查原消息。
   */
  async getChatHistoryAsUser(
    accessToken: string,
    chatId: string,
    options: LarkMessageListOptions = {},
  ): Promise<LarkMessageListResult> {
    return this.listMessages('chat', chatId, options, accessToken);
  }

  /** 获取指定 topic/thread 的消息记录（按时间升序返回）。 */
  async getThreadHistory(
    threadId: string,
    options: LarkMessageListOptions = {},
  ): Promise<LarkMessageListResult> {
    return this.listMessages('thread', threadId, { ...options, beforeMs: undefined });
  }

  /**
   * GET /im/v1/messages/:message_id
   * 合并转发会一次返回 parent + descendants，统一按时间排序。
   */
  async getMessage(messageId: string): Promise<LarkMessage[]> {
    const payload = await this.client.request<RawListResponse>({
      method: 'GET',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}`,
      query: { card_msg_content_type: 'user_card_content' },
    });
    const data = payload.data as (RawListResponse['data'] & { message?: RawMessageItem }) | undefined;
    const items = data?.items ?? (data?.message ? [data.message] : []);
    const fallbackChatId = items
      .map((item) => item.chat_id)
      .find((value): value is string => typeof value === 'string');
    const messages = items
      .map((item) => normalizeMessage(item, { fallbackChatId }))
      .filter((m): m is LarkMessage => Boolean(m));
    messages.sort((a, b) => a.createTime - b.createTime);
    return messages;
  }

  async uploadImage(buffer: Buffer, mimeType: string, fileName = 'image'): Promise<string> {
    const form = new FormData();
    form.append('image_type', 'message');
    form.append(
      'image',
      new Blob([buffer], { type: mimeType || 'application/octet-stream' }),
      fileName,
    );
    const payload = await this.client.request<{
      code: number;
      msg?: string;
      data?: { image_key?: string };
    }>({ method: 'POST', path: '/im/v1/images', form, timeoutMs: 120_000 });
    const key = payload.data?.image_key;
    if (!key) throw new LarkApiError('上传图片成功但响应里没有 image_key');
    return key;
  }

  async uploadFile(
    buffer: Buffer,
    fileName: string,
    options: { fileType?: FileUploadType; durationMs?: number; mimeType?: string } = {},
  ): Promise<string> {
    const form = new FormData();
    form.append('file_type', options.fileType ?? inferFileType(fileName));
    form.append('file_name', fileName);
    form.append(
      'file',
      new Blob([buffer], { type: options.mimeType ?? 'application/octet-stream' }),
      fileName,
    );
    if (options.durationMs) form.append('duration', String(Math.round(options.durationMs)));
    const payload = await this.client.request<{
      code: number;
      msg?: string;
      data?: { file_key?: string };
    }>({ method: 'POST', path: '/im/v1/files', form, timeoutMs: 120_000 });
    const key = payload.data?.file_key;
    if (!key) throw new LarkApiError('上传文件成功但响应里没有 file_key');
    return key;
  }

  async downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    options: { maxBytes?: number } = {},
  ): Promise<DownloadResourceResult> {
    const response = await this.client.request({
      method: 'GET',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`,
      query: { type },
      raw: true,
      timeoutMs: 120_000,
    });
    return readResourceResponse(
      response,
      options.maxBytes ?? 30 * 1024 * 1024,
      '/im/v1/messages/resources',
    );
  }

  /** 用 user_access_token 下载消息资源（合并转发回源时使用）。 */
  async downloadResourceAsUser(
    accessToken: string,
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    options: { maxBytes?: number } = {},
  ): Promise<DownloadResourceResult> {
    const response = await this.client.request({
      method: 'GET',
      path: `/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`,
      query: { type },
      raw: true,
      timeoutMs: 120_000,
      token: accessToken,
    });
    return readResourceResponse(
      response,
      options.maxBytes ?? 30 * 1024 * 1024,
      '/im/v1/messages/resources',
    );
  }

  /**
   * GET /im/v1/images/:image_key
   * 只需要 image_key，不需要 message_id；用于「给一个 image key 就下载图片」的场景。
   */
  async downloadImageByKey(
    imageKey: string,
    options: { maxBytes?: number } = {},
  ): Promise<DownloadResourceResult> {
    const response = await this.client.request({
      method: 'GET',
      path: `/im/v1/images/${encodeURIComponent(imageKey)}`,
      raw: true,
      timeoutMs: 120_000,
    });
    return readResourceResponse(
      response,
      options.maxBytes ?? 30 * 1024 * 1024,
      '/im/v1/images',
    );
  }

  private async listMessages(
    containerType: 'chat' | 'thread',
    containerId: string,
    options: LarkMessageListOptions,
    accessToken?: string,
  ): Promise<LarkMessageListResult> {
    const limit = clamp(options.limit ?? 20, 1, 200);
    const collected: LarkMessage[] = [];
    const seen = new Set<string>();
    let pageToken = options.pageToken;
    let hasMore = false;
    let pages = 0;

    while (collected.length < limit && pages < MAX_PAGES) {
      pages += 1;
      const pageSize = Math.min(50, limit - collected.length);
      const payload = await this.client.request<RawListResponse>({
        method: 'GET',
        path: '/im/v1/messages',
        query: {
          container_id_type: containerType,
          container_id: containerId,
          sort_type: 'ByCreateTimeDesc',
          page_size: pageSize,
          ...(containerType === 'chat' ? { card_msg_content_type: 'user_card_content' } : {}),
          ...(containerType === 'chat' && options.beforeMs
            ? { end_time: Math.floor(options.beforeMs / 1000) }
            : {}),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
        ...(accessToken ? { token: accessToken } : {}),
      });
      const items = payload.data?.items ?? [];
      for (const item of items) {
        const message = normalizeMessage(item, {
          fallbackChatId: containerType === 'chat' ? containerId : undefined,
        });
        if (!message || message.deleted || seen.has(message.messageId)) continue;
        seen.add(message.messageId);
        collected.push(message);
      }
      hasMore = Boolean(payload.data?.has_more && payload.data?.page_token);
      const nextToken = payload.data?.page_token;
      // page_token 原样重复说明服务端分页卡死，继续翻只会重复请求同一页。
      if (hasMore && nextToken && nextToken === pageToken) {
        this.logger.warn('message pagination stuck, stopping', { containerId });
        hasMore = false;
        pageToken = undefined;
        break;
      }
      pageToken = nextToken;
      if (!items.length || !hasMore) break;
    }

    collected.sort((a, b) => a.createTime - b.createTime);
    return {
      messages: collected.slice(-limit),
      hasMore,
      ...(pageToken ? { pageToken } : {}),
    };
  }

  private isOwnReaction(item: RawReactionItem): boolean {
    const operatorType = item.operator?.operator_type;
    const operatorId = item.operator?.operator_id;
    if (operatorType && operatorType !== 'app') return false;
    if (operatorId && operatorId !== this.client.appId) return false;
    return true;
  }

  private sentFrom(payload: RawSentResponse, fallbackChatId: string): LarkSentMessage {
    const data = payload.data;
    if (!data?.message_id) throw new LarkApiError('发送消息成功但响应里没有 message_id');
    return {
      messageId: data.message_id,
      chatId: data.chat_id ?? fallbackChatId,
      ...(data.thread_id ? { threadId: data.thread_id } : {}),
      ...(toNumber(data.create_time) ? { createTime: toNumber(data.create_time) } : {}),
      raw: data as Record<string, unknown>,
    };
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function assertEmojiType(emojiType: string): void {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(emojiType)) {
    throw new LarkApiError(`非法 emoji_type: ${emojiType}`);
  }
}

function inferFileType(fileName: string): FileUploadType {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'opus') return 'opus';
  if (ext === 'mp4' || ext === 'mov' || ext === 'webm') return 'mp4';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'doc' || ext === 'docx') return 'doc';
  if (ext === 'xls' || ext === 'xlsx') return 'xls';
  if (ext === 'ppt' || ext === 'pptx') return 'ppt';
  return 'stream';
}

async function readResourceResponse(
  response: Response,
  maxBytes: number,
  path: string,
): Promise<DownloadResourceResult> {
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  if (contentType.includes('application/json')) {
    const text = await response.text();
    throw new LarkApiError(`下载资源失败: ${text.slice(0, 200)}`, { path });
  }
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) {
    throw new LarkApiError(`资源过大（${length} bytes > ${maxBytes}）`);
  }
  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new LarkApiError(`资源过大（${arrayBuffer.byteLength} bytes > ${maxBytes}）`);
  }
  const fileName = parseFileName(response.headers.get('content-disposition'));
  return { buffer: Buffer.from(arrayBuffer), contentType, ...(fileName ? { fileName } : {}) };
}

function parseFileName(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (utf8) {
    try {
      return decodeURIComponent(utf8);
    } catch {
      // fall through
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
  return plain;
}
