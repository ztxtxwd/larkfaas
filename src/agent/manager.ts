import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
import type { Config } from '../config.js';
import type { Lark } from '../lark/index.js';
import type { UserOAuthService } from '../oauth/index.js';
import type { LinkService } from '../links/index.js';
import type { FileFileStore } from '../utils/file-store.js';
import type { ImageFileStore } from '../utils/image-store.js';
import type { LangfuseTracer } from '../tracing/langfuse.js';
import { Logger } from '../utils/log.js';
import { ConversationSession, type SessionToolsFactory } from './session.js';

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
  logger: Logger;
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
 * - 只把内存状态放在这里，进程重启/实例回收后从飞书历史重新起步。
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

  getOrCreate(key: string): ConversationSession {
    const existing = this.sessions.get(key);
    if (existing) return existing;
    this.evictIfNeeded();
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
      ...(this.options.extraTools?.length ? { extraTools: this.options.extraTools } : {}),
      ...(this.options.sessionTools ? { sessionTools: this.options.sessionTools } : {}),
      logger: this.options.logger,
      resolveNames: (ids) => this.options.lark.contact.getUserNames(ids),
      onThreadAlias: (threadId, sessionKey) => this.aliasThread(threadId, sessionKey),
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
    // 优先淘汰最久没活动的空闲会话；全部都在运行时退而淘汰最久没活动的一个
    // （dispose 会中止它），保证 sessions.size <= maxSessions 恒成立，
    // 不受「并发会话数」影响，避免内存无界增长。
    let oldestIdle: string | undefined;
    let oldestIdleTime = Number.POSITIVE_INFINITY;
    let oldestAny: string | undefined;
    let oldestAnyTime = Number.POSITIVE_INFINITY;
    for (const [key, session] of this.sessions) {
      if (session.lastActiveAt < oldestAnyTime) {
        oldestAnyTime = session.lastActiveAt;
        oldestAny = key;
      }
      if (session.isRunning) continue;
      if (session.lastActiveAt < oldestIdleTime) {
        oldestIdleTime = session.lastActiveAt;
        oldestIdle = key;
      }
    }
    const victim = oldestIdle ?? oldestAny;
    if (victim) {
      this.options.logger.warn('session limit reached, evicting oldest idle session', {
        session: victim,
        sessions: this.sessions.size,
        max,
        wasRunning: !oldestIdle,
      });
      this.delete(victim);
    }
  }
}
