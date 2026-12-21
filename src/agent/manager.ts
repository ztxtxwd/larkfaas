import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
import type { Config, SystemPromptMode } from '../config.js';
import type { Lark } from '../lark/index.js';
import type { UserOAuthService } from '../oauth/index.js';
import type { LinkService } from '../links/index.js';
import type { FileFileStore } from '../utils/file-store.js';
import type { ImageFileStore } from '../utils/image-store.js';
import type { LangfuseTracer } from '../tracing/langfuse.js';
import { Logger } from '../utils/log.js';
import {
  ConversationSession,
  type AgentDelivery,
  type AgentOptionsOverride,
  type ConversationSessionOptions,
  type DeliveryHandler,
  type LarkToolsOption,
  type ReplyMode,
  type ReplySenderFactory,
  type RetryOptions,
  type SeedContextProvider,
  type SessionToolsFactory,
  type SessionToolsContext,
  type SystemPromptInput,
  type TraceDefaultsProvider,
  type TurnContext,
  type TurnOutcome,
  type TurnToolsFactory,
} from './session.js';
import type { SessionStore, StoredSessionState } from './store.js';
import type { ReplySenderHooks } from './reply.js';

export type AgentOptionsOption =
  | AgentOptionsOverride
  | ((info: { key: string; config: Config }) => AgentOptionsOverride);

export interface SessionManagerOptions {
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
  tracer?: LangfuseTracer;
  extraTools?: AgentTool<any>[];
  sessionTools?: SessionToolsFactory;
  createTurnTools?: TurnToolsFactory;
  onTurnStart?: (turn: TurnContext, context: SessionToolsContext) => void | Promise<void>;
  onTurnEnd?: (turn: TurnContext, outcome: TurnOutcome, context: SessionToolsContext) => void | Promise<void>;
  logger: Logger;
  /** 系统提示/追加配置。 */
  systemPrompt?: SystemPromptInput;
  systemPromptMode?: SystemPromptMode;
  larkTools?: LarkToolsOption;
  agentOptions?: AgentOptionsOption;
  toolExecution?: 'parallel' | 'sequential';
  maxTurns?: number;
  replyMode?: ReplyMode;
  autoReply?: boolean;
  replySenderHooks?: ReplySenderHooks;
  createReplySender?: ReplySenderFactory;
  replySender?: ReplySenderFactory;
  deliver?: DeliveryHandler;
  retry?: RetryOptions;
  store?: SessionStore;
  storeDebounceMs?: number;
  seedContext?: SeedContextProvider;
  traceDefaults?: TraceDefaultsProvider;
  snapshotMetadata?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  onRestore?: (key: string, state: StoredSessionState) => void | Promise<void>;
  /** 为 session key 生成 sessionId；默认 `lark:${key}`。 */
  sessionIdFor?: (key: string) => string;
}

/** getOrCreate(key, overrides) 的每会话覆盖项。 */
export interface SessionOverrides {
  sessionId?: string;
  systemPrompt?: SystemPromptInput;
  systemPromptMode?: SystemPromptMode;
  larkTools?: LarkToolsOption;
  agentOptions?: AgentOptionsOverride;
  toolExecution?: 'parallel' | 'sequential';
  maxTurns?: number;
  replyMode?: ReplyMode;
  autoReply?: boolean;
  replySenderHooks?: ReplySenderHooks;
  createReplySender?: ReplySenderFactory;
  replySender?: ReplySenderFactory;
  deliver?: DeliveryHandler;
  createTurnTools?: TurnToolsFactory;
  onTurnStart?: (turn: TurnContext, context: SessionToolsContext) => void | Promise<void>;
  onTurnEnd?: (turn: TurnContext, outcome: TurnOutcome, context: SessionToolsContext) => void | Promise<void>;
  extraTools?: AgentTool<any>[];
  sessionTools?: SessionToolsFactory;
  retry?: RetryOptions;
  seedContext?: SeedContextProvider;
  traceDefaults?: TraceDefaultsProvider;
  store?: SessionStore;
  storeDebounceMs?: number;
  snapshotMetadata?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  onRestore?: (state: StoredSessionState) => void | Promise<void>;
}

interface ThreadAlias {
  sessionKey: string;
  expiresAt: number;
}

/**
 * 单实例内的会话表。
 * - key: 普通消息用 chat_id；话题消息用 thread_id；
 * - 机器人把一个主群消息回复成话题后，注册 thread_id → 原 session 的别名，
 *   保证用户在话题里继续说话时还能接上上下文；
 * - 只把内存状态放在这里，进程重启/实例回收后从飞书历史（或 SessionStore）重启步。
 */
export class SessionManager {
  private readonly sessions = new Map<string, ConversationSession>();
  private readonly threadAliases = new Map<string, ThreadAlias>();
  private sweeper?: NodeJS.Timeout;

  constructor(private readonly options: SessionManagerOptions) {}

  resolveKey(chatId: string, threadId?: string): string {
    if (threadId) {
      const alias = this.threadAliases.get(threadId);
      if (alias) {
        const session = this.sessions.get(alias.sessionKey);
        if (session && !session.isExpired(this.options.config.lark.sessionTtlMs)) {
          // 会话活跃就续期别名，避免长话题中途断开映射。
          alias.expiresAt = Date.now() + this.options.config.lark.sessionTtlMs;
          return alias.sessionKey;
        }
        this.threadAliases.delete(threadId);
      }
      return threadId;
    }
    return chatId;
  }

  /** 该话题是不是一个已经在聊的会话（用于群里不 @ 也继续回复）。 */
  hasThreadSession(threadId: string | undefined): boolean {
    if (!threadId) return false;
    const alias = this.threadAliases.get(threadId);
    if (alias) {
      const session = this.sessions.get(alias.sessionKey);
      if (session && !session.isExpired(this.options.config.lark.sessionTtlMs)) {
        alias.expiresAt = Date.now() + this.options.config.lark.sessionTtlMs;
        return true;
      }
      this.threadAliases.delete(threadId);
    }
    const direct = this.sessions.get(threadId);
    return Boolean(direct && !direct.isExpired(this.options.config.lark.sessionTtlMs));
  }

  getOrCreate(key: string, overrides: SessionOverrides = {}): ConversationSession {
    const existing = this.sessions.get(key);
    if (existing) return existing;
    this.evictIfNeeded();
    const baseAgentOptions =
      typeof this.options.agentOptions === 'function'
        ? this.options.agentOptions({ key, config: this.options.config })
        : this.options.agentOptions;
    const agentOptions =
      baseAgentOptions || overrides.agentOptions
        ? {
            ...(baseAgentOptions ?? {}),
            ...(overrides.agentOptions ?? {}),
          }
        : undefined;
    const extraTools = overrides.extraTools ?? this.options.extraTools;
    const sessionTools = overrides.sessionTools ?? this.options.sessionTools;
    const store = overrides.store ?? this.options.store;
    const onRestore = overrides.onRestore
      ? overrides.onRestore
      : this.options.onRestore
        ? (state: StoredSessionState) => this.options.onRestore!(key, state)
        : undefined;
    const session = new ConversationSession({
      key,
      lark: this.options.lark,
      config: this.options.config,
      models: this.options.models,
      model: this.options.model,
      botName: this.options.botName,
      ...(this.options.botOpenId ? { botOpenId: this.options.botOpenId } : {}),
      images: this.options.images,
      files: this.options.files,
      ...(this.options.oauth ? { oauth: this.options.oauth } : {}),
      ...(this.options.links ? { links: this.options.links } : {}),
      ...(this.options.tracer ? { tracer: this.options.tracer } : {}),
      ...(extraTools?.length ? { extraTools } : {}),
      ...(sessionTools ? { sessionTools } : {}),
      createTurnTools: overrides.createTurnTools ?? this.options.createTurnTools,
      onTurnStart: overrides.onTurnStart ?? this.options.onTurnStart,
      onTurnEnd: overrides.onTurnEnd ?? this.options.onTurnEnd,
      logger: this.options.logger,
      resolveNames: (ids) => this.options.lark.contact.getUserNames(ids),
      onThreadAlias: (threadId, sessionKey) => this.aliasThread(threadId, sessionKey),
      ...(overrides.sessionId || this.options.sessionIdFor || (agentOptions as AgentOptionsOverride | undefined)?.sessionId
        ? {
            sessionId:
              overrides.sessionId ??
              this.options.sessionIdFor?.(key) ??
              (agentOptions as AgentOptionsOverride | undefined)?.sessionId,
          }
        : {}),
      ...(overrides.systemPrompt ?? this.options.systemPrompt
        ? { systemPrompt: (overrides.systemPrompt ?? this.options.systemPrompt)! }
        : {}),
      ...(overrides.systemPromptMode ?? this.options.systemPromptMode
        ? { systemPromptMode: (overrides.systemPromptMode ?? this.options.systemPromptMode)! }
        : {}),
      ...((overrides.larkTools ?? this.options.larkTools) !== undefined
        ? { larkTools: (overrides.larkTools ?? this.options.larkTools)! }
        : {}),
      ...(agentOptions ? { agentOptions } : {}),
      ...(overrides.toolExecution ?? this.options.toolExecution
        ? { toolExecution: (overrides.toolExecution ?? this.options.toolExecution)! }
        : {}),
      ...((overrides.maxTurns ?? this.options.maxTurns) !== undefined
        ? { maxTurns: (overrides.maxTurns ?? this.options.maxTurns)! }
        : {}),
      ...(overrides.replyMode ?? this.options.replyMode
        ? { replyMode: (overrides.replyMode ?? this.options.replyMode)! }
        : {}),
      ...((overrides.autoReply ?? this.options.autoReply) !== undefined
        ? { autoReply: (overrides.autoReply ?? this.options.autoReply)! }
        : {}),
      ...(overrides.replySenderHooks ?? this.options.replySenderHooks
        ? { replySenderHooks: (overrides.replySenderHooks ?? this.options.replySenderHooks)! }
        : {}),
      ...(overrides.createReplySender ?? this.options.createReplySender
        ? { createReplySender: (overrides.createReplySender ?? this.options.createReplySender)! }
        : {}),
      ...(overrides.replySender ?? this.options.replySender
        ? { replySender: (overrides.replySender ?? this.options.replySender)! }
        : {}),
      ...(overrides.deliver ?? this.options.deliver
        ? { deliver: (overrides.deliver ?? this.options.deliver)! }
        : {}),
      ...(overrides.retry !== undefined
        ? { retry: overrides.retry }
        : this.options.retry !== undefined
          ? { retry: this.options.retry }
          : {}),
      ...(store ? { store } : {}),
      ...((overrides.storeDebounceMs ?? this.options.storeDebounceMs) !== undefined
        ? { storeDebounceMs: (overrides.storeDebounceMs ?? this.options.storeDebounceMs)! }
        : {}),
      ...(overrides.seedContext ?? this.options.seedContext
        ? { seedContext: (overrides.seedContext ?? this.options.seedContext)! }
        : {}),
      ...(overrides.traceDefaults ?? this.options.traceDefaults
        ? { traceDefaults: (overrides.traceDefaults ?? this.options.traceDefaults)! }
        : {}),
      ...(overrides.snapshotMetadata ?? this.options.snapshotMetadata
        ? { snapshotMetadata: (overrides.snapshotMetadata ?? this.options.snapshotMetadata)! }
        : {}),
      ...(onRestore ? { onRestore } : {}),
    });
    this.sessions.set(key, session);
    this.options.logger.info('session created', { session: key, sessions: this.sessions.size });
    return session;
  }

  get(key: string): ConversationSession | undefined {
    return this.sessions.get(key);
  }

  aliasThread(threadId: string, sessionKey: string): void {
    // 别名表也要有界：按插入顺序淘汰最旧的；重复登记先删后插刷新顺序。
    this.threadAliases.delete(threadId);
    this.threadAliases.set(threadId, {
      sessionKey,
      expiresAt: Date.now() + this.options.config.lark.sessionTtlMs,
    });
    const maxAliases = Math.max(1024, this.options.config.lark.maxSessions * 4);
    while (this.threadAliases.size > maxAliases) {
      const oldest = this.threadAliases.keys().next().value as string | undefined;
      if (!oldest) break;
      this.threadAliases.delete(oldest);
    }
    this.options.logger.debug('thread alias registered', { threadId, session: sessionKey });
  }

  delete(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;
    session.dispose();
    this.sessions.delete(key);
    for (const [threadId, alias] of this.threadAliases) {
      if (alias.sessionKey === key) this.threadAliases.delete(threadId);
    }
  }

  stats(): { sessions: number; running: number; aliases: number } {
    let running = 0;
    for (const session of this.sessions.values()) {
      if (session.isRunning) running += 1;
    }
    return { sessions: this.sessions.size, running, aliases: this.threadAliases.size };
  }

  startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const ttl = this.options.config.lark.sessionTtlMs;
      const now = Date.now();
      for (const [key, session] of this.sessions) {
        if (session.isExpired(ttl)) {
          this.options.logger.info('session expired', { session: key });
          this.delete(key);
        }
      }
      for (const [threadId, alias] of this.threadAliases) {
        if (alias.expiresAt <= now) this.threadAliases.delete(threadId);
      }
    }, 60_000);
    this.sweeper.unref?.();
  }

  /** 冲刷所有会话的持久化队列（关闭前调用）。 */
  async flushStores(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map((session) =>
        session.saveNow().catch(() => undefined),
      ),
    );
  }

  disposeAll(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
    for (const [key, session] of this.sessions) {
      session.dispose();
      this.sessions.delete(key);
    }
    this.threadAliases.clear();
  }

  private evictIfNeeded(): void {
    const max = this.options.config.lark.maxSessions;
    if (this.sessions.size < max) return;
    // 只淘汰最久没活动的空闲会话；running 会话永不淘汰（避免打断正在进行的任务）。
    // 若全部都在运行，允许短时超过 maxSessions；等它们空闲后再按 TTL/上限回收，
    // 内存仍受并发会话数约束。
    let oldestIdle: string | undefined;
    let oldestIdleTime = Number.POSITIVE_INFINITY;
    for (const [key, session] of this.sessions) {
      if (session.isRunning) continue;
      if (session.lastActiveAt < oldestIdleTime) {
        oldestIdleTime = session.lastActiveAt;
        oldestIdle = key;
      }
    }
    if (!oldestIdle) {
      this.options.logger.warn('session limit reached but all sessions are running', {
        sessions: this.sessions.size,
        max,
      });
      return;
    }
    this.options.logger.warn('session limit reached, evicting oldest idle session', {
      session: oldestIdle,
      sessions: this.sessions.size,
      max,
    });
    this.delete(oldestIdle);
  }
}
