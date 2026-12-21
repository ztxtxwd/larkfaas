import { LarkHttpClient, type LarkClientOptions } from './client.js';
import { LarkIm } from './im.js';
import { LarkBotApi } from './bot.js';
import { LarkChatApi } from './chat.js';
import { LarkContactApi } from './contact.js';
import { Logger } from '../utils/log.js';

export interface LarkOptions extends Omit<LarkClientOptions, 'logger'> {
  logger: Logger;
}

/**
 * 飞书能力的统一入口。agent 工具和硬编码 handler 都从这里取用，
 * 这样以后替换底层 HTTP 客户端或加缓存只需要改一处。
 */
export class Lark {
  readonly http: LarkHttpClient;
  readonly im: LarkIm;
  readonly bot: LarkBotApi;
  readonly chat: LarkChatApi;
  readonly contact: LarkContactApi;

  constructor(options: LarkOptions) {
    this.http = new LarkHttpClient(options);
    this.im = new LarkIm(this.http, options.logger);
    this.bot = new LarkBotApi(this.http, options.logger);
    this.chat = new LarkChatApi(this.http);
    this.contact = new LarkContactApi(this.http, options.logger);
  }

  get appId(): string {
    return this.http.appId;
  }
}

export { LarkApiError } from './client.js';
export {
  LarkMessages,
  atAll,
  atUser,
  autoMessage,
  buildMarkdownCard,
  toContentString,
  applyTextMentions,
  applyCardMentions,
  applyPostMentions,
  applyPostContentMentions,
  textMentionsToCardMarkdown,
  postMentionNode,
  findUnplacedMentions,
  textToPostParagraphs,
} from './format.js';
export type {
  MentionTarget,
  OutboundMessage,
  OutboundMsgType,
  PostContent,
  PostInput,
  PostNode,
} from './format.js';
export { parseMessageContent, normalizeMessage, formatHistory, formatMessageLine, hydrateMentions, resolveMentions, summarizeCard, applyImagePaths, applyFilePreviews, collectFileRefs, filePlaceholder } from './message.js';
export {
  buildMediaMessage,
  mediaOptionsFromConfig,
  uploadImageSource,
  uploadFileSource,
} from './media.js';
export type {
  MediaInput,
  MediaKind,
  MediaUploadOptions,
  UploadedFile,
  UploadedImage,
} from './media.js';
export type { ParsedContent, ParsedMention, ParsedImageRef, ParsedFileRef, ParsedAttachment, ResolvedMentions } from './message.js';
export { LarkEventVerifier, LarkSignatureError, isCardActionPayload } from './events.js';
export type { VerifiedLarkRequest, IncomingHeaders } from './events.js';
export type * from './types.js';
