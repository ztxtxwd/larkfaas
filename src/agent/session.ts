import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentOptions,
  type AgentTool,
} from '@earendil-works/pi-agent-core';
import path from 'node:path';
import type { ImageContent, Models, Model, Api, TextContent } from '@earendil-works/pi-ai';
import type { Config, SystemPromptMode } from '../config.js';
import type { Lark } from '../lark/index.js';
import type { UserOAuthService } from '../oauth/index.js';
import type { LarkMessage } from '../lark/types.js';
import type { ParsedContent } from '../lark/message.js';
import type { LinkService } from '../links/index.js';
import { collectFileRefs, formatHistory, parseMessageContent } from '../lark/message.js';
import { errorMessage, sleep } from '../utils/async.js';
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
  type TraceStartOptions,
} from '../tracing/langfuse.js';
import { pruneMessages } from './context.js';
import { buildSystemPrompt, buildUserEnvelope } from './prompt.js';
import {
  ReplySender,
  type FinalizeOptions,
  type LarkReplySenderLike,
  type ReplySenderHooks,
  type ReplySenderLike,
  type ReplyTarget,
} from './reply.js';
import { createLarkTools, type RunContext } from './tools.js';
import type {
  SessionStore,
  SessionUsage,
  StoredSessionState,
} from './store.js';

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
  /**
   * 可选：覆盖本轮默认 user envelope 的完整文本（不再套 [飞书上下文] 模板）。
   * 由 BotHandler 的 buildEnvelope 钩子或直接调用 submit 的调用方提供；
   * 首次会话、需要注入 seed 历史时仍会前置 seed 文本。
   */
  envelope?: string;
  /** 收到消息时已添加的「思考中」表情；由本会话在 run 收尾时移除。 */
  ack?: AckReactionHandle;
}

/** 每轮可重置的工具状态；业务工具可以自由附加字段。 */
export interface TurnState {
  draft?: unknown;
  pending?: unknown;
  delivered?: unknown;
  validationFailed?: boolean;
  status?: string;
  [key: string]: unknown;
}

export function createTurnState(initial?: Record<string, unknown>): TurnState {
  return {
    validationFailed: false,
    ...(initial ?? {}),
  };
}

/** 当前轮上下文：工具通过 ToolContext.getTurn()/turn 拿到。 */
export interface TurnContext {
  readonly key: string;
  readonly turnId: string;
  chatId: string;
  chatType?: string;
  threadId?: string;
  /** 当前最新一条用户消息（或自定义轮次传入的 messageId）。 */
  messageId: string;
  senderOpenId?: string;
  senderName?: string;
  replySender?: LarkReplySenderLike;
  /** 当前 run 的 AbortSignal（工具执行期间可用）。 */
  readonly signal?: AbortSignal;
  /** 本轮独立的状态对象；每轮开始重置。 */
  readonly state: TurnState;
  /** 自定义轮次的业务上下文（选中部位/媒体 key 等）。 */
  readonly custom?: Record<string, unknown>;
  readonly trace?: LangfuseTrace;
  emitStatus(message: string, data?: Record<string, unknown>): void;
}

/** 会话工具工厂拿到的上下文（会话级 + 动态轮次读取器）。 */
export interface SessionToolsContext {
  /** 当前会话 key（chat_id 或 thread_id，或业务自定义 key）。 */
  key: string;
  /** 当前会话的 transcript 快照；工具可据此做会话级判断。 */
  getMessages: () => AgentMessage[];
  lark?: Lark;
  config: Config;
  images: ImageFileStore;
  files: FileFileStore;
  links?: LinkService;
  oauth?: UserOAuthService;
  logger: Logger;
  /** 当前轮上下文；不在运行中为 undefined。 */
  readonly turn: TurnContext | undefined;
  /** 当前轮的 TurnState；每轮开始时重置，不在运行中为 undefined。 */
  readonly state: TurnState | undefined;
  getTurn: () => TurnContext | undefined;
  getState: () => TurnState | undefined;
  emitStatus: (message: string, data?: Record<string, unknown>) => void;
}

/** 兼容旧名字。 */
export type ToolContext = SessionToolsContext;

/** 按会话创建自定义工具（每个 chat/thread 一套，可持有自己的状态）。 */
export type SessionToolsFactory = (context: SessionToolsContext) => AgentTool<any>[];

/** 按轮次创建工具；适合携带本轮 TurnState、校验失败保留草稿等状态。 */
export type TurnToolsFactory = (
  context: SessionToolsContext,
  turn: TurnContext,
) => AgentTool<any>[] | Promise<AgentTool<any>[]>;

export type LarkToolsOption =
  | boolean
  | 'all'
  | 'none'
  | string[]
  | ((tool: AgentTool<any>) => boolean);

export interface SystemPromptContext {
  key: string;
  config: Config;
  botName: string;
  botOpenId?: string;
  basePrompt: string;
  lark?: Lark;
}

export type SystemPromptResolver = (
  context: SystemPromptContext,
) => string | undefined;

/** 自定义系统提示：字符串或按会话 key 解析的函数。 */
export type SystemPromptInput = string | SystemPromptResolver;

export interface AgentOptionsOverride
  extends Partial<Omit<AgentOptions, 'streamFn' | 'initialState'>> {
  /** 单段运行最多模型回合数；达到后通过 finishTurn 提前结束。 */
  maxTurns?: number;
}

export type ReplyMode = 'auto' | 'tool-only';

export interface ReplySenderFactoryContext {
  target: ReplyTarget;
  session: ConversationSession;
  hooks?: ReplySenderHooks;
  autoReply: boolean;
  logger: Logger;
  lark: Lark;
  config: Config;
}

export type ReplySenderFactory = (
  context: ReplySenderFactoryContext,
) => LarkReplySenderLike;

/** 一次 run 段的最终交付结果。 */
export interface AgentDelivery {
  finalText: string;
  error?: unknown;
  aborted?: boolean;
  /** 自定义轮次的业务 context。 */
  data?: Record<string, unknown>;
  /** 本次 run 新产生的消息（不含 system）。 */
  messages?: AgentMessage[];
  /** 整次 run 聚合时各段的交付结果。 */
  deliveries?: AgentDelivery[];
}

export type DeliveryHandler = (
  delivery: AgentDelivery,
  turn: TurnContext,
) => void | Promise<void>;

/** 会话事件流：web/SSE 等自定义 channel 订阅它，不需要飞书消息。 */
export type AgentRunEvent =
  | {
      type: 'turn_start';
      turnId: string;
      prompt: string;
      envelope?: string;
    }
  | { type: 'text_delta'; turnId: string; delta: string }
  | {
      type: 'status';
      turnId: string;
      message: string;
      data?: Record<string, unknown>;
    }
  | {
      type: 'tool_start';
      turnId: string;
      toolName: string;
      toolCallId: string;
      args: unknown;
    }
  | {
      type: 'tool_end';
      turnId: string;
      toolName: string;
      toolCallId: string;
      result: unknown;
      isError: boolean;
      durationMs?: number;
    }
  | { type: 'delivery'; turnId: string; delivery: AgentDelivery }
  | {
      type: 'end';
      turnId: string;
      finalText: string;
      error?: string;
      aborted: boolean;
      deliveries?: AgentDelivery[];
    };

/** 与飞书解耦的通用轮次输入。 */
export interface CustomTurnInput {
  /** 任意 channel 的 prompt 原文；与 envelope 至少提供一个。 */
  prompt?: string;
  /** 自定义 envelope（选中部位/媒体 key/历史）；提供时原样作为用户消息文本。 */
  envelope?: string;
  images?: ImageContent[];
  /** 业务上下文：工具通过 TurnContext.custom 读取，并进入 delivery.data。 */
  context?: Record<string, unknown>;
  /** Trace 覆盖（name / userId / sessionId / tags / metadata / input）。 */
  trace?: Partial<TraceStartOptions>;
  userId?: string;
  traceName?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  /** 中止当前 run。 */
  signal?: AbortSignal;
  /** 事件回调（SSE 可直接写入响应流）。 */
  onEvent?: (event: AgentRunEvent) => void;
  /** 本轮最终交付回调；优先于会话级 deliver。 */
  deliver?: DeliveryHandler;
  /** 本轮是否自动回复飞书（仅在提供了 chatId/messageId 目标时生效）。 */
  autoReply?: boolean;
  /** 本轮额外工具。 */
  extraTools?: AgentTool<any>[];
  /** 本轮 TurnState 初始字段。 */
  initialState?: Record<string, unknown>;
  /** 可选：自定义轮次对应的飞书目标（用于自动回复或 lark_* 工具）。 */
  chatId?: string;
  chatType?: string;
  threadId?: string;
  messageId?: string;
  senderOpenId?: string;
  senderName?: string;
}

export interface TurnOutcome {
  finalText: string;
  deliveries: AgentDelivery[];
  error?: unknown;
  aborted: boolean;
}

export interface RetryInfo {
  error: Error;
  attempt: number;
  maxRetries: number;
  sessionKey: string;
  hadSideEffects: boolean;
  finalText: string;
}

export interface SideEffectInfo {
  messages: AgentMessage[];
  toolExecuted: boolean;
  outputText: boolean;
  delivered: boolean;
  turnState?: TurnState;
  error: Error;
}

export interface RetryConfig {
  maxRetries?: number;
  delayMs?: number;
  isRetryableError?: (error: Error, info: RetryInfo) => boolean;
  /** 返回 true 表示已有副作用，不能重试；提供时覆盖默认判断。 */
  hasSideEffects?: (info: SideEffectInfo) => boolean;
  onRetry?: (info: RetryInfo & { delayMs: number }) => void;
}

export type RetryOptions = RetryConfig | false;

export type SeedContextResult =
  | string
  | AgentMessage[]
  | { text?: string; messages?: AgentMessage[] }
  | undefined;

export interface SeedContextInfo {
  key: string;
  session: ConversationSession;
  feishu?: InboundTurn;
  custom?: CustomTurnInput;
}

export type SeedContextProvider = (
  info: SeedContextInfo,
) => SeedContextResult | Promise<SeedContextResult>;

export interface TraceDefaultsInfo {
  key: string;
  session: ConversationSession;
  kind: 'feishu' | 'custom';
  feishu?: InboundTurn;
  custom?: CustomTurnInput;
}

export type TraceDefaultsProvider =
  | Partial<TraceStartOptions>
  | ((info: TraceDefaultsInfo) => Partial<TraceStartOptions>);

export interface ConversationSessionOptions {
  key: string;
  /** 飞书客户端；纯自定义 channel 会话可以不传（需关闭 larkTools）。 */
  lark?: Lark;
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
  /** 按轮次创建的工具；每段 run 开始调用，结束时撤销。 */
  createTurnTools?: TurnToolsFactory;
  onTurnStart?: (turn: TurnContext, context: SessionToolsContext) => void | Promise<void>;
  onTurnEnd?: (
    turn: TurnContext,
    outcome: TurnOutcome,
    context: SessionToolsContext,
  ) => void | Promise<void>;
  logger: Logger;
  resolveNames: (openIds: string[]) => Promise<Map<string, string>>;
  /** 群里以话题形式回复新建了 thread 时，把 thread 映射回当前会话。 */
  onThreadAlias?: (threadId: string, sessionKey: string) => void;

  /** 自定义 sessionId；默认 `lark:${key}`。 */
  sessionId?: string;
  /** 系统提示替换/追加；未提供时用 config.lark.systemPrompt。 */
  systemPrompt?: SystemPromptInput;
  systemPromptMode?: SystemPromptMode;
  /** 飞书内置工具开关/白名单/过滤函数，默认全部注册。 */
  larkTools?: LarkToolsOption;
  /** pi-agent-core 配置透传（finishTurn/maxTurns/beforeToolCall/onPayload…）。 */
  agentOptions?: AgentOptionsOverride;
  toolExecution?: 'parallel' | 'sequential';
  maxTurns?: number;
  /** 回复模式：默认 auto；tool-only 时工具是唯一出口，忽略最终文本自动发送。 */
  replyMode?: ReplyMode;
  autoReply?: boolean;
  replySenderHooks?: ReplySenderHooks;
  createReplySender?: ReplySenderFactory;
  /** createReplySender 的别名：注入自定义回复通道。 */
  replySender?: ReplySenderFactory;
  /** 会话级最终交付回调（飞书轮次也会调用，可与自动回复并存）。 */
  deliver?: DeliveryHandler;
  /** LLM 瞬时错误重试；false 关闭，未配置时用 config.agent.retry。 */
  retry?: RetryOptions;
  /** 会话持久化。 */
  store?: SessionStore;
  storeDebounceMs?: number;
  onRestore?: (state: StoredSessionState) => void | Promise<void>;
  snapshotMetadata?: () =>
    | Record<string, unknown>
    | Promise<Record<string, unknown>>;
  /** 首次启动注入历史（seed 文本进入 envelope；messages 直接进入 transcript）。 */
  seedContext?: SeedContextProvider;
  /** Trace 默认值/按会话覆盖。 */
  traceDefaults?: TraceDefaultsProvider;
  /** 会话级事件监听（等价于构造后调用 session.onEvent）。 */
  onEvent?: (event: AgentRunEvent) => void;
}

type RunMode = 'prompt' | 'continue';

interface InternalTurn {
  id: string;
  kind: 'feishu' | 'custom';
  images: ImageContent[];
  feishu?: InboundTurn;
  custom?: CustomTurnInput;
  onEvent?: (event: AgentRunEvent) => void;
  deliver?: DeliveryHandler;
  autoReply?: boolean;
  extraTools?: AgentTool<any>[];
  traceOverride?: Partial<TraceStartOptions>;
  signal?: AbortSignal;
  abortListener?: () => void;
  stateInitial?: Record<string, unknown>;
  /** run 结束时由会话调用，交付聚合后的结果。 */
  finish?: (delivery: AgentDelivery) => void;
  deliveries: AgentDelivery[];
}

interface AttemptState {
  sawText: boolean;
  toolExecuted: boolean;
  delivered: boolean;
}

const RETRYABLE_ERROR_PATTERNS: RegExp[] = [
  /incomplete tool_call/i,
  /malformed arguments/i,
  /stream ended without finish_reason/i,
  /provider finish_reason/i,
  /network_error/i,
  /premature close/i,
  /socket hang up/i,
  /ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN/i,
  /fetch failed/i,
  /terminated/i,
];

/** 默认识别流中间错误/网络瞬断；可按业务需要传自定义 isRetryableError 覆盖。 */
export function defaultIsRetryableError(error: Error): boolean {
  const message = errorMessage(error);
  return RETRYABLE_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

class NullReplySender implements ReplySenderLike {
  onTextDelta(_delta: string): void {}
  onToolStart(): void {}
  noteToolSent(): void {}
  onStatus(_message: string, _data?: Record<string, unknown>): void {}
  async finalize(_options: FinalizeOptions): Promise<void> {}
}

function selectLarkTools(
  tools: AgentTool<any>[],
  option: LarkToolsOption | undefined,
): AgentTool<any>[] {
  if (option === false || option === 'none') return [];
  if (option === undefined || option === true || option === 'all') return tools;
  if (Array.isArray(option)) {
    const names = new Set(option);
    return tools.filter((tool) => names.has(tool.name));
  }
  if (typeof option === 'function') return tools.filter(option);
  return tools;
}

/**
 * 一个 chat/thread（或业务自定义 key）对应一个 ConversationSession。
 *
 * 单实例部署，所以 agent 状态、steering 队列都可以放内存；
 * 配置 SessionStore 后可把 transcript/usage 落盘并在重启后恢复。
 * 同一会话内的并发消息不会各起一个 run：
 * - 正在运行时 → agent.steer()（下一轮注入，实现「插话纠正」）；
 * - 空闲时 → agent.prompt()；
 * - run 收尾时如果还有排队的 steer，会自动继续消费。
 *
 * 除了飞书 `submit(InboundTurn)`，还提供与 channel 无关的
 * `submitText/runCustom/streamCustom`，复用同一套 transcript、prune、steering、
 * tracing 与持久化能力；飞书 BotHandler 只是其中一层 adapter。
 */
export class ConversationSession {
  readonly key: string;
  readonly sessionId: string;
  readonly agent: Agent;
  readonly systemPrompt: string;
  lastActiveAt = Date.now();
  private readonly options: ConversationSessionOptions;
  private readonly logger: Logger;
  private readonly toolContext: SessionToolsContext;
  private readonly baseTools: AgentTool<any>[];
  private readonly retryConfig?: {
    maxRetries: number;
    delayMs: number;
    isRetryableError: (error: Error, info: RetryInfo) => boolean;
    hasSideEffects?: (info: SideEffectInfo) => boolean;
    onRetry?: RetryConfig['onRetry'];
  };
  private readonly turnSeqByKind = { feishu: 0, custom: 0 };
  private agentRef?: Agent;
  private running = false;
  private disposed = false;
  private firstRun = true;
  private stopRequested = false;
  private latestTurn?: InternalTurn;
  private lastFeishuMessageId?: string;
  private current?: TurnContext;
  private responder?: ReplySenderLike;
  private runPromise?: Promise<void>;
  private activeTurns = new Set<InternalTurn>();
  private readonly listeners = new Set<(event: AgentRunEvent) => void>();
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
  private readonly deferredTurns: InternalTurn[] = [];
  /** 本会话已出现过的媒体 key 与已签发临时路径（严格跨会话模式下发送媒体的依据）。 */
  private readonly knownMediaKeys = new Set<string>();
  private readonly issuedMediaPaths = new Set<string>();
  private usage: SessionUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  private restorePromise: Promise<void>;
  private saveTimer?: NodeJS.Timeout;
  private turnsThisRun = 0;
  private attempt: AttemptState = { sawText: false, toolExecuted: false, delivered: false };

  constructor(options: ConversationSessionOptions) {
    this.options = options;
    this.key = options.key;
    this.logger = options.logger.child({ session: options.key });
    this.traceMaxChars = options.tracer?.maxChars ?? 12_000;

    const basePrompt = buildSystemPrompt({
      lark: options.config.lark,
      model: options.config.model,
      botName: options.botName,
      ...(options.botOpenId ? { botOpenId: options.botOpenId } : {}),
    });
    this.systemPrompt = this.resolveSystemPrompt(basePrompt);

    this.toolContext = this.createToolContext();

    const larkTools =
      options.lark && options.larkTools !== false
        ? selectLarkTools(
            createLarkTools({
              lark: options.lark,
              config: options.config,
              images: options.images,
              files: options.files,
              ...(options.oauth ? { oauth: options.oauth } : {}),
              ...(options.links ? { links: options.links } : {}),
              logger: this.logger,
              botName: options.botName,
              ...(options.botOpenId ? { botOpenId: options.botOpenId } : {}),
              getContext: () => this.current,
              resolveNames: options.resolveNames,
              knownMediaKeys: this.knownMediaKeys,
              issuedMediaPaths: this.issuedMediaPaths,
            }),
            options.larkTools,
          )
        : [];
    const extraTools = options.extraTools ?? [];
    const sessionTools = options.sessionTools ? options.sessionTools(this.toolContext) : [];
    this.baseTools = [...larkTools, ...extraTools, ...sessionTools];

    const agentOptions = options.agentOptions ?? {};
    const {
      transformContext: userTransformContext,
      finishTurn: userFinishTurn,
      sessionId: agentSessionId,
      maxRetryDelayMs: agentMaxRetryDelayMs,
      maxTurns: agentMaxTurns,
      ...restAgentOptions
    } = agentOptions;
    const maxTurns = options.maxTurns ?? agentMaxTurns ?? options.config.agent?.maxTurns;
    const toolExecution =
      options.toolExecution ??
      restAgentOptions.toolExecution ??
      options.config.agent?.toolExecution ??
      'parallel';
    this.retryConfig = this.resolveRetryConfig(options.retry);
    this.sessionId = agentSessionId ?? options.sessionId ?? `lark:${options.key}`;

    this.agent = new Agent({
      ...(restAgentOptions as Partial<AgentOptions>),
      initialState: {
        systemPrompt: this.systemPrompt,
        model: options.model,
        tools: this.baseTools,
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
            ...(options.config.model.toolChoice
              ? { toolChoice: options.config.model.toolChoice }
              : {}),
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
      transformContext: async (messages, signal) => {
        const pruned = await pruneMessages(messages, {
          maxChars: options.config.lark.maxContextChars,
          maxMessages: options.config.lark.maxContextMessages,
          logger: this.logger,
        });
        return userTransformContext ? userTransformContext(pruned, signal) : pruned;
      },
      finishTurn: async (turnContext, signal) => {
        this.turnsThisRun += 1;
        const decision = userFinishTurn
          ? await userFinishTurn(turnContext, signal)
          : undefined;
        if (decision?.action === 'end') return decision;
        if (maxTurns !== undefined && maxTurns > 0 && this.turnsThisRun >= maxTurns) {
          return { action: 'end' };
        }
        if (decision) return decision;
        return undefined;
      },
      sessionId: this.sessionId,
      maxRetryDelayMs: agentMaxRetryDelayMs ?? 30_000,
      toolExecution,
    });

    this.agentRef = this.agent;
    this.agent.subscribe((event) => this.onAgentEvent(event));
    if (options.onEvent) this.listeners.add(options.onEvent);
    this.restorePromise = this.restoreFromStore();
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

  /** 当前活跃的 Langfuse trace（供业务打自定义 span）。 */
  get activeTrace(): LangfuseTrace | undefined {
    return this.trace;
  }

  /** 订阅会话级事件流；返回取消订阅函数。 */
  onEvent(listener: (event: AgentRunEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 非阻塞提交飞书入站消息；同一会话的消息由 session 自己串行/steer。
   * 返回 false 表示会话已释放、消息未被接管（含 ack 清理责任归还给调用方）。
   */
  submit(turn: InboundTurn): boolean {
    const internal = this.feishuTurn(turn);
    return this.submitInternal(internal);
  }

  /**
   * 非阻塞提交任意 channel 的 prompt；只收集交付/事件，不自动发飞书。
   * 返回 false 表示会话已释放或 signal 已中止。
   */
  submitText(input: string | CustomTurnInput): boolean {
    const opts = typeof input === 'string' ? { prompt: input } : input;
    if (opts.signal?.aborted) return false;
    const turn = this.customTurn(opts);
    return this.submitInternal(turn);
  }

  /** 提交自定义轮次并等待整次 run 结束后的最终交付。 */
  async runCustom(input: string | CustomTurnInput): Promise<AgentDelivery> {
    const opts = typeof input === 'string' ? { prompt: input } : input;
    if (opts.signal?.aborted) {
      return {
        finalText: '',
        aborted: true,
        ...(opts.context ? { data: { ...opts.context } } : {}),
      };
    }
    const turn = this.customTurn(opts);
    return new Promise<AgentDelivery>((resolve, reject) => {
      turn.finish = (delivery) => resolve(delivery);
      if (!this.submitInternal(turn)) {
        reject(new Error('会话已释放或请求已中止'));
      }
    });
  }

  /**
   * 提交自定义轮次并以 async iterable 返回事件流（可直接桥接 SSE）。
   * 迭代结束时的返回值是整次 run 的最终交付。
   */
  async *streamCustom(
    input: string | CustomTurnInput,
  ): AsyncGenerator<AgentRunEvent, AgentDelivery, void> {
    const opts = typeof input === 'string' ? { prompt: input } : input;
    if (opts.signal?.aborted) {
      return {
        finalText: '',
        aborted: true,
        ...(opts.context ? { data: { ...opts.context } } : {}),
      };
    }
    const queue: AgentRunEvent[] = [];
    let wake: (() => void) | undefined;
    let settled = false;
    let finalDelivery: AgentDelivery | undefined;
    const userOnEvent = opts.onEvent;
    const turn = this.customTurn({
      ...opts,
      onEvent: (event) => {
        queue.push(event);
        if (wake) {
          const resolve = wake;
          wake = undefined;
          resolve();
        }
        if (userOnEvent) {
          try {
            userOnEvent(event);
          } catch (error) {
            this.logger.debug('custom onEvent failed', { error: errorMessage(error) });
          }
        }
      },
    });
    turn.finish = (delivery) => {
      finalDelivery = delivery;
      settled = true;
      if (wake) {
        const resolve = wake;
        wake = undefined;
        resolve();
      }
    };
    if (!this.submitInternal(turn)) {
      throw new Error('会话已释放或请求已中止');
    }
    while (!settled || queue.length > 0) {
      if (queue.length > 0) {
        yield queue.shift()!;
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    while (queue.length > 0) yield queue.shift()!;
    return finalDelivery ?? { finalText: '', aborted: true };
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
    await this.restorePromise.catch(() => undefined);
    this.agent.reset();
    this.firstRun = true;
    this.latestTurn = undefined;
    this.current = undefined;
    this.lastFeishuMessageId = undefined;
    // 新上下文里此前登记的媒体 key/路径作废，严格模式下不可再跨界发送。
    this.knownMediaKeys.clear();
    this.issuedMediaPaths.clear();
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    await this.clearAckReactions();
    await this.clearPersisted();
    this.logger.info('session reset');
  }

  async waitForIdle(): Promise<void> {
    // 可能出现「旧 run 收尾后又自动接一段」的情况；等到真正没有 run 为止。
    while (this.runPromise) {
      await this.runPromise.catch(() => undefined);
    }
  }

  /** 立即把当前快照落盘（配置了 store 时）。 */
  async saveNow(): Promise<void> {
    const store = this.options.store;
    if (!store) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    try {
      let metadata: Record<string, unknown> | undefined;
      if (this.options.snapshotMetadata) {
        metadata = await this.options.snapshotMetadata();
      }
      await store.save({
        key: this.key,
        messages: this.agent.state.messages.filter((message) => message.role !== 'system'),
        usage: { ...this.usage },
        lastActiveAt: this.lastActiveAt,
        updatedAt: Date.now(),
        ...(metadata ? { metadata } : {}),
      });
    } catch (error) {
      this.logger.warn('session store save failed', { error: errorMessage(error) });
    }
  }

  status(): Record<string, unknown> {
    return {
      key: this.key,
      sessionId: this.sessionId,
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
    for (const turn of this.deferredTurns.splice(0)) {
      this.cleanupTurn(turn);
      turn.finish?.({
        finalText: '',
        aborted: true,
        ...(turn.custom?.context ? { data: { ...turn.custom.context } } : {}),
      });
    }
    this.agent.clearAllQueues();
    if (this.running) this.agent.abort();
    void this.clearAckReactions();
    void this.saveNow();
  }

  // ---------------------------------------------------------------------------
  // 内部轮次构造与提交
  // ---------------------------------------------------------------------------

  private resolveSystemPrompt(basePrompt: string): string {
    const input = this.options.systemPrompt ?? this.options.config.lark.systemPrompt;
    const mode = this.options.systemPromptMode ?? this.options.config.lark.systemPromptMode ?? 'append';
    if (!input) return basePrompt;
    let resolved: string | undefined;
    if (typeof input === 'function') {
      try {
        resolved = input({
          key: this.key,
          config: this.options.config,
          botName: this.options.botName,
          ...(this.options.botOpenId ? { botOpenId: this.options.botOpenId } : {}),
          basePrompt,
          ...(this.options.lark ? { lark: this.options.lark } : {}),
        });
      } catch (error) {
        this.logger.warn('systemPrompt resolver failed', { error: errorMessage(error) });
        resolved = undefined;
      }
    } else {
      resolved = input;
    }
    if (mode === 'replace') {
      return resolved?.trim() ? resolved : basePrompt;
    }
    return resolved?.trim() ? `${basePrompt}\n\n${resolved}` : basePrompt;
  }

  private resolveRetryConfig(
    retry: RetryOptions | undefined,
  ): ConversationSession['retryConfig'] {
    if (retry === false) return undefined;
    const cfg = retry ?? {};
    const fallback = this.options.config.agent?.retry;
    const maxRetries = cfg.maxRetries ?? fallback?.maxRetries ?? 1;
    if (maxRetries <= 0) return undefined;
    const delayMs = cfg.delayMs ?? fallback?.delayMs ?? 500;
    return {
      maxRetries,
      delayMs: Math.max(0, delayMs),
      isRetryableError: cfg.isRetryableError ?? ((error, info) => defaultIsRetryableError(error)),
      ...(cfg.hasSideEffects ? { hasSideEffects: cfg.hasSideEffects } : {}),
      ...(cfg.onRetry ? { onRetry: cfg.onRetry } : {}),
    };
  }

  private createToolContext(): SessionToolsContext {
    const getTurn = (): TurnContext | undefined => this.current;
    return {
      key: this.options.key,
      getMessages: () => this.agentRef?.state.messages ?? [],
      ...(this.options.lark ? { lark: this.options.lark } : {}),
      config: this.options.config,
      images: this.options.images,
      files: this.options.files,
      ...(this.options.links ? { links: this.options.links } : {}),
      ...(this.options.oauth ? { oauth: this.options.oauth } : {}),
      logger: this.logger,
      getTurn,
      getState: () => this.current?.state,
      get turn() {
        return getTurn();
      },
      get state() {
        return getTurn()?.state;
      },
      emitStatus: (message, data) => {
        const current = this.current;
        if (current) this.emitTurnStatus(current, message, data);
      },
    };
  }

  private feishuTurn(turn: InboundTurn): InternalTurn {
    this.turnSeqByKind.feishu += 1;
    return {
      id: `feishu:${turn.message.messageId}:${this.turnSeqByKind.feishu}`,
      kind: 'feishu',
      images: turn.images,
      feishu: turn,
      deliveries: [],
    };
  }

  private customTurn(input: CustomTurnInput): InternalTurn {
    const text = input.envelope ?? input.prompt ?? '';
    if (!text.trim()) {
      throw new Error('prompt 或 envelope 不能为空');
    }
    this.turnSeqByKind.custom += 1;
    return {
      id: `custom:${this.turnSeqByKind.custom}`,
      kind: 'custom',
      images: input.images ?? [],
      custom: input,
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
      ...(input.deliver ? { deliver: input.deliver } : {}),
      ...(input.autoReply !== undefined ? { autoReply: input.autoReply } : {}),
      ...(input.extraTools ? { extraTools: input.extraTools } : {}),
      ...(input.trace
        ? { traceOverride: input.trace }
        : undefined),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.initialState ? { stateInitial: input.initialState } : {}),
      deliveries: [],
    };
  }

  private submitInternal(turn: InternalTurn): boolean {
    if (this.disposed) return false;
    if (turn.signal?.aborted) return false;
    this.lastActiveAt = Date.now();
    this.latestTurn = turn;
    if (turn.feishu) {
      const feishu = turn.feishu;
      this.lastFeishuMessageId = feishu.message.messageId;
      if (feishu.ack) this.pendingAcks.push(feishu.ack);
      // 登记本会话出现过的媒体 key 与正文中签发过的临时路径（handler 已把
      // 图片/文件路径拼进 turn.text），供严格模式下发送媒体时做归属校验。
      for (const image of feishu.parsed.images) this.knownMediaKeys.add(image.imageKey);
      for (const file of feishu.parsed.files) this.knownMediaKeys.add(file.fileKey);
      for (const attachment of feishu.parsed.attachments) {
        this.knownMediaKeys.add(attachment.fileKey);
      }
      for (const match of feishu.text.matchAll(/path=([^\s\]]+)/g)) {
        if (match[1]) this.issuedMediaPaths.add(path.resolve(match[1]));
      }
    }
    this.attachAbortSignal(turn);

    if (this.running) {
      if (this.stopRequested) {
        // 旧 run 正在被中止/收尾：steer 进去的队列不会被可靠消费，
        // 改为会话层延迟队列，收尾后由 finally 起新段 prompt 消费。
        if (this.deferredTurns.length >= 100) this.deferredTurns.shift();
        this.deferredTurns.push(turn);
        this.logger.info('deferring message until aborted run finishes', {
          messageId: this.turnDebugId(turn),
          deferred: this.deferredTurns.length,
        });
        return true;
      }
      this.activeTurns.add(turn);
      this.updateCurrent(turn);
      const envelope = this.envelopeFor(turn, true);
      const content: Array<TextContent | ImageContent> = [
        { type: 'text', text: envelope },
        ...turn.images,
      ];
      this.agent.steer({ role: 'user', content, timestamp: Date.now() });
      this.logger.info('steering active run', {
        messageId: this.turnDebugId(turn),
        queued: this.agent.peekQueuedMessages().length,
      });
      return true;
    }

    this.startRunLoop(turn, 'prompt');
    return true;
  }

  private turnDebugId(turn: InternalTurn): string {
    return turn.feishu?.message.messageId ?? turn.custom?.messageId ?? turn.id;
  }

  private attachAbortSignal(turn: InternalTurn): void {
    if (!turn.signal || turn.abortListener) return;
    if (turn.signal.aborted) {
      if (this.running) this.stop();
      return;
    }
    const listener = (): void => {
      if (this.activeTurns.has(turn) || this.latestTurn === turn) this.stop();
    };
    turn.abortListener = listener;
    turn.signal.addEventListener('abort', listener, { once: true });
  }

  private cleanupTurn(turn: InternalTurn): void {
    if (turn.signal && turn.abortListener) {
      turn.signal.removeEventListener('abort', turn.abortListener);
    }
    turn.abortListener = undefined;
  }

  // ---------------------------------------------------------------------------
  // 持久化
  // ---------------------------------------------------------------------------

  private async restoreFromStore(): Promise<void> {
    const store = this.options.store;
    if (!store) return;
    try {
      const snapshot = await store.load(this.key);
      if (!snapshot || !Array.isArray(snapshot.messages)) return;
      const restored = snapshot.messages.filter(
        (message): message is AgentMessage =>
          Boolean(message) &&
          typeof message === 'object' &&
          (message as { role?: unknown }).role !== 'system',
      );
      if (restored.length === 0) return;
      const system = this.agent.state.messages[0];
      this.agent.state.messages = system ? [system, ...restored] : restored;
      if (snapshot.usage) {
        this.usage = {
          input: Number(snapshot.usage.input) || 0,
          output: Number(snapshot.usage.output) || 0,
          cacheRead: Number(snapshot.usage.cacheRead) || 0,
          cacheWrite: Number(snapshot.usage.cacheWrite) || 0,
          cost: Number(snapshot.usage.cost) || 0,
        };
      }
      if (typeof snapshot.lastActiveAt === 'number') {
        this.lastActiveAt = Math.max(this.lastActiveAt, snapshot.lastActiveAt);
      }
      this.firstRun = false;
      if (this.options.onRestore) {
        await this.options.onRestore(snapshot);
      }
      this.logger.info('session restored from store', {
        messages: restored.length,
        updatedAt: snapshot.updatedAt ?? null,
      });
    } catch (error) {
      this.logger.warn('session restore failed', { error: errorMessage(error) });
    }
  }

  private scheduleSave(): void {
    const store = this.options.store;
    if (!store) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    const delay = Math.max(0, this.options.storeDebounceMs ?? 500);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.saveNow();
    }, delay);
    this.saveTimer.unref?.();
  }

  private async clearPersisted(): Promise<void> {
    const store = this.options.store;
    if (!store) return;
    try {
      if (store.delete) await store.delete(this.key);
      else await this.saveNow();
    } catch (error) {
      this.logger.warn('session store clear failed', { error: errorMessage(error) });
    }
  }

  // ---------------------------------------------------------------------------
  // Run loop
  // ---------------------------------------------------------------------------

  private startRunLoop(turn: InternalTurn, mode: RunMode): void {
    if (this.disposed) return;
    this.running = true;
    this.stopRequested = false;
    const promise = this.runLoop(turn, mode)
      .catch((error) => {
        this.logger.error('session run crashed', { error: errorMessage(error) });
      })
      .finally(() => {
        if (this.runPromise === promise) this.runPromise = undefined;
      });
    this.runPromise = promise;
  }

  private async runLoop(initialTurn: InternalTurn, initialMode: RunMode): Promise<void> {
    let turn = initialTurn;
    let mode = initialMode;
    let lastError: unknown;
    let aborted = false;
    let trace: LangfuseTrace | undefined;
    const traceTexts: string[] = [];
    this.activeTurns = new Set([initialTurn]);

    try {
      await this.restorePromise.catch(() => undefined);
      trace = this.startTrace(initialTurn);
      this.trace = trace;

      // 同一会话可能有多段：每次 prompt/continue 结束后如果还有 steer，
      // 用 continue 消费，直到队列为空。
      for (;;) {
        await this.restorePromise.catch(() => undefined);
        const runStart = this.agent.state.messages.length;
        const { responder, larkSender } = this.createResponder(turn);
        this.responder = responder;
        const turnCtx = this.makeTurnContext(turn, responder, larkSender);
        this.current = turnCtx;
        let turnTools: AgentTool<any>[] = [];
        let roundError: unknown;
        let attemptAborted = false;
        let finalText = '';
        const segmentDeliveries: AgentDelivery[] = [];

        try {
          if (this.options.createTurnTools) {
            try {
              turnTools = await this.options.createTurnTools(this.toolContext, turnCtx);
            } catch (error) {
              this.logger.warn('createTurnTools failed', { error: errorMessage(error) });
            }
          }
          this.setTurnTools([...turnTools, ...(turn.extraTools ?? [])]);
          const turnEnvelope =
            turn.kind === 'custom' ? turn.custom?.envelope : turn.feishu?.envelope;
          this.emitRunEvent({
            type: 'turn_start',
            turnId: turnCtx.turnId,
            prompt: this.rawTurnText(turn),
            ...(turnEnvelope ? { envelope: turnEnvelope } : {}),
          });
          if (this.options.onTurnStart) {
            try {
              await this.options.onTurnStart(turnCtx, this.toolContext);
            } catch (error) {
              this.logger.warn('onTurnStart failed', { error: errorMessage(error) });
            }
          }

          let currentMode: RunMode | undefined = mode;
          let promptText: string | undefined;
          let attempt = 0;

          for (;;) {
            this.turnsThisRun = 0;
            this.attempt = { sawText: false, toolExecuted: false, delivered: false };
            let failure: unknown;
            try {
              if (!this.stopRequested) {
                if (currentMode === 'prompt') {
                  if (promptText === undefined) promptText = await this.buildFirstPrompt(turn);
                  if (turn.images.length > 0) await this.agent.prompt(promptText, turn.images);
                  else await this.agent.prompt(promptText);
                } else if (currentMode === 'continue') {
                  await this.agent.continue();
                }
                while (!this.stopRequested && this.agent.hasQueuedMessages()) {
                  await this.agent.continue();
                }
              }
            } catch (error) {
              failure = error;
            }

            let attemptWasAborted =
              this.stopRequested || this.lastStopReason() === 'aborted';
            const agentError = this.lastAssistantError();
            const attemptError = failure ?? (attemptWasAborted ? undefined : agentError);
            if (
              attemptError &&
              !attemptWasAborted &&
              this.shouldRetry(turn, turnCtx, runStart, attemptError, attempt)
            ) {
              const sideEffects = this.hasSideEffects(turnCtx, runStart, attemptError);
              const retryCfg = this.retryConfig!;
              const info: RetryInfo = {
                error: attemptError instanceof Error
                  ? attemptError
                  : new Error(errorMessage(attemptError)),
                attempt,
                maxRetries: retryCfg.maxRetries,
                sessionKey: this.key,
                hadSideEffects: sideEffects,
                finalText: this.collectFinalText(runStart),
              };
              this.rollbackFailedAttempt(runStart);
              const nextMode = this.nextRetryMode(currentMode ?? mode);
              if (!nextMode) {
                roundError = attemptError;
                attemptAborted = false;
                break;
              }
              currentMode = nextMode;
              if (currentMode === 'prompt' && promptText === undefined) {
                promptText = promptText ?? (await this.buildFirstPrompt(turn).catch(() => ''));
              }
              attempt += 1;
              retryCfg.onRetry?.({ ...info, delayMs: retryCfg.delayMs });
              this.logger.warn('retrying failed llm run without side effects', {
                attempt,
                maxRetries: retryCfg.maxRetries,
                error: errorMessage(attemptError),
                session: this.key,
              });
              if (retryCfg.delayMs > 0) await sleep(retryCfg.delayMs);
              continue;
            }
            roundError = attemptError;
            attemptAborted = attemptWasAborted;
            break;
          }

          aborted = attemptAborted;
          lastError = roundError;
          if (roundError) {
            this.logger.error('agent run failed', {
              error: errorMessage(roundError),
              aborted,
            });
          }

          finalText = this.collectFinalText(runStart);
          if (finalText) traceTexts.push(finalText);

          const delivery: AgentDelivery = {
            finalText,
            ...(roundError ? { error: roundError } : {}),
            ...(aborted ? { aborted: true } : {}),
            ...(turn.custom?.context ? { data: { ...turn.custom.context } } : {}),
            ...(turn.kind === 'custom'
              ? {
                  messages: this.agent.state.messages
                    .slice(runStart)
                    .filter((message) => message.role !== 'system'),
                }
              : {}),
          };

          await responder
            .finalize({
              finalText,
              ...(roundError ? { error: roundError } : {}),
              ...(aborted ? { aborted: true } : {}),
            })
            .catch((error) => {
              this.logger.error('finalize reply failed', { error: errorMessage(error) });
            });

          const deliveryHandler = turn.deliver ?? this.options.deliver;
          if (deliveryHandler) {
            this.attempt.delivered = true;
            try {
              await deliveryHandler(delivery, turnCtx);
            } catch (error) {
              this.logger.error('deliver handler failed', { error: errorMessage(error) });
            }
          }
          turn.deliveries.push(delivery);
          segmentDeliveries.push(delivery);
          this.emitRunEvent({
            type: 'delivery',
            turnId: turnCtx.turnId,
            delivery,
          });
        } finally {
          const outcome: TurnOutcome = {
            finalText,
            deliveries: segmentDeliveries,
            ...(roundError ? { error: roundError } : {}),
            aborted,
          };
          if (this.options.onTurnEnd) {
            try {
              await this.options.onTurnEnd(turnCtx, outcome, this.toolContext);
            } catch (error) {
              this.logger.warn('onTurnEnd failed', { error: errorMessage(error) });
            }
          }
          this.setTurnTools([]);
        }

        if (this.stopRequested || aborted || !this.agent.hasQueuedMessages()) break;

        // 还有排队消息：用当前最新消息作为新一段的回复目标。
        turn = this.latestTurn ?? turn;
        this.activeTurns.add(turn);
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

      const involved = [...this.activeTurns];
      const deliveries = involved.flatMap((item) => item.deliveries);
      const latestCustom = [...involved].reverse().find((item) => item.kind === 'custom');
      const finalDelivery: AgentDelivery = {
        finalText: deliveries
          .map((item) => item.finalText.trim())
          .filter(Boolean)
          .join('\n\n'),
        ...(lastError ? { error: lastError } : {}),
        ...(aborted || this.stopRequested ? { aborted: true } : {}),
        ...(latestCustom?.custom?.context
          ? { data: { ...latestCustom.custom.context } }
          : {}),
        ...(deliveries.length > 1 ? { deliveries } : {}),
      };
      this.emitRunEvent({
        type: 'end',
        turnId: this.current?.turnId ?? this.latestTurn?.id ?? '',
        finalText: finalDelivery.finalText,
        ...(lastError ? { error: errorMessage(lastError) } : {}),
        aborted: Boolean(finalDelivery.aborted),
        ...(deliveries.length > 1 ? { deliveries } : {}),
      });

      await this.finishReactions(lastError, aborted);
      this.running = false;
      this.current = undefined;
      this.responder = undefined;
      for (const item of involved) {
        this.cleanupTurn(item);
        try {
          item.finish?.(finalDelivery);
        } catch (error) {
          this.logger.debug('custom finish callback failed', { error: errorMessage(error) });
        }
      }
      this.activeTurns = new Set();
      this.scheduleSave();

      if (!this.disposed && this.deferredTurns.length > 0) {
        // /stop 之后到达的消息由会话层延迟队列接管：第一条以 prompt 起新段，
        // 其余立即 steer 进新段（此时新 run 已同步建立 current 上下文，队列会在
        // 首轮结束后被消费）。旧 run 的队列已由 stop() 清空，不会重复消费。
        const [first, ...rest] = this.deferredTurns.splice(0);
        if (first) {
          this.startRunLoop(first, 'prompt');
          for (const deferred of rest) {
            this.activeTurns.add(deferred);
            this.updateCurrent(deferred);
            const envelope = this.envelopeFor(deferred, true);
            const content: Array<TextContent | ImageContent> = [
              { type: 'text', text: envelope },
              ...deferred.images,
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

  private rawTurnText(turn: InternalTurn): string {
    if (turn.kind === 'custom') return turn.custom?.envelope ?? turn.custom?.prompt ?? '';
    return turn.feishu?.text ?? '';
  }

  private setTurnTools(turnTools: AgentTool<any>[]): void {
    this.agent.state.tools = [...this.baseTools, ...turnTools];
  }

  // ---------------------------------------------------------------------------
  // 重试与回滚
  // ---------------------------------------------------------------------------

  private shouldRetry(
    _turn: InternalTurn,
    turnCtx: TurnContext,
    runStart: number,
    error: unknown,
    attempt: number,
  ): boolean {
    const retryCfg = this.retryConfig;
    if (!retryCfg) return false;
    if (attempt >= retryCfg.maxRetries) return false;
    if (this.stopRequested) return false;
    const err = error instanceof Error ? error : new Error(errorMessage(error));
    const sideEffects = this.hasSideEffects(turnCtx, runStart, err);
    if (sideEffects) return false;
    const info: RetryInfo = {
      error: err,
      attempt,
      maxRetries: retryCfg.maxRetries,
      sessionKey: this.key,
      hadSideEffects: sideEffects,
      finalText: this.collectFinalText(runStart),
    };
    return retryCfg.isRetryableError(err, info);
  }

  private hasSideEffects(
    turnCtx: TurnContext,
    runStart: number,
    error: unknown,
  ): boolean {
    const messages = this.agent.state.messages.slice(runStart);
    const defaultCheck = (): boolean => {
      if (this.attempt.toolExecuted || this.attempt.delivered) return true;
      if (this.responder?.hasSentAnything) return true;
      if (turnCtx.state.delivered !== undefined) return true;
      if (this.attempt.sawText) return true;
      for (const message of messages) {
        if (message.role === 'toolResult') return true;
        if (message.role === 'assistant') {
          const content = (message as { content?: unknown }).content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (
                block &&
                typeof block === 'object' &&
                (block as { type?: unknown }).type === 'text' &&
                typeof (block as { text?: unknown }).text === 'string' &&
                (block as { text: string }).text.trim()
              ) {
                return true;
              }
            }
          }
        }
      }
      return false;
    };
    if (this.retryConfig?.hasSideEffects) {
      return this.retryConfig.hasSideEffects({
        messages,
        toolExecuted: this.attempt.toolExecuted,
        outputText: this.attempt.sawText,
        delivered: this.attempt.delivered || turnCtx.state.delivered !== undefined,
        turnState: turnCtx.state,
        error: error instanceof Error ? error : new Error(errorMessage(error)),
      });
    }
    return defaultCheck();
  }

  /** 仅回滚本次尝试新增的尾部 assistant 消息；保留用户消息/工具结果，下一次用 continue 重跑。 */
  private rollbackFailedAttempt(runStart: number): void {
    const messages = this.agent.state.messages.slice();
    let changed = false;
    while (
      messages.length > runStart &&
      messages[messages.length - 1]?.role === 'assistant'
    ) {
      messages.pop();
      changed = true;
    }
    if (changed) this.agent.state.messages = messages;
  }

  private nextRetryMode(originalMode: RunMode): RunMode | undefined {
    const messages = this.agent.state.messages;
    const last = messages[messages.length - 1];
    if (last && (last.role === 'user' || last.role === 'toolResult')) return 'continue';
    if (originalMode === 'prompt') return 'prompt';
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Trace / 事件
  // ---------------------------------------------------------------------------

  private resolveTraceDefaults(turn: InternalTurn): Partial<TraceStartOptions> {
    const defaults = this.options.traceDefaults;
    if (!defaults) return {};
    if (typeof defaults === 'function') {
      try {
        return (
          defaults({
            key: this.key,
            session: this,
            kind: turn.kind,
            ...(turn.feishu ? { feishu: turn.feishu } : {}),
            ...(turn.custom ? { custom: turn.custom } : {}),
          }) ?? {}
        );
      } catch (error) {
        this.logger.warn('traceDefaults resolver failed', { error: errorMessage(error) });
        return {};
      }
    }
    return defaults;
  }

  /**
   * 每条入站消息一条 trace：session 用会话 key，user 用发送者 open_id，
   * 模型调用和工具执行作为子 observation 挂在这条 trace 下。
   */
  private startTrace(turn: InternalTurn): LangfuseTrace | undefined {
    const tracer = this.options.tracer;
    if (!tracer?.enabled) return undefined;
    return turn.kind === 'custom'
      ? this.startCustomTrace(turn, tracer)
      : this.startFeishuTrace(turn, tracer);
  }

  private startFeishuTrace(turn: InternalTurn, tracer: LangfuseTracer): LangfuseTrace | undefined {
    if (turn.kind === 'custom') return this.startCustomTrace(turn, tracer);
    const feishu = turn.feishu;
    if (!feishu) return undefined;
    const defaults = this.resolveTraceDefaults(turn);
    const message = feishu.message;
    const tags = ['larkfaas', 'feishu'];
    if (message.chatType) tags.push(`feishu:${message.chatType}`);
    const metadata: Record<string, unknown> = {
      messageId: message.messageId,
      chatId: message.chatId,
      ...(message.chatType ? { chatType: message.chatType } : {}),
      ...(message.threadId ? { threadId: message.threadId } : {}),
      ...(feishu.chatName ? { chatName: feishu.chatName } : {}),
      ...(feishu.senderName ? { senderName: feishu.senderName } : {}),
      ...(feishu.images.length > 0 ? { images: feishu.images.length } : {}),
      botName: this.options.botName,
      model: this.options.config.model.modelId,
      ...(defaults.metadata ?? {}),
    };
    const trace = tracer.startTrace({
      name: defaults.name ?? 'feishu.message',
      sessionId: defaults.sessionId ?? this.key,
      ...(defaults.userId
        ? { userId: defaults.userId }
        : message.sender.senderType === 'user'
          ? { userId: message.sender.id }
          : {}),
      input: defaults.input ?? feishu.text,
      tags: uniqueStrings([...tags, ...(defaults.tags ?? [])]),
      metadata,
    });
    this.trace = trace;
    return trace;
  }

  private startCustomTrace(turn: InternalTurn, tracer: LangfuseTracer): LangfuseTrace | undefined {
    const defaults = this.resolveTraceDefaults(turn);
    const custom = turn.custom ?? {};
    const override = turn.traceOverride ?? {};
    const tags = uniqueStrings(['larkfaas', ...(defaults.tags ?? []), ...(custom.tags ?? []), ...(override.tags ?? [])]);
    const metadata: Record<string, unknown> = {
      ...(defaults.metadata ?? {}),
      ...(custom.metadata ?? {}),
      ...(override.metadata ?? {}),
      ...(custom.context ? { context: custom.context } : {}),
    };
    const userId = override.userId ?? custom.userId ?? defaults.userId;
    const trace = tracer.startTrace({
      name: override.name ?? custom.traceName ?? defaults.name ?? 'agent.turn',
      sessionId: override.sessionId ?? defaults.sessionId ?? this.sessionId,
      ...(userId ? { userId } : {}),
      input: override.input ?? custom.envelope ?? custom.prompt ?? '',
      ...(tags.length > 0 ? { tags } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });
    this.trace = trace;
    return trace;
  }

  private emitRunEvent(event: AgentRunEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.debug('session event listener failed', { error: errorMessage(error) });
      }
    }
    for (const turn of this.activeTurns) {
      if (!turn.onEvent) continue;
      try {
        turn.onEvent(event);
      } catch (error) {
        this.logger.debug('turn event listener failed', { error: errorMessage(error) });
      }
    }
  }

  private emitTurnStatus(
    turn: TurnContext,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    turn.state.status = message;
    this.responder?.onStatus?.(message, data);
    this.emitRunEvent({
      type: 'status',
      turnId: turn.turnId,
      message,
      ...(data ? { data } : {}),
    });
  }

  // ---------------------------------------------------------------------------
  // 轮次上下文 / 回复通道
  // ---------------------------------------------------------------------------

  private createResponder(turn: InternalTurn): {
    responder: ReplySenderLike;
    larkSender?: LarkReplySenderLike;
  } {
    let target: ReplyTarget | undefined;
    if (turn.kind === 'feishu' && turn.feishu) {
      target = this.replyTargetFor(turn.feishu);
    } else if (
      this.options.lark &&
      turn.custom?.chatId &&
      turn.custom?.messageId
    ) {
      const custom = turn.custom;
      const chatType = custom.chatType;
      const threadId = custom.threadId;
      target = {
        chatId: custom.chatId!,
        ...(chatType ? { chatType } : {}),
        ...(threadId ? { threadId } : {}),
        messageId: custom.messageId!,
        replyInThread:
          Boolean(threadId) ||
          (chatType === 'group' && this.options.config.lark.replyInThread),
      };
    }
    const lark = this.options.lark;
    if (!target || !lark) {
      return { responder: new NullReplySender() };
    }
    const autoReply =
      turn.autoReply ??
      this.options.autoReply ??
      (this.options.replyMode !== 'tool-only');
    const hooks = this.options.replySenderHooks;
    let sender: LarkReplySenderLike;
    const replySenderFactory = this.options.replySender ?? this.options.createReplySender;
    if (replySenderFactory) {
      sender = replySenderFactory({
        target,
        session: this,
        ...(hooks ? { hooks } : {}),
        autoReply,
        logger: this.logger,
        lark,
        config: this.options.config,
      });
    } else {
      sender = new ReplySender(
        lark,
        this.options.config.lark,
        target,
        this.logger,
        (threadId) => {
          this.options.onThreadAlias?.(threadId, this.key);
        },
        { ...(hooks ?? {}), autoReply },
      );
    }
    return { responder: sender, larkSender: sender };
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

  private makeTurnContext(
    turn: InternalTurn,
    responder: ReplySenderLike,
    larkSender?: LarkReplySenderLike,
  ): TurnContext {
    const feishu = turn.feishu;
    const custom = turn.custom;
    const state = createTurnState(turn.stateInitial ?? custom?.initialState);
    const agent = this.agent;
    const self = this;
    const turnCtx: TurnContext = {
      key: this.key,
      turnId: turn.id,
      chatId: feishu?.message.chatId ?? custom?.chatId ?? '',
      ...(feishu?.message.chatType || custom?.chatType
        ? { chatType: feishu?.message.chatType ?? custom?.chatType }
        : {}),
      ...(feishu?.message.threadId || custom?.threadId
        ? { threadId: feishu?.message.threadId ?? custom?.threadId }
        : {}),
      messageId: feishu?.message.messageId ?? custom?.messageId ?? '',
      ...(feishu?.message.sender.senderType === 'user'
        ? { senderOpenId: feishu.message.sender.id }
        : custom?.senderOpenId
          ? { senderOpenId: custom.senderOpenId }
          : {}),
      ...(feishu?.senderName || custom?.senderName
        ? { senderName: feishu?.senderName ?? custom?.senderName }
        : {}),
      ...(larkSender ? { replySender: larkSender } : {}),
      get signal() {
        return agent.signal ?? turn.signal;
      },
      state,
      ...(custom?.context ? { custom: custom.context } : {}),
      ...(this.trace ? { trace: this.trace } : {}),
      emitStatus: (message, data) => self.emitTurnStatus(turnCtx, message, data),
    };
    return turnCtx;
  }

  /** steer 时把工具的默认目标切到最新消息。 */
  private updateCurrent(turn: InternalTurn): void {
    if (!this.current) return;
    const feishu = turn.feishu;
    const custom = turn.custom;
    if (feishu) {
      this.current.messageId = feishu.message.messageId;
      this.current.chatId = feishu.message.chatId;
      if (feishu.message.chatType) this.current.chatType = feishu.message.chatType;
      if (feishu.message.threadId) this.current.threadId = feishu.message.threadId;
      if (feishu.message.sender.senderType === 'user') {
        this.current.senderOpenId = feishu.message.sender.id;
      } else {
        delete this.current.senderOpenId;
      }
      if (feishu.senderName) this.current.senderName = feishu.senderName;
    } else if (custom) {
      if (custom.messageId) this.current.messageId = custom.messageId;
      if (custom.chatId) this.current.chatId = custom.chatId;
      if (custom.threadId) this.current.threadId = custom.threadId;
      if (custom.chatType) this.current.chatType = custom.chatType;
      if (custom.senderOpenId) this.current.senderOpenId = custom.senderOpenId;
      if (custom.senderName) this.current.senderName = custom.senderName;
    }
  }

  private envelopeFor(turn: InternalTurn, steering: boolean): string {
    if (turn.kind === 'custom') {
      return turn.custom?.envelope ?? turn.custom?.prompt ?? '';
    }
    const feishu = turn.feishu;
    if (!feishu) return '';
    if (feishu.envelope) return feishu.envelope;
    return buildUserEnvelope({
      message: feishu.message,
      parsed: { ...feishu.parsed, text: feishu.text },
      ...(feishu.chatName ? { chatName: feishu.chatName } : {}),
      ...(feishu.senderName ? { senderName: feishu.senderName } : {}),
      steering,
      timeZone: this.options.config.lark.timeZone,
    });
  }

  private async buildFirstPrompt(turn: InternalTurn): Promise<string> {
    let seedText: string | undefined;
    if (this.firstRun) {
      this.firstRun = false;
      const seed = await this.loadSeedContext(turn);
      seedText = seed.text;
      if (seed.messages && seed.messages.length > 0) {
        this.injectSeedMessages(seed.messages);
      }
      if (
        !seedText &&
        turn.kind === 'feishu' &&
        turn.feishu &&
        this.options.config.lark.seedHistoryLimit > 0
      ) {
        seedText = await this.fetchSeedHistory(turn.feishu).catch((error) => {
          this.logger.debug('seed history failed', { error: errorMessage(error) });
          return undefined;
        });
      }
    }
    if (turn.kind === 'custom') {
      const base = turn.custom?.envelope ?? turn.custom?.prompt ?? '';
      return seedText?.trim() ? `${seedText.trim()}\n\n${base}` : base;
    }
    const feishu = turn.feishu;
    if (!feishu) return '';
    if (feishu.envelope) {
      return seedText?.trim() ? `${seedText.trim()}\n\n${feishu.envelope}` : feishu.envelope;
    }
    return buildUserEnvelope({
      message: feishu.message,
      parsed: { ...feishu.parsed, text: feishu.text },
      ...(feishu.chatName ? { chatName: feishu.chatName } : {}),
      ...(feishu.senderName ? { senderName: feishu.senderName } : {}),
      ...(seedText ? { seedHistory: seedText } : {}),
      timeZone: this.options.config.lark.timeZone,
    });
  }

  private async loadSeedContext(
    turn: InternalTurn,
  ): Promise<{ text?: string; messages?: AgentMessage[] }> {
    const provider = this.options.seedContext;
    if (!provider) return {};
    try {
      const result = await provider({
        key: this.key,
        session: this,
        ...(turn.feishu ? { feishu: turn.feishu } : {}),
        ...(turn.custom ? { custom: turn.custom } : {}),
      });
      if (result === undefined) return {};
      if (typeof result === 'string') return { text: result };
      if (Array.isArray(result)) return { messages: result };
      return {
        ...(result.text ? { text: result.text } : {}),
        ...(result.messages ? { messages: result.messages } : {}),
      };
    } catch (error) {
      this.logger.warn('seedContext failed', { error: errorMessage(error) });
      return {};
    }
  }

  private injectSeedMessages(messages: AgentMessage[]): void {
    const existing = this.agent.state.messages;
    const system = existing[0]?.role === 'system' ? existing[0] : undefined;
    const rest = system ? existing.slice(1) : existing;
    this.agent.state.messages = [
      ...(system ? [system] : []),
      ...messages,
      ...rest,
    ];
  }

  private async fetchSeedHistory(turn: InboundTurn): Promise<string | undefined> {
    const lark = this.options.lark;
    if (!lark) return undefined;
    const limit = this.options.config.lark.seedHistoryLimit;
    const result = turn.message.threadId
      ? await lark.im.getThreadHistory(turn.message.threadId, { limit })
      : await lark.im.getChatHistory(turn.message.chatId, { limit });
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
        ? this.options.images.loadMany(lark, imageRefs, {
            limit: this.options.config.lark.maxImageFiles,
          })
        : Promise.resolve(new Map()),
      fileRefs.length > 0
        ? this.options.files.loadMany(lark, fileRefs, {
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
      ...(this.options.botOpenId ? { botOpenId: this.options.botOpenId } : {}),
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
    const lark = this.options.lark;
    if (!lark) return;
    const emoji = this.options.config.lark.ackReaction;
    await Promise.all(
      acks.map(async (ack) => {
        const reactionId = await ack.reaction.catch(() => undefined);
        if (!emoji) return;
        try {
          const removed = await lark.im.removeOwnReaction(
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
    const lark = this.options.lark;
    if (!lark) return;
    const targetMessageId = this.lastFeishuMessageId;
    if (!targetMessageId) return;
    const emoji = error
      ? this.options.config.lark.errorReaction
      : this.options.config.lark.stopReaction;
    if (!emoji) return;
    try {
      await lark.im.addReaction(targetMessageId, emoji);
    } catch (reactionError) {
      this.logger.debug('finish reaction failed', { error: errorMessage(reactionError) });
    }
  }

  private onAgentEvent(event: AgentEvent): void {
    const turnId = this.current?.turnId ?? this.latestTurn?.id ?? '';
    switch (event.type) {
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (update.type === 'text_delta') {
          this.attempt.sawText = true;
          this.responder?.onTextDelta(update.delta);
          this.activeGeneration?.startCompletion();
          this.emitRunEvent({ type: 'text_delta', turnId, delta: update.delta });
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
        this.attempt.toolExecuted = true;
        this.responder?.onToolStart();
        const span = this.trace?.startSpan({
          name: `tool.${event.toolName}`,
          input: event.args,
          metadata: { tool: event.toolName, toolCallId: event.toolCallId },
        });
        if (span) this.toolSpans.set(event.toolCallId, span);
        this.emitRunEvent({
          type: 'tool_start',
          turnId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          args: event.args,
        });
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
        this.emitRunEvent({
          type: 'tool_end',
          turnId,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        });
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

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
