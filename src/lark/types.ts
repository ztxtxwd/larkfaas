/** 飞书 IM 消息在事件 / 历史接口里的两种字段名。 */
export type LarkRawMessageType = string;

export interface LarkSender {
  /** user open_id / app_id */
  id: string;
  idType: string;
  senderType: 'user' | 'app' | 'bot' | string;
  tenantKey?: string;
}

export interface LarkMention {
  key: string;
  name?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
}

/** 统一后的消息结构；事件与 im/v1/messages 列表接口都归一到它。 */
export interface LarkMessage {
  messageId: string;
  chatId: string;
  chatType?: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  msgType: LarkRawMessageType;
  /** 飞书返回的 content 是 JSON 字符串，这里保持原样。 */
  content: string;
  createTime: number;
  updateTime?: number;
  deleted?: boolean;
  sender: LarkSender;
  mentions: LarkMention[];
}

export interface LarkEventHeader {
  event_id?: string;
  event_type?: string;
  create_time?: string;
  token?: string;
  app_id?: string;
  tenant_key?: string;
}

/** v2 事件信封。 */
export interface LarkEventEnvelope {
  schema?: string;
  header?: LarkEventHeader;
  event?: Record<string, unknown>;
  /** 加密事件 */
  encrypt?: string;
  /** URL 校验 */
  challenge?: string;
  type?: string;
  token?: string;
  [key: string]: unknown;
}

export interface LarkApiResponse<T = unknown> {
  code: number;
  msg: string;
  data?: T;
  [key: string]: unknown;
}

export interface LarkSentMessage {
  messageId: string;
  chatId?: string;
  threadId?: string;
  createTime?: number;
  raw?: Record<string, unknown>;
}

export interface LarkReaction {
  reactionId: string;
  emojiType: string;
  operatorType?: string;
  operatorId?: string;
  actionTime?: number;
}

export interface LarkBotInfo {
  openId?: string;
  appName?: string;
  avatarUrl?: string;
}

export interface LarkChatInfo {
  chatId: string;
  name?: string;
  description?: string;
  chatMode?: string;
  chatType?: string;
}

export interface LarkUserInfo {
  openId: string;
  name?: string;
  enName?: string;
  avatarUrl?: string;
}

export interface LarkMessageListOptions {
  /** 返回条数上限，1..200，默认 20。 */
  limit?: number;
  /** 只取该毫秒时间之前的消息（仅 chat 容器支持）。 */
  beforeMs?: number;
  /** 起始页码；不传则从头开始。 */
  pageToken?: string;
}

export interface LarkMessageListResult {
  /** 按时间升序。 */
  messages: LarkMessage[];
  hasMore: boolean;
  pageToken?: string;
}

export interface DownloadResourceResult {
  buffer: Buffer;
  contentType: string;
  fileName?: string;
}
