import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import path from 'node:path';
import type { ImageContent, Models, Model, Api, TextContent } from '@earendil-works/pi-ai';
import type { Config } from '../config.js';
import type { Lark } from '../lark/index.js';
import type { UserOAuthService } from '../oauth/index.js';
import type { LarkMessage } from '../lark/types.js';
import type { ParsedContent } from '../lark/message.js';
import type { LinkService } from '../links/index.js';
import { collectFileRefs, formatHistory, parseMessageContent } from '../lark/message.js';
import { errorMessage } from '../utils/async.js';
import type { FileContentPreview } from '../utils/file.js';
import { filePreviewInfo, type FileFileStore } from '../utils/file-store.js';
import type { ImageFileStore } from '../utils/image-store.js';
import { Logger } from '../utils/log.js';
import {
  serializeAssistantMessage,
  serializeLlmMessages,
  serializeToolResult,
  toLangfuseUsage,
  type LangfuseGeneration,
  type LangfuseSpan,
  type LangfuseTrace,
  type LangfuseTracer,
} from '../tracing/langfuse.js';
import { pruneMessages } from './context.js';
import { buildSystemPrompt, buildUserEnvelope } from './prompt.js';
import { ReplySender, type ReplyTarget } from './reply.js';
import { createLarkTools, type RunContext } from './tools.js';

/**
 * 入站消息的「思考中」表情句柄。
 * handler 收到消息后立刻添加（不经过模型），run 结束时由会话按消息统一清理。
 */
export interface AckReactionHandle {
  messageId: string;
  /** 添加表情的结果（reaction_id）；失败时为 undefined，不抛出。 */
  reaction: Promise<string | undefined>;
}

export interface InboundTurn {
  message: LarkMessage;
  parsed: ParsedContent;
  /** 已展开合并转发等补充信息后的正文。 */
  text: string;
  images: ImageContent[];
  chatName?: string;
  senderName?: string;
  /** 收到消息时已添加的「思考中」表情；由本会话在 run 收尾时移除。 */
  ack?: AckReactionHandle;
}

export interface SessionToolsContext {
  /** 当前会话 key（chat_id 或 thread_id）。 */
  key: string;
  /** 当前会话的 transcript 快照；工具可据此做会话级判断。 */
  getMessages: () => AgentMessage[];
}

/** 按会话创建自定义工具（每个 chat/thread 一套，可持有自己的状态）。 */
export type SessionToolsFactory = (context: SessionToolsContext) => AgentTool<any>[];

export interface ConversationSessionOptions {
  key: string;
  lark: Lark;
  config: Config;
  models: Models;
  model: Model<Api>;
  botName: string;
  botOpenId?: string;
  images: ImageFileStore;
  files: FileFileStore;
  oauth?: UserOAuthService;
  links?: LinkService;
  /** 可选 Langfuse 追踪；未配置时为 undefined，所有埋点自动跳过。 */
  tracer?: LangfuseTracer;
  /** 示例或业务侧追加的自定义 agent 工具。 */
  extraTools?: AgentTool<any>[];
  /** 按会话创建的自定义工具；与 extraTools 二选一或叠加使用。 */
  sessionTools?: SessionToolsFactory;
  logger: Logger;
  resolveNames: (openIds: string[]) => Promise<Map<string, string>>;
  /** 群里以话题形式回复新建了 thread 时，把 thread 映射回当前会话。 */
  onThreadAlias?: (threadId: string, sessionKey: string) => void;
}

type RunMode = 'prompt' | 'continue';

/**
 * 一个 chat/thread 对应一个 ConversationSession。
 *
 * 单实例部署，所以 agent 状态、steering 队列都可以放内存。
 * 同一会话内的并发消息不会各起一个 run：
 * - 正在运行时 → agent.steer()（下一轮注入，实现「插话纠正」）；
 * - 空闲时 → agent.prompt()；
 * - run 收尾时如果还有排队的 steer，会自动继续消费。
 */
export class ConversationSession {
  readonly key: string;
  readonly agent: Agent;
  /** 供 sessionTools 延迟读取 transcript（工具创建时 agent 还没构造完）。 */
  private agentRef?: Agent;
  readonly systemPrompt: string;
  lastActiveAt = Date.now();
  private readonly options: ConversationSessionOptions;
  private readonly logger: Logger;
  private running = false;
  private disposed = false;
  private firstRun = true;
  private stopRequested = false;
  private latestTurn?: InboundTurn;
  private current?: RunContext;
  private responder?: ReplySender;
  private runPromise?: Promise<void>;
  /** 当前这一轮飞书消息对应的 Langfuse trace；steering 的后续段仍属于同一个 trace。 */
  private trace?: LangfuseTrace;
  /** 正在进行的模型调用；pi-agent 的模型调用是串行的，单槽即可。 */
  private activeGeneration?: LangfuseGeneration;
  private readonly toolSpans = new Map<string, LangfuseSpan>();
  private readonly traceMaxChars: number;
  /** 本轮处理过的消息上待清理的「思考中」表情。 */
  private readonly pendingAcks: AckReactionHandle[] = [];
  /**
   * /stop（或 reset 中止）之后、旧 run 收尾期间到达的消息。
   * 此时不能 steer 进正在被 abort 的 run（队列会被随后消费的 continue 漏掉，
   * 甚至在从未 prompt 过的会话里让 continue 因「只有 system 消息」抛错）；
   * 先在会话层排队，收尾结束后再以 prompt 起新段消费。
   */
  private readonly deferredTurns: InboundTurn[] = [];
  /** 本会话已出现过的媒体 key 与已签发临时路径（严格跨会话模式下发送媒体的依据）。 */
  private readonly knownMediaKeys = new Set<string>();
  private readonly issuedMediaPaths = new Set<string>();
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

  constructor(options: ConversationSessionOptions) {
    this.options = options;
    this.key = options.key;
    this.logger = options.logger.child({ session: options.key });
    this.traceMaxChars = options.tracer?.maxChars ?? 12_000;
    this.systemPrompt = buildSystemPrompt({
      lark: options.config.lark,
      model: options.config.model,
      botName: options.botName,
      botOpenId: options.botOpenId,
    });

    const sessionTools = options.sessionTools
      ? options.sessionTools({
          key: options.key,
          getMessages: () => this.agentRef?.state.messages ?? [],
        })
      : [];
    const tools = [
      ...createLarkTools({
        lark: options.lark,
        config: options.config,
        images: options.images,
        files: options.files,
        ...(options.oauth ? { oauth: options.oauth } : {}),
        ...(options.links ? { links: options.links } : {}),
        logger: this.logger,
        botName: options.botName,
        botOpenId: options.botOpenId,
        getContext: () => this.current,
        resolveNames: options.resolveNames,
        knownMediaKeys: this.knownMediaKeys,
        issuedMediaPaths: this.issuedMediaPaths,
      }),
      ...(options.extraTools ?? []),
      ...sessionTools,
    ];

    this.agent = new Agent({
      initialState: {
        systemPrompt: this.systemPrompt,
        model: options.model,
        tools,
        thinkingLevel: options.config.model.thinkingLevel,
      },
      streamFn: (model, context, streamOptions) => {
        const generation = this.trace?.startGeneration({
          name: 'llm.chat',
          model: model.id,
          input: serializeLlmMessages(context.messages, this.traceMaxChars),
          modelParameters: {
            ...(options.config.model.temperature !== undefined
              ? { temperature: options.config.model.temperature }
              : {}),
            maxTokens: model.maxTokens,
            thinkingLevel: options.config.model.thinkingLevel,
          },
          metadata: { provider: model.provider, api: model.api },
        });
        this.activeGeneration = generation;
        try {
          const stream = options.models.streamSimple(model, context, {
            ...streamOptions,
            ...(options.config.model.temperature !== undefined
              ? { temperature: options.config.model.temperature }
              : {}),
          });
          if (stream instanceof Promise) {
            return stream.catch((error) => {
              generation?.end({ level: 'ERROR', statusMessage: errorMessage(error) });
              if (this.activeGeneration === generation) this.activeGeneration = undefined;
              throw error;
            });
          }
          return stream;
        } catch (error) {
          generation?.end({ level: 'ERROR', statusMessage: errorMessage(error) });
          this.activeGeneration = undefined;
          throw error;
        }
      },
      transformContext: async (messages) =>
        pruneMessages(messages, {
          maxChars: options.config.lark.maxContextChars,
          maxMessages: options.config.lark.maxContextMessages,
          logger: this.logger,
        }),
      sessionId: `lark:${options.key}`,
      maxRetryDelayMs: 30_000,
    });

    this.agentRef = this.agent;
    this.agent.subscribe((event) => this.onAgentEvent(event));
  }

  get isRunning(): boolean {
    return this.running;
  }

  get messageCount(): number {
    return this.agent.state.messages.length;
  }

  get usageTotals(): Readonly<typeof this.usage> {
    return this.usage;
  }

  /**
   * 非阻塞提交；同一会话的消息由 session 自己串行/steer。
   * 返回 false 表示会话已释放、消息未被接管（含 ack 清理责任归还给调用方）。
   */
  submit(turn: InboundTurn): boolean {
    if (this.disposed) return false;
    this.lastActiveAt = Date.now();
    this.latestTurn = turn;
    if (turn.ack) this.pendingAcks.push(turn.ack);
    // 登记本会话出现过的媒体 key 与正文中签发过的临时路径（handler 已把
    // 图片/文件路径拼进 turn.text），供严格模式下发送媒体时做归属校验。
    for (const image of turn.parsed.images) this.knownMediaKeys.add(image.imageKey);
    for (const file of turn.parsed.files) this.knownMediaKeys.add(file.fileKey);
    for (const attachment of turn.parsed.attachments) {
      this.knownMediaKeys.add(attachment.fileKey);
    }
    for (const match of turn.text.matchAll(/path=([^\s\]]+)/g)) {
      if (match[1]) this.issuedMediaPaths.add(path.resolve(match[1]));
    }

    if (this.running) {
      if (this.stopRequested) {
        // 旧 run 正在被中止/收尾：steer 进去的队列不会被可靠消费，
        // 改为会话层延迟队列，收尾后由 finally 起新段 prompt 消费。
        if (this.deferredTurns.length >= 100) this.deferredTurns.shift();
        this.deferredTurns.push(turn);
        this.logger.info('deferring message until aborted run finishes', {
          messageId: turn.message.messageId,
          deferred: this.deferredTurns.length,
        });
        return true;
      }
      this.updateCurrent(turn);
      const envelope = this.envelopeFor(turn, true);
      const content: Array<TextContent | ImageContent> = [
        { type: 'text', text: envelope },
        ...turn.images,
      ];
      this.agent.steer({ role: 'user', content, timestamp: Date.now() });
      this.logger.info('steering active run', {
        messageId: turn.message.messageId,
        queued: this.agent.peekQueuedMessages().length,
      });
      return true;
    }

    this.startRunLoop(turn, 'prompt');
    return true;
  }

  /** /stop：中止当前 run 并清空排队消息。 */
  stop(): boolean {
    if (!this.running) return false;
    this.stopRequested = true;
    this.agent.clearAllQueues();
    this.agent.abort();
    this.logger.info('run aborted by user');
    return true;
  }

  /** /new：重置对话上下文。正在跑的话先中止。 */
  async reset(): Promise<void> {
    if (this.running) {
      this.stopRequested = true;
      this.agent.clearAllQueues();
      this.agent.abort();
      await this.waitForIdle();
    }
    this.agent.reset();
    this.firstRun = true;
    this.latestTurn = undefined;
    this.current = undefined;
    // 新上下文里此前登记的媒体 key/路径作废，严格模式下不可再跨界发送。
    this.knownMediaKeys.clear();
    this.issuedMediaPaths.clear();
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    await this.clearAckReactions();
    this.logger.info('session reset');
  }

  async waitForIdle(): Promise<void> {
    // 可能出现「旧 run 收尾后又自动接一段」的情况；等到真正没有 run 为止。
    while (this.runPromise) {
      await this.runPromise.catch(() => undefined);
    }
  }

  status(): Record<string, unknown> {
    return {
      key: this.key,
      running: this.running,
      messages: this.agent.state.messages.length,
      queued: this.agent.peekQueuedMessages().length,
      lastActiveAt: this.lastActiveAt,
      usage: this.usage,
    };
  }

  isExpired(ttlMs: number): boolean {
    return !this.running && Date.now() - this.lastActiveAt > ttlMs;
  }

  dispose(): void {
    this.disposed = true;
    this.deferredTurns.length = 0;
    this.agent.clearAllQueues();
    if (this.running) this.agent.abort();
    void this.clearAckReactions();
  }

  private startRunLoop(turn: InboundTurn, mode: RunMode): void {
    if (this.disposed) return;
    this.running = true;
    this.stopRequested = false;
    const promise = this.runLoop(turn, mode).finally(() => {
      if (this.runPromise === promise) this.runPromise = undefined;
    });
    this.runPromise = promise;
  }

  private async runLoop(initialTurn: InboundTurn, initialMode: RunMode): Promise<void> {
    let turn = initialTurn;
    let mode = initialMode;
    let lastError: unknown;
    let aborted = false;
    const trace = this.startTrace(initialTurn);
    const traceTexts: string[] = [];

    try {
      // 同一会话可能有多段：每次 prompt/continue 结束后如果还有 steer，
      // 用 continue 消费，直到队列为空。
      for (;;) {
        const runStart = this.agent.state.messages.length;
        const responder = this.createResponder(turn);
        this.responder = responder;
        this.current = this.makeRunContext(turn, responder);
        let roundError: unknown;

        try {
          if (!this.stopRequested) {
            if (mode === 'prompt') {
              const promptText = await this.buildFirstPrompt(turn);
              // /stop 可能发生在拉取种子历史期间；此时不要再启动模型请求。
              if (!this.stopRequested) {
                if (turn.images.length > 0) await this.agent.prompt(promptText, turn.images);
                else await this.agent.prompt(promptText);
              }
            } else {
              await this.agent.continue();
            }
            while (!this.stopRequested && this.agent.hasQueuedMessages()) {
              await this.agent.continue();
            }
          }
        } catch (error) {
          roundError = error;
        }

        aborted = this.stopRequested || this.lastStopReason() === 'aborted';
        const agentError = this.lastAssistantError();
        const roundFinalError = roundError ?? (aborted ? undefined : agentError);
        lastError = roundFinalError;
        if (roundFinalError) {
          this.logger.error('agent run failed', {
            error: errorMessage(roundFinalError),
            aborted,
          });
        }

        const finalText = this.collectFinalText(runStart);
        if (finalText) traceTexts.push(finalText);
        await responder
          .finalize({
            finalText,
            ...(roundFinalError ? { error: roundFinalError } : {}),
            ...(aborted ? { aborted: true } : {}),
          })
          .catch((error) => {
            this.logger.error('finalize reply failed', { error: errorMessage(error) });
          });

        if (this.stopRequested || aborted || !this.agent.hasQueuedMessages()) break;

        // 还有排队消息：用当前最新消息作为新一段的回复目标。
        turn = this.latestTurn ?? turn;
        mode = 'continue';
      }
    } finally {
      // 收尾期间仍保持 running=true，让新消息继续走 steer；
      // 结束表情处理后再检查一次队列。
      this.activeGeneration?.end({
        level: 'ERROR',
        statusMessage: 'run ended without model completion',
      });
      this.activeGeneration = undefined;
      this.toolSpans.clear();
      trace?.end({
        ...(traceTexts.length > 0 ? { output: traceTexts.join('\n\n') } : {}),
        ...(lastError
          ? { level: 'ERROR' as const, statusMessage: errorMessage(lastError) }
          : aborted
            ? { level: 'WARNING' as const, statusMessage: 'aborted' }
            : {}),
      });
      this.trace = undefined;
      await this.finishReactions(lastError, aborted);
      this.running = false;
      this.current = undefined;
      this.responder = undefined;

      if (!this.disposed && this.deferredTurns.length > 0) {
        // /stop 之后到达的消息由会话层延迟队列接管：第一条以 prompt 起新段，
        // 其余立即 steer 进新段（此时新 run 已同步建立 current 上下文，队列会在
        // 首轮结束后被消费）。旧 run 的队列已由 stop() 清空，不会重复消费。
        const [first, ...rest] = this.deferredTurns.splice(0);
        if (first) {
          this.startRunLoop(first, 'prompt');
          for (const turn of rest) {
            this.updateCurrent(turn);
            const envelope = this.envelopeFor(turn, true);
            const content: Array<TextContent | ImageContent> = [
              { type: 'text', text: envelope },
              ...turn.images,
            ];
            this.agent.steer({ role: 'user', content, timestamp: Date.now() });
          }
        }
      } else if (!this.disposed && this.agent.hasQueuedMessages() && this.latestTurn) {
        // 收尾期间正常 steer 的消息：已产生过模型消息时用 continue 消费；
        // 若从未 prompt 成功（仅剩 system 消息）continue 会抛错，改用 prompt，
        // 排队的 steer 会在该轮中被一并 drain。
        const hasConversation = this.agent.state.messages.some((m) => m.role !== 'system');
        this.startRunLoop(this.latestTurn, hasConversation ? 'continue' : 'prompt');
      }
    }
  }

  /**
   * 每条入站消息一条 trace：session 用会话 key，user 用发送者 open_id，
   * 模型调用和工具执行作为子 observation 挂在这条 trace 下。
   */
  private startTrace(turn: InboundTurn): LangfuseTrace | undefined {
    const tracer = this.options.tracer;
    if (!tracer?.enabled) return undefined;
    const message = turn.message;
    const tags = ['larkfaas', 'feishu'];
    if (message.chatType) tags.push(`feishu:${message.chatType}`);
    const trace = tracer.startTrace({
      name: 'feishu.message',
      sessionId: this.key,
      ...(message.sender.senderType === 'user' ? { userId: message.sender.id } : {}),
      input: turn.text,
      tags,
      metadata: {
        messageId: message.messageId,
        chatId: message.chatId,
        ...(message.chatType ? { chatType: message.chatType } : {}),
        ...(message.threadId ? { threadId: message.threadId } : {}),
        ...(turn.chatName ? { chatName: turn.chatName } : {}),
        ...(turn.senderName ? { senderName: turn.senderName } : {}),
        ...(turn.images.length > 0 ? { images: turn.images.length } : {}),
        botName: this.options.botName,
        model: this.options.config.model.modelId,
      },
    });
    this.trace = trace;
    return trace;
  }

  private createResponder(turn: InboundTurn): ReplySender {
    const target = this.replyTargetFor(turn);
    return new ReplySender(
      this.options.lark,
      this.options.config.lark,
      target,
      this.logger,
      (threadId) => {
        this.options.onThreadAlias?.(threadId, this.key);
      },
    );
  }

  private replyTargetFor(turn: InboundTurn): ReplyTarget {
    const chatType = turn.message.chatType;
    const threadId = turn.message.threadId;
    const replyInThread =
      Boolean(threadId) ||
      (chatType === 'group' && this.options.config.lark.replyInThread);
    return {
      chatId: turn.message.chatId,
      ...(chatType ? { chatType } : {}),
      ...(threadId ? { threadId } : {}),
      messageId: turn.message.messageId,
      replyInThread,
    };
  }

  private makeRunContext(turn: InboundTurn, responder: ReplySender): RunContext {
    return {
      chatId: turn.message.chatId,
      ...(turn.message.chatType ? { chatType: turn.message.chatType } : {}),
      ...(turn.message.threadId ? { threadId: turn.message.threadId } : {}),
      messageId: turn.message.messageId,
      ...(turn.message.sender.senderType === 'user'
        ? { senderOpenId: turn.message.sender.id }
        : {}),
      ...(turn.senderName ? { senderName: turn.senderName } : {}),
      replySender: responder,
    };
  }

  /** steer 时把工具的默认目标切到最新消息。 */
  private updateCurrent(turn: InboundTurn): void {
    if (!this.current) return;
    this.current.messageId = turn.message.messageId;
    if (turn.message.sender.senderType === 'user') {
      this.current.senderOpenId = turn.message.sender.id;
    } else {
      delete this.current.senderOpenId;
    }
    if (turn.senderName) this.current.senderName = turn.senderName;
  }

  private envelopeFor(turn: InboundTurn, steering: boolean): string {
    return buildUserEnvelope({
      message: turn.message,
      parsed: { ...turn.parsed, text: turn.text },
      ...(turn.chatName ? { chatName: turn.chatName } : {}),
      ...(turn.senderName ? { senderName: turn.senderName } : {}),
      steering,
      timeZone: this.options.config.lark.timeZone,
    });
  }

  private async buildFirstPrompt(turn: InboundTurn): Promise<string> {
    let seedHistory: string | undefined;
    if (this.firstRun) {
      this.firstRun = false;
      if (this.options.config.lark.seedHistoryLimit > 0) {
        seedHistory = await this.fetchSeedHistory(turn).catch((error) => {
          this.logger.debug('seed history failed', { error: errorMessage(error) });
          return undefined;
        });
      }
    }
    return buildUserEnvelope({
      message: turn.message,
      parsed: { ...turn.parsed, text: turn.text },
      ...(turn.chatName ? { chatName: turn.chatName } : {}),
      ...(turn.senderName ? { senderName: turn.senderName } : {}),
      ...(seedHistory ? { seedHistory } : {}),
      timeZone: this.options.config.lark.timeZone,
    });
  }

  private async fetchSeedHistory(turn: InboundTurn): Promise<string | undefined> {
    const limit = this.options.config.lark.seedHistoryLimit;
    const result = turn.message.threadId
      ? await this.options.lark.im.getThreadHistory(turn.message.threadId, { limit })
      : await this.options.lark.im.getChatHistory(turn.message.chatId, { limit });
    const messages = result.messages.filter((m) => m.messageId !== turn.message.messageId);
    if (messages.length === 0) return undefined;
    const ids = messages
      .filter((m) => m.sender.senderType !== 'app' && m.sender.senderType !== 'bot')
      .map((m) => m.sender.id)
      .filter(Boolean);
    const parsedMessages = messages.map((message) => parseMessageContent(message));
    for (const parsed of parsedMessages) {
      for (const image of parsed.images) this.knownMediaKeys.add(image.imageKey);
      for (const file of parsed.files) this.knownMediaKeys.add(file.fileKey);
      for (const attachment of parsed.attachments) {
        this.knownMediaKeys.add(attachment.fileKey);
      }
    }
    const imageRefs =
      this.options.config.lark.maxImageFiles > 0
        ? [...parsedMessages].reverse().flatMap((parsed) => parsed.images)
        : [];
    const fileRefs =
      this.options.config.lark.maxFiles > 0 ? collectFileRefs(messages) : [];

    const [names, loadedImages, loadedFiles] = await Promise.all([
      this.options.config.lark.resolveNames && ids.length > 0
        ? this.options.resolveNames(ids).catch(() => new Map<string, string>())
        : Promise.resolve(new Map<string, string>()),
      imageRefs.length > 0
        ? this.options.images.loadMany(this.options.lark, imageRefs, {
            limit: this.options.config.lark.maxImageFiles,
          })
        : Promise.resolve(new Map()),
      fileRefs.length > 0
        ? this.options.files.loadMany(this.options.lark, fileRefs, {
            limit: this.options.config.lark.maxFiles,
          })
        : Promise.resolve(new Map()),
    ]);

    const imagePaths = new Map<string, string>();
    for (const [imageKey, file] of loadedImages) {
      imagePaths.set(imageKey, file.path);
      this.knownMediaKeys.add(imageKey);
      this.issuedMediaPaths.add(path.resolve(file.path));
    }
    const filePreviews = new Map<string, FileContentPreview>();
    for (const [fileKey, file] of loadedFiles) {
      filePreviews.set(fileKey, filePreviewInfo(file));
      this.knownMediaKeys.add(fileKey);
      this.issuedMediaPaths.add(path.resolve(file.path));
    }
    const text = formatHistory(messages, {
      names,
      botName: this.options.botName,
      botOpenId: this.options.botOpenId,
      includeIds: false,
      includeKeys: false,
      includePaths: true,
      imagePaths,
      filePreviews,
      timeZone: this.options.config.lark.timeZone,
      maxChars: 600,
      maxTotalChars: Math.min(this.options.config.lark.historyMaxChars, 8000),
    });
    return text || undefined;
  }

  private collectFinalText(runStart: number): string {
    const messages = this.agent.state.messages.slice(runStart);
    const texts: string[] = [];
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      const hasToolCall = content.some(
        (block) => block && typeof block === 'object' && (block as { type?: string }).type === 'toolCall',
      );
      if (hasToolCall) continue;
      const text = content
        .filter(
          (block): block is { type: 'text'; text: string } =>
            Boolean(block) &&
            typeof block === 'object' &&
            (block as { type?: string }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string',
        )
        .map((block) => block.text)
        .join('')
        .trim();
      if (text) texts.push(text);
    }
    // 去掉相邻重复（某些 provider 会在中断后重发同一段）。
    return texts.filter((text, index) => index === 0 || text !== texts[index - 1]).join('\n\n');
  }

  private lastAssistantError(): Error | undefined {
    const messages = this.agent.state.messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message || message.role !== 'assistant') continue;
      const record = message as { stopReason?: string; errorMessage?: string };
      if (record.stopReason === 'error') {
        return new Error(record.errorMessage || '模型调用失败');
      }
      if (record.stopReason === 'length') {
        // 撞到 max_tokens 时没有正常结束（常见于纯输出、无工具调用），
        // 按失败处理，避免用户看到「没反应」。
        const limit = this.options.config.model.maxTokens;
        return new Error(
          record.errorMessage ||
            `模型输出达到 max_tokens 上限（max_tokens=${limit}，可调大 PI_MAX_TOKENS），回复被截断`,
        );
      }
      return undefined;
    }
    return undefined;
  }

  private lastStopReason(): string | undefined {
    const messages = this.agent.state.messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role === 'assistant') {
        return (message as { stopReason?: string }).stopReason;
      }
    }
    return undefined;
  }

  /**
   * 移除本轮所有入站消息上的「思考中」表情。
   *
   * 先等添加请求落定；优先用 addReaction 返回的 reaction_id 直接删除
   * （只需要 write_only 权限），拿不到或删除失败时再回退到 list + emoji 过滤，
   * 这样没有 reactions:read 权限的应用也能清掉思考中表情。
   */
  private async clearAckReactions(): Promise<void> {
    const acks = this.pendingAcks.splice(0);
    if (acks.length === 0) return;
    const emoji = this.options.config.lark.ackReaction;
    await Promise.all(
      acks.map(async (ack) => {
        const reactionId = await ack.reaction.catch(() => undefined);
        if (!emoji) return;
        try {
          const removed = await this.options.lark.im.removeOwnReaction(
            ack.messageId,
            emoji,
            reactionId,
          );
          if (removed > 0) {
            this.logger.debug('ack reaction cleared', { messageId: ack.messageId, removed });
          }
        } catch (error) {
          this.logger.warn('clear ack reaction failed', {
            messageId: ack.messageId,
            error: errorMessage(error),
          });
        }
      }),
    );
  }

  /**
   * run 收尾表情。
   *
   * 成功完成时不再自动加「完成」表情——是否加、何时加由模型根据系统提示自行判断，
   * 避免像机器人一样每轮都挂一个 DONE。失败和 /stop 仍自动加状态表情。
   */
  private async finishReactions(error: unknown, aborted: boolean): Promise<void> {
    await this.clearAckReactions();
    if (!error && !aborted) return;
    const targetMessageId = this.latestTurn?.message.messageId;
    if (!targetMessageId) return;
    const emoji = error
      ? this.options.config.lark.errorReaction
      : this.options.config.lark.stopReaction;
    if (!emoji) return;
    try {
      await this.options.lark.im.addReaction(targetMessageId, emoji);
    } catch (reactionError) {
      this.logger.debug('finish reaction failed', { error: errorMessage(reactionError) });
    }
  }

  private onAgentEvent(event: AgentEvent): void {
    switch (event.type) {
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (update.type === 'text_delta') {
          this.responder?.onTextDelta(update.delta);
          this.activeGeneration?.startCompletion();
        } else if (update.type === 'thinking_delta' || update.type === 'toolcall_delta') {
          this.activeGeneration?.startCompletion();
        } else if (update.type === 'toolcall_start') {
          this.responder?.onToolStart();
        }
        break;
      }
      case 'message_end': {
        // 模型回复以 message_end 为准：拿到最终 usage、stopReason 和完整内容。
        if (event.message.role !== 'assistant') break;
        const generation = this.activeGeneration;
        if (!generation) break;
        this.activeGeneration = undefined;
        const message = event.message as unknown as Record<string, unknown>;
        const stopReason =
          typeof message.stopReason === 'string' ? message.stopReason : undefined;
        const modelError =
          typeof message.errorMessage === 'string' && message.errorMessage
            ? message.errorMessage
            : undefined;
        generation.end({
          output: serializeAssistantMessage(message, this.traceMaxChars),
          usage: toLangfuseUsage(message.usage),
          ...(stopReason === 'error' || stopReason === 'length'
            ? {
                level: 'ERROR' as const,
                statusMessage:
                  modelError ??
                  (stopReason === 'length' ? 'max_tokens limit reached' : 'model error'),
              }
            : stopReason === 'aborted'
              ? { level: 'WARNING' as const, statusMessage: 'aborted' }
              : {}),
          metadata: {
            ...(stopReason ? { stopReason } : {}),
            ...(typeof message.responseModel === 'string'
              ? { responseModel: message.responseModel }
              : {}),
            ...(typeof message.responseId === 'string'
              ? { responseId: message.responseId }
              : {}),
          },
        });
        break;
      }
      case 'tool_execution_start': {
        this.responder?.onToolStart();
        const span = this.trace?.startSpan({
          name: `tool.${event.toolName}`,
          input: event.args,
          metadata: { tool: event.toolName, toolCallId: event.toolCallId },
        });
        if (span) this.toolSpans.set(event.toolCallId, span);
        this.logger.debug('tool start', {
          tool: event.toolName,
          toolCallId: event.toolCallId,
        });
        break;
      }
      case 'tool_execution_end': {
        const span = this.toolSpans.get(event.toolCallId);
        if (span) {
          this.toolSpans.delete(event.toolCallId);
          span.end({
            output: serializeToolResult(event.result, this.traceMaxChars),
            ...(event.isError
              ? { level: 'ERROR' as const, statusMessage: 'tool failed' }
              : {}),
            ...(event.durationMs !== undefined
              ? { metadata: { durationMs: event.durationMs } }
              : {}),
          });
        }
        if (event.isError) {
          this.logger.warn('tool failed', {
            tool: event.toolName,
            toolCallId: event.toolCallId,
          });
        }
        break;
      }
      case 'turn_end': {
        const message = event.message;
        if (message.role === 'assistant') {
          const rawUsage = (message as { usage?: unknown }).usage;
          const usage =
            rawUsage && typeof rawUsage === 'object'
              ? (rawUsage as Record<string, unknown>)
              : undefined;
          if (usage) {
            const input = numberOrZero(usage.input);
            const output = numberOrZero(usage.output);
            const cacheRead = numberOrZero(usage.cacheRead);
            const cacheWrite = numberOrZero(usage.cacheWrite);
            const cost = numberOrZero((usage.cost as Record<string, unknown> | undefined)?.total);
            this.usage.input += input;
            this.usage.output += output;
            this.usage.cacheRead += cacheRead;
            this.usage.cacheWrite += cacheWrite;
            this.usage.cost += cost;
            this.logger.info('llm usage', {
              input,
              output,
              cacheRead,
              cacheWrite,
              cost,
              model: (message as { model?: string }).model,
            });
          }
        }
        break;
      }
      case 'agent_end': {
        this.logger.debug('agent end', { messages: event.messages.length });
        break;
      }
      default:
        break;
    }
  }
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
