import { errorMessage } from './async.js';
import type { Logger } from './log.js';

export interface KeepaliveOptions {
  /** 要请求的健康检查地址，通常是 `${LARK_PUBLIC_URL}/healthz`。 */
  url: string;
  /** 请求间隔，默认 20s。 */
  intervalMs?: number;
  /** 返回 true 时认为有活跃工作（例如存在 running session），本次才发请求。 */
  isActive: () => boolean;
  logger: Logger;
  /** 单次请求超时，默认 5s。 */
  timeoutMs?: number;
  /** 测试注入。 */
  fetchImpl?: typeof fetch;
}

/**
 * 按需保活：只在有 running session 时定时请求自己的 /healthz，
 * 避免 LiFaaS 等平台约 90s 无请求就把实例 SIGTERM 掉。
 */
export class Keepalive {
  private timer?: NodeJS.Timeout;
  private inFlight = false;
  private stopped = false;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: KeepaliveOptions) {
    this.intervalMs = Math.max(10, options.intervalMs ?? 20_000);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 5_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 发送一次保活请求；返回是否真的发出并成功。测试可以直接调用。 */
  async ping(): Promise<boolean> {
    if (this.inFlight) return false;
    this.inFlight = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(this.options.url, {
        method: 'GET',
        signal: controller.signal,
        headers: { 'user-agent': 'larkfaas-keepalive' },
      });
      if (!response.ok) {
        this.options.logger.debug('keepalive ping returned non-2xx', {
          status: response.status,
          url: this.options.url,
        });
        // 消费响应体，释放连接。
        await response.arrayBuffer().catch(() => undefined);
        return false;
      }
      await response.arrayBuffer().catch(() => undefined);
      return true;
    } catch (error) {
      this.options.logger.debug('keepalive ping failed', {
        url: this.options.url,
        error: errorMessage(error),
      });
      return false;
    } finally {
      clearTimeout(timer);
      this.inFlight = false;
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.inFlight) return;
    let active = false;
    try {
      active = this.options.isActive();
    } catch {
      active = false;
    }
    if (!active) return;
    await this.ping();
  }
}
