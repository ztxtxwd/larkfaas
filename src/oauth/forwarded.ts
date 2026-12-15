import type { Lark, LarkMessage } from '../lark/index.js';
import { parseMessageContent } from '../lark/index.js';
import { errorMessage } from '../utils/async.js';
import type { ImageFile, ImageFileStore } from '../utils/image-store.js';
import type { Logger } from '../utils/log.js';

export interface ForwardedImageOptions {
  lark: Lark;
  images: ImageFileStore;
  logger: Logger;
  /** 回源历史窗口；默认 10 分钟。 */
  windowMs?: number;
}

/**
 * 合并转发里的图片下载不到时，用发送者的 user_access_token 回来源群找原消息：
 *
 * 1. 合并转发子消息带有来源 chat_id 和原消息 message_id；
 * 2. 但子消息里的 image_key 是转发时重新生成的副本 key，资源接口会报 234003；
 * 3. 用用户身份读来源群历史，按 message_id / create_time 找到原消息；
 * 4. 用原消息里的 image_key 重新下载。
 *
 * 这是官方接口限制（合并转发子消息资源不可下载）下的唯一可行绕路。
 */
export async function loadForwardedImage(
  options: ForwardedImageOptions,
  accessToken: string,
  child: LarkMessage,
  mergedImageKey?: string,
): Promise<ImageFile> {
  if (!child.chatId) {
    throw new Error('合并转发子消息没有来源 chat_id');
  }
  const windowMs = options.windowMs ?? 10 * 60 * 1000;
  const history = await options.lark.im.getChatHistoryAsUser(
    accessToken,
    child.chatId,
    {
      limit: 100,
      beforeMs: child.createTime + Math.floor(windowMs / 2),
    },
  );
  const original =
    history.messages.find((message) => message.messageId === child.messageId) ??
    history.messages.find((message) => message.createTime === child.createTime) ??
    findImageCandidate(history.messages, child);
  if (!original) {
    throw new Error('来源群历史里没有找到对应的原消息');
  }

  const mergedImages = parseMessageContent(child).images;
  const originalImages = parseMessageContent(original).images;
  if (originalImages.length === 0) {
    throw new Error('原消息里没有图片');
  }
  let index = 0;
  if (mergedImageKey) {
    const found = mergedImages.findIndex((image) => image.imageKey === mergedImageKey);
    if (found >= 0) index = found;
  }
  const target = originalImages[index] ?? originalImages[0]!;
  const resource = await options.lark.im.downloadResourceAsUser(
    accessToken,
    original.messageId,
    target.imageKey,
    'image',
    { maxBytes: options.images.maxDownloadBytes },
  );
  const file = await options.images.fromBuffer(
    target.imageKey,
    resource.buffer,
    resource.contentType,
  );
  options.logger.debug('forwarded image resolved through source chat', {
    childMessageId: child.messageId,
    sourceChatId: child.chatId,
    originalMessageId: original.messageId,
    originalImageKey: target.imageKey,
    bytes: resource.buffer.length,
  });
  return file;
}

/**
 * message_id / create_time 都匹配不到时的兜底：找同一发送者、
 * 图片数量一致、时间最接近的消息。失败时返回 undefined。
 */
function findImageCandidate(
  messages: LarkMessage[],
  child: LarkMessage,
): LarkMessage | undefined {
  const mergedCount = parseMessageContent(child).images.length;
  if (mergedCount === 0) return undefined;
  let best: { message: LarkMessage; distance: number } | undefined;
  for (const message of messages) {
    if (message.sender.id !== child.sender.id) continue;
    if (message.msgType !== child.msgType) continue;
    const images = parseMessageContent(message).images;
    if (images.length !== mergedCount) continue;
    const distance = Math.abs(message.createTime - child.createTime);
    if (!best || distance < best.distance) best = { message, distance };
  }
  return best?.message;
}

export function forwardedImageError(error: unknown): string {
  return errorMessage(error);
}
