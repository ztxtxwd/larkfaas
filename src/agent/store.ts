import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/** 会话持久化的最小快照；messages 不含 system 消息（系统提示/工具声明由运行时重建）。 */
export interface StoredSessionState {
  key: string;
  messages: AgentMessage[];
  usage?: SessionUsage;
  lastActiveAt?: number;
  updatedAt?: number;
  metadata?: Record<string, unknown>;
}

/**
 * 会话持久化接口：业务可接自己的数据库（D1 / Redis / Postgres…）。
 * - 同一会话仍要求粘性路由：steering 队列、运行中的 run 只在内存里；
 *   多实例部署时请按 session key 做 sticky routing，或让上层串行化同一 key 的请求。
 * - save 在 run 结束后防抖调用，dispose/reset 会立即落盘。
 */
export interface SessionStore {
  load(key: string): Promise<StoredSessionState | undefined> | StoredSessionState | undefined;
  save(state: StoredSessionState): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
}

/** 进程内实现，主要用于测试或把当前会话状态暴露给业务代码。 */
export class MemorySessionStore implements SessionStore {
  private readonly states = new Map<string, StoredSessionState>();

  load(key: string): StoredSessionState | undefined {
    const state = this.states.get(key);
    return state ? cloneState(state) : undefined;
  }

  save(state: StoredSessionState): void {
    this.states.set(state.key, cloneState(state));
  }

  delete(key: string): void {
    this.states.delete(key);
  }

  entries(): StoredSessionState[] {
    return [...this.states.values()].map(cloneState);
  }
}

/**
 * 本地文件实现：每个会话一个 JSON 文件（文件名是 key 的 sha256），原子写入。
 * 适合单机重启恢复；多实例仍需要共享存储或粘性路由。
 */
export class FileSessionStore implements SessionStore {
  constructor(private readonly dir: string) {}

  private fileFor(key: string): string {
    const hash = createHash('sha256').update(key, 'utf8').digest('hex');
    return path.join(this.dir, `${hash}.json`);
  }

  async load(key: string): Promise<StoredSessionState | undefined> {
    try {
      const raw = await readFile(this.fileFor(key), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return undefined;
      const state = parsed as StoredSessionState;
      if (state.key !== key || !Array.isArray(state.messages)) return undefined;
      return state;
    } catch {
      return undefined;
    }
  }

  async save(state: StoredSessionState): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = this.fileFor(state.key);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(state), 'utf8');
    await rename(tmp, file);
  }

  async delete(key: string): Promise<void> {
    await rm(this.fileFor(key), { force: true });
  }
}

function cloneState(state: StoredSessionState): StoredSessionState {
  return {
    ...state,
    messages: state.messages.slice(),
    ...(state.usage ? { usage: { ...state.usage } } : {}),
    ...(state.metadata ? { metadata: { ...state.metadata } } : {}),
  };
}
