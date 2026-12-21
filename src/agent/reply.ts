import type { LarkConfig } from '../config.js';
import type { Lark } from '../lark/index.js';
import {
  LarkMessages,
  splitMarkdownForCards,
  type OutboundMessage,
} from '../lark/format.js';
import type { LarkSentMessage } from '../lark/types.js';
import { looksLikeMarkdown, splitText, truncate } from '../utils/text.js';
import { errorMessage } from '../utils/async.js';
import { Logger } from '../utils/log.js';

export interface ReplyTarget {
  chatId: string;
  chatType?: string;
  threadId?: string;
  /** 触发本轮的用户消息。 */
  messageId: string;
  /** 是否以话题形式回复（主群聊里新建话题，或消息本身已在话题里）。 */
  replyInThread: boolean;
}

export interface FinalizeOptions {
  finalText: string;
  error?: unknown;
  aborted?: boolean;
}

/** 发送前改写消息（加水印/游标/程序卡封印）；返回 undefined 表示保持原样。 */
export type BeforeSendHook = (
  message: OutboundMessage,
  context: { target: ReplyTarget; sender: ReplySenderLike; kind: ReplySendKind },
) => OutboundMessage | undefined | void | Promise<OutboundMessage | undefined | void>;

export type ReplySendKind = 'auto' | 'preview' | 'tool';

/** 发送成功后的回调；可用于记录已发送消息 id、绑定卡片程序快照等。 */
export type AfterSendHook = (
  sent: LarkSentMessage,
  message: OutboundMessage,
  context: { target: ReplyTarget; sender: ReplySenderLike; kind: ReplySendKind },
) => void | Promise<void>;

export interface ReplySenderHooks {
  beforeSend?: BeforeSendHook;
  onSent?: AfterSendHook;
}

export interface ReplySenderOptions extends ReplySenderHooks {
  /** false 时成为「工具是唯一出口」模式：忽略流式文本与最终自动回复，sendNow 仍可用。 */
  autoReply?: boolean;
}

/**
 * 会话输出通道的最小接口。飞书默认用 ReplySender，自定义 channel 可以注入实现。
 */
export interface ReplySenderLike {
  onTextDelta(delta: string): void;
  onToolStart(): void;
  noteToolSent(): void;
  onStatus?(message: string, data?: Record<string, unknown>): void;
  finalize(options: FinalizeOptions): Promise<void>;
  readonly hasSentAnything?: boolean;
  readonly sentMessages?: LarkSentMessage[];
}

export interface LarkReplySenderLike extends ReplySenderLike {
  sendNow(message: OutboundMessage): Promise<LarkSentMessage>;
}

/**
 * 负责把 agent 的输出送回飞书：
 * - 非流式：本轮结束一次性发送（自动选纯文本 / Markdown 卡片）；
 * - 流式：先发一条文本占位，再按节流编辑（飞书单条最多编辑 20 次，预留余量）；
 * - 工具已经发过消息时，不再自动重复发送最终文字。
 */
export class ReplySender implements LarkReplySenderLike {
  private buffer = '';
  private previewMessageId?: string;
  private previewText = '';
  private editCount = 0;
  private sentByTool = false;
  private closed = false;
  private timer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();
  private previewInFlight = false;
  private readonly sent: LarkSentMessage[] = [];
  private readonly target: ReplyTarget;
  private aliasedThreadId?: string;
  private readonly hooks: ReplySenderHooks;
  private readonly autoReply: boolean;

  constructor(
    private readonly lark: Lark,
    private readonly config: LarkConfig,
    target: ReplyTarget,
    private readonly logger: Logger,
    private readonly onThreadCreated?: (threadId: string, sent: LarkSentMessage) => void,
    options: ReplySenderOptions = {},
  ) {
    this.target = target;
    this.hooks = options;
    this.autoReply = options.autoReply !== false;
  }

  get sentMessages(): LarkSentMessage[] {
    return this.sent;
  }

  get hasSentAnything(): boolean {
    return this.sent.length > 0;
  }

  noteToolSent(): void {
    this.sentByTool = true;
  }

  /** 工具消息与自动回复共用同一套目标选择逻辑。 */
  async sendNow(message: OutboundMessage): Promise<LarkSentMessage> {
    const sent = await this.deliver(message, 'tool');
    if (!sent) throw new Error('beforeSend 取消了这条消息的发送');
    return sent;
  }

  onStatus(_message: string, _data?: Record<string, unknown>): void {
    // 默认飞书通道不展示中间状态；需要时通过会话事件/自定义 responder 处理。
  }

  onTextDelta(delta: string): void {
    if (!this.autoReply) return;
    if (this.closed || !delta) return;
    this.buffer += delta;
    if (!this.config.streaming) return;
    if (!this.previewMessageId && this.buffer.trim().length < this.config.streamMinChars) return;
    this.scheduleFlush();
  }

  /**
   * 模型开始调用工具。此前的文字多半是「我先查一下」式旁白，
   * 还没发出去就丢掉；已经发出去的占位消息无法删除，最终会被收尾更新覆盖。
   */
  onToolStart(): void {
    if (!this.previewMessageId) this.buffer = '';
  }

  async finalize(options: FinalizeOptions): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.chain.catch(() => undefined);
    if (!this.autoReply) return;

    const { error, aborted } = options;
    let finalText = options.finalText.trim();

    if (error) {
      const message = truncate(errorMessage(error), 600);
      this.logger.warn('turn failed', { error: message });
      if (!this.sentByTool) {
        await this.sendChunked(aborted ? '已停止。' : `处理失败：${message}`).catch((e) => {
          this.logger.error('send error message failed', { error: errorMessage(e) });
        });
      }
      return;
    }

    if (!finalText && this.buffer.trim()) finalText = this.buffer.trim();

    if (this.sentByTool) {
      // 工具已经发过内容；若流式占位还停留在半句话，更新成最终文本，
      // 但不额外再发一遍。
      if (this.previewMessageId && finalText && finalText !== this.previewText) {
        await this.updatePreview(finalText).catch(() => undefined);
      }
      return;
    }

    if (this.previewMessageId) {
      await this.finishPreview(finalText);
      return;
    }

    if (finalText) {
      await this.sendChunked(finalText);
    } else if (aborted) {
      await this.sendChunked('已停止。').catch(() => undefined);
    }
  }

  private scheduleFlush(): void {
    if (this.timer || this.previewInFlight || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flushPreview();
    }, this.config.streamIntervalMs);
    this.timer.unref?.();
  }

  private flushPreview(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.previewInFlight) return Promise.resolve();
    const snapshot = this.buffer;
    if (!snapshot.trim()) return Promise.resolve();
    const display = this.previewTextFor(snapshot);
    if (this.previewMessageId && display === this.previewText) return Promise.resolve();
    // 预留最后一次编辑给最终文本。
    if (
      this.previewMessageId &&
      this.editCount >= Math.max(0, this.config.maxStreamEdits - 1)
    ) {
      return Promise.resolve();
    }

    this.previewInFlight = true;
    const task = this.chain
      .then(async () => {
        if (this.closed && !this.previewMessageId) return;
        if (!this.previewMessageId) {
          const sent = await this.deliver(LarkMessages.text(display), 'preview');
          if (!sent) return;
          this.previewMessageId = sent.messageId;
          this.previewText = display;
          return;
        }
        await this.lark.im.updateText(this.previewMessageId, display);
        this.editCount += 1;
        this.previewText = display;
      })
      .catch((error) => {
        this.logger.debug('stream preview failed', { error: errorMessage(error) });
      })
      .finally(() => {
        this.previewInFlight = false;
        if (!this.closed && this.buffer !== snapshot) this.scheduleFlush();
      });
    this.chain = task;
    return task;
  }

  private previewTextFor(text: string): string {
    // 占位消息只承担「正在输出」的观感，避免把超长内容整段发两次。
    return truncate(text, this.config.maxMessageChars);
  }

  /**
   * 尝试把占位消息更新为 text；返回是否已生效（已相同也算生效）。
   * 编辑额度耗尽（maxStreamEdits=0 等）时返回 false，调用方必须改走补发，
   * 不能假定更新成功——此前会在这里静默丢掉最终文本。
   */
  private async updatePreview(text: string): Promise<boolean> {
    if (!this.previewMessageId) return false;
    const display = this.previewTextFor(text);
    if (display === this.previewText) return true;
    if (this.editCount >= this.config.maxStreamEdits) return false;
    await this.lark.im.updateText(this.previewMessageId, display);
    this.editCount += 1;
    this.previewText = display;
    return true;
  }

  private async finishPreview(finalText: string): Promise<void> {
    const targetText = finalText || this.previewText;
    if (!targetText) return;

    if (targetText !== this.previewText) {
      const previewIsPrefix = targetText.startsWith(this.previewText);
      // 与 updatePreview 共用同一额度判断（不再用 Math.max(1, …) 制造幻影额度）；
      // 更新未生效时继续走下面的补发逻辑，确保最终文本不丢失。
      const canEdit = this.editCount < this.config.maxStreamEdits;
      if (canEdit) {
        const display = this.previewTextFor(targetText);
        try {
          if (await this.updatePreview(display)) {
            if (targetText.length > display.length) {
              await this.sendChunked(targetText.slice(display.length));
            }
            return;
          }
        } catch (error) {
          this.logger.debug('final preview update failed', { error: errorMessage(error) });
        }
      }
      if (previewIsPrefix) {
        const suffix = targetText.slice(this.previewText.length).trim();
        if (suffix) await this.sendChunked(suffix);
        return;
      }
      // 最终文本和占位完全不同（例如中途被 steer），补发一次最终版。
      await this.sendChunked(targetText);
    }
  }

  private async sendChunked(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    const format =
      this.config.replyFormat === 'auto'
        ? looksLikeMarkdown(trimmed)
          ? 'card'
          : 'text'
        : this.config.replyFormat;

    if (format === 'card') {
      const cards = splitMarkdownForCards(trimmed);
      const limited = cards.slice(0, 8);
      for (let i = 0; i < limited.length; i++) {
        let content = limited[i]!;
        if (i === limited.length - 1 && cards.length > limited.length) {
          // 截断标记不得把内容推出拆分上限（8000），先给标记留位。
          const marker = '\n\n…（内容过长，已截断）';
          content = content.slice(0, Math.max(0, 8000 - marker.length)) + marker;
        }
        await this.deliver(LarkMessages.markdown(content));
      }
      return;
    }

    const allChunks = splitText(trimmed, this.config.maxMessageChars);
    const chunks = allChunks.slice(0, 12);
    for (let i = 0; i < chunks.length; i++) {
      let chunk = chunks[i]!;
      if (i === chunks.length - 1 && allChunks.length > chunks.length) {
        const marker = '\n…（内容过长，已截断）';
        chunk = chunk.slice(0, Math.max(0, this.config.maxMessageChars - marker.length)) + marker;
      }
      await this.deliver(LarkMessages.text(chunk));
    }
  }

  private async deliver(
    message: OutboundMessage,
    kind: ReplySendKind = 'auto',
  ): Promise<LarkSentMessage | undefined> {
    const target = this.target;
    const isP2p = target.chatType === 'p2p';
    let outgoing = message;
    if (this.hooks.beforeSend) {
      const transformed = await this.hooks.beforeSend(message, {
        target,
        sender: this,
        kind,
      });
      if (transformed) outgoing = transformed;
    }
    let sent: LarkSentMessage;

    if (isP2p && !target.threadId) {
      sent = await this.lark.im.sendToChat(target.chatId, outgoing);
    } else if (this.sent.length > 0) {
      // 后续分片：话题内继续回复第一条；普通群聊直接发到群里，避免刷屏式引用。
      if (target.threadId || target.replyInThread) {
        sent = await this.lark.im.replyMessage(this.sent[0]!.messageId, {
          message: outgoing,
          replyInThread: true,
        });
      } else {
        sent = await this.lark.im.sendToChat(target.chatId, outgoing);
      }
    } else {
      sent = await this.lark.im.replyMessage(target.messageId, {
        message: outgoing,
        replyInThread: target.replyInThread,
      });
    }

    // 某些租户/接口版本的 reply 响应不带 thread_id；新开话题时补查一次，
    // 否则用户接着在话题里说话会被当成新会话。
    if (!sent.threadId && !target.threadId && target.replyInThread) {
      try {
        const messages = await this.lark.im.getMessage(sent.messageId);
        const created = messages.find((m) => m.messageId === sent.messageId) ?? messages.at(-1);
        if (created?.threadId) sent = { ...sent, threadId: created.threadId };
      } catch (error) {
        this.logger.debug('resolve sent thread_id failed', { error: errorMessage(error) });
      }
    }

    this.sent.push(sent);
    // 主群聊里以话题形式回复时，飞书会新建 thread；把它映射回当前会话，
    // 否则用户接着在话题里说话会被当成一个新会话。
    if (sent.threadId && !target.threadId && sent.threadId !== this.aliasedThreadId) {
      this.aliasedThreadId = sent.threadId;
      this.logger.debug('reply created thread', {
        threadId: sent.threadId,
        messageId: sent.messageId,
      });
      this.onThreadCreated?.(sent.threadId, sent);
    }
    if (this.hooks.onSent) {
      try {
        await this.hooks.onSent(sent, outgoing, { target, sender: this, kind });
      } catch (error) {
        this.logger.warn('onSent hook failed', { error: errorMessage(error) });
      }
    }
    return sent;
  }
}
