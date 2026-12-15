export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Node 20 的 AbortSignal.any 在 20.3+ 才有，这里自己拼，避免版本差异。 */
export function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const real = signals.filter((s): s is AbortSignal => Boolean(s));
  if (real.length === 0) return undefined;
  if (real.length === 1) return real[0];
  const controller = new AbortController();
  const onAbort = (event: Event) => {
    const target = event.target as AbortSignal;
    controller.abort(target.reason);
    cleanup();
  };
  const cleanup = () => {
    for (const signal of real) signal.removeEventListener('abort', onAbort);
  };
  for (const signal of real) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/**
 * 带 TTL 和容量上限的 Set，用于 webhook 幂等去重。
 * 单实例部署，内存去重足够；进程重启后飞书仍可能补推（15s / 5min / 1h / 6h），
 * 这部分由 BotHandler 按消息创建时间过滤，不依赖这里的去重记录。
 */
export class TtlSet<T> {
  private readonly map = new Map<T, number>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number = 10_000,
  ) {}

  /** 返回 true 表示之前不存在（首次见到）。 */
  add(key: T): boolean {
    const now = Date.now();
    this.prune(now);
    const existing = this.map.get(key);
    if (existing !== undefined && existing > now) return false;
    // 过期键重新插入必须先删后插移到队尾：同一 TTL 下 Map 顺序即到期顺序，
    // 否则队首可能是刚续期的新键，容量淘汰时会误逐未过期项、留下已过期项。
    this.map.delete(key);
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, now + this.ttlMs);
    return true;
  }

  has(key: T): boolean {
    const expires = this.map.get(key);
    return expires !== undefined && expires > Date.now();
  }

  delete(key: T): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }

  private prune(now: number): void {
    // 同一 TTL 下 Map 插入顺序即到期顺序；只需从队首弹出已过期项，遇到未过期即停（均摊 O(1)）。
    for (const [key, expires] of this.map) {
      if (expires > now) break;
      this.map.delete(key);
    }
  }
}

/** 插入顺序的 LRU + TTL，用于用户昵称、群名等小缓存。 */
export class TtlCache<K, V> {
  private readonly map = new Map<K, { value: V; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number = 1000,
  ) {}

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    // refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    this.map.delete(key);
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  delete(key: K): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (error instanceof Error && /aborted|canceled|cancelled/i.test(error.message))
  );
}
