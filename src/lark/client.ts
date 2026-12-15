import { Logger } from '../utils/log.js';
import { anySignal, errorMessage, Mutex, sleep } from '../utils/async.js';

export interface LarkClientOptions {
  appId: string;
  appSecret: string;
  /** https://open.feishu.cn 或 https://open.larksuite.com，可带 /open-apis。 */
  domain?: string;
  timeoutMs?: number;
  retries?: number;
  logger: Logger;
  /** 测试注入。 */
  fetchImpl?: typeof fetch;
}

export class LarkApiError extends Error {
  constructor(
    message: string,
    readonly opts: {
      code?: number;
      status?: number;
      path?: string;
      logId?: string;
      requestId?: string;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
    this.name = 'LarkApiError';
  }

  get code(): number | undefined {
    return this.opts.code;
  }

  get status(): number | undefined {
    return this.opts.status;
  }

  get logId(): string | undefined {
    return this.opts.logId;
  }

  get requestId(): string | undefined {
    return this.opts.requestId;
  }
}

export type LarkQueryValue = string | number | boolean | undefined | null | Array<string | number>;
export type LarkQuery = Record<string, LarkQueryValue>;

export interface LarkRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: LarkQuery;
  json?: unknown;
  form?: FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 覆盖本次请求的重试次数（默认用 client 配置）。 */
  retries?: number;
  /** 是否附带 tenant_access_token，默认 true。 */
  auth?: boolean;
  /** 直接指定 access token（例如 user_access_token）；提供时不再获取 tenant token。 */
  token?: string;
  /** 不解析 JSON，直接返回响应体。 */
  raw?: boolean;
}

const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991664, 99991668]);
const RETRYABLE_CODES = new Set([99991400, 99991401]);

export class LarkHttpClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly logger: Logger;
  private readonly tokenMutex = new Mutex();
  private token?: { value: string; expiresAt: number };
  private tokenInflight?: Promise<string>;

  constructor(private readonly options: LarkClientOptions) {
    const domain = (options.domain ?? 'https://open.feishu.cn').replace(/\/+$/, '');
    this.apiBase = domain.endsWith('/open-apis') ? domain : `${domain}/open-apis`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.retries = options.retries ?? 2;
    this.logger = options.logger;
  }

  get appId(): string {
    return this.options.appId;
  }

  get baseUrl(): string {
    return this.apiBase;
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.token && this.token.expiresAt > Date.now()) return this.token.value;
    if (!forceRefresh && this.tokenInflight) return this.tokenInflight;

    const run = this.tokenMutex.run(async () => {
      if (!forceRefresh && this.token && this.token.expiresAt > Date.now()) return this.token.value;
      const result = await this.fetchToken();
      this.token = result;
      this.logger.debug('lark tenant token refreshed', {
        expiresAt: new Date(result.expiresAt).toISOString(),
      });
      return result.value;
    });

    // 只在身份仍是自己这一份 inflight 时清槽：并发的 forceRefresh 可能已
    // 覆盖 tokenInflight，无条件清空会把新一次刷新的槽位误清掉。
    let inflight!: Promise<string>;
    inflight = run.finally(() => {
      if (this.tokenInflight === inflight) {
        this.tokenInflight = undefined;
      }
    });
    this.tokenInflight = inflight;
    return inflight;
  }

  private invalidateToken(): void {
    this.token = undefined;
  }

  private async fetchToken(): Promise<{ value: string; expiresAt: number }> {
    const url = `${this.apiBase}/auth/v3/tenant_access_token/internal`;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await sleep(this.backoffMs(attempt));
      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            app_id: this.options.appId,
            app_secret: this.options.appSecret,
          }),
          signal: anySignal(AbortSignal.timeout(this.timeoutMs)),
        });
        const text = await response.text();
        const payload = parseJson(text);
        if (!response.ok || !payload || typeof payload.code !== 'number') {
          throw new LarkApiError(
            `飞书 tenant_access_token 获取失败: HTTP ${response.status} ${payload?.msg ?? text.slice(0, 200)}`,
            {
              status: response.status,
              code: typeof payload?.code === 'number' ? payload.code : undefined,
              path: '/auth/v3/tenant_access_token/internal',
            },
          );
        }
        if (payload.code !== 0) {
          throw new LarkApiError(`飞书 tenant_access_token 获取失败: ${payload.msg}`, {
            status: response.status,
            code: payload.code,
            path: '/auth/v3/tenant_access_token/internal',
          });
        }
        const token = payload.tenant_access_token;
        if (typeof token !== 'string' || !token) {
          throw new LarkApiError('飞书 tenant_access_token 响应里没有 token', {
            path: '/auth/v3/tenant_access_token/internal',
          });
        }
        const expireSec = typeof payload.expire === 'number' ? payload.expire : 7200;
        return {
          value: token,
          // 提前 5 分钟过期，避免边界上刚好失效。
          expiresAt: Date.now() + Math.max(60, expireSec - 300) * 1000,
        };
      } catch (error) {
        lastError = error;
        if (!this.isRetryable(error) || attempt >= this.retries) break;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new LarkApiError(`飞书 tenant_access_token 获取失败: ${errorMessage(lastError)}`);
  }

  /**
   * 调飞书 OpenAPI。成功返回解析后的 JSON（已确认 code === 0）；
   * `raw: true` 时返回 Response，调用方自行处理二进制。
   */
  async request<T = unknown>(options: LarkRequestOptions & { raw: true }): Promise<Response>;
  async request<T = unknown>(options: LarkRequestOptions & { raw?: false }): Promise<T>;
  async request<T = unknown>(options: LarkRequestOptions): Promise<T | Response>;
  async request<T = unknown>(options: LarkRequestOptions): Promise<T | Response> {
    const url = this.buildUrl(options.path, options.query);
    const attempts = (options.retries ?? this.retries) + 1;
    let forceRefreshToken = false;
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        const retryAfter =
          lastError instanceof LarkApiError ? lastError.opts.retryAfterMs : undefined;
        await sleep(this.backoffMs(attempt, retryAfter));
      }
      const startedAt = Date.now();
      try {
        const headers: Record<string, string> = {
          'user-agent': 'larkfaas/0.1 (+https://github.com/earendil-works/pi)',
          ...options.headers,
        };
        if (options.token) {
          headers.authorization = `Bearer ${options.token}`;
        } else if (options.auth !== false) {
          const token = await this.getTenantAccessToken(forceRefreshToken);
          headers.authorization = `Bearer ${token}`;
        }

        let body: string | FormData | undefined;
        if (options.form) {
          body = options.form;
        } else if (typeof options.json !== 'undefined') {
          headers['content-type'] = 'application/json; charset=utf-8';
          body = JSON.stringify(options.json);
        }

        const timeout = options.timeoutMs ?? this.timeoutMs;
        const response = await this.fetchImpl(url, {
          method: options.method,
          headers,
          body,
          signal: anySignal(options.signal, AbortSignal.timeout(timeout)),
        });

        this.logger.debug('lark api', {
          method: options.method,
          path: options.path,
          status: response.status,
          ms: Date.now() - startedAt,
        });

        if (options.raw) {
          if (!response.ok) {
            const text = await response.text();
            throw this.httpError(options, response, text);
          }
          return response;
        }

        const text = await response.text();
        const payload = parseJson(text);
        if (!response.ok) throw this.httpError(options, response, text, payload);
        if (!payload) {
          throw new LarkApiError(`飞书接口返回非 JSON: ${text.slice(0, 200)}`, {
            status: response.status,
            path: options.path,
            logId: response.headers.get('x-tt-logid') ?? undefined,
            requestId: response.headers.get('x-request-id') ?? undefined,
          });
        }
        if (typeof payload.code === 'number' && payload.code !== 0) {
          throw new LarkApiError(`飞书接口错误 ${payload.code}: ${payload.msg ?? ''}`, {
            code: payload.code,
            status: response.status,
            path: options.path,
            logId: headerValue(payload, 'log_id') ?? response.headers.get('x-tt-logid') ?? undefined,
            requestId:
              response.headers.get('x-request-id') ??
              response.headers.get('x-tt-request-id') ??
              undefined,
          });
        }
        return payload as T;
      } catch (error) {
        lastError = error;
        if (
          error instanceof LarkApiError &&
          typeof error.code === 'number' &&
          TOKEN_INVALID_CODES.has(error.code) &&
          // 用户 token 失效时不要误逐机器人 tenant token 并用同一用户 token 重试。
          !options.token &&
          options.auth !== false &&
          !forceRefreshToken
        ) {
          forceRefreshToken = true;
          this.invalidateToken();
          // 刷新 token 也算一次尝试，但不消耗退避时间。
          if (attempt + 1 < attempts) continue;
        }
        if (!this.isRetryable(error) || attempt + 1 >= attempts) break;
        this.logger.debug('lark api retry', {
          method: options.method,
          path: options.path,
          attempt: attempt + 1,
          error: errorMessage(error),
        });
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new LarkApiError(`飞书接口调用失败: ${errorMessage(lastError)}`, { path: options.path });
  }

  private httpError(
    options: LarkRequestOptions,
    response: Response,
    text: string,
    payload?: Record<string, unknown> | undefined,
  ): LarkApiError {
    const code = typeof payload?.code === 'number' ? payload.code : undefined;
    const msg =
      (typeof payload?.msg === 'string' && payload.msg) || text.slice(0, 300) || response.statusText;
    const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
    return new LarkApiError(`飞书接口 HTTP ${response.status} ${msg}`, {
      code,
      status: response.status,
      path: options.path,
      logId: (payload && headerValue(payload, 'log_id')) ?? response.headers.get('x-tt-logid') ?? undefined,
      requestId: response.headers.get('x-request-id') ?? response.headers.get('x-tt-request-id') ?? undefined,
      retryAfterMs: retryAfter,
    });
  }

  private isRetryable(error: unknown): boolean {
    if (!(error instanceof LarkApiError)) {
      // 网络错误、DNS、连接重置等都重试；调用方主动 abort 不重试。
      if (error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message))) {
        return false;
      }
      return true;
    }
    if (typeof error.code === 'number' && RETRYABLE_CODES.has(error.code)) return true;
    if (error.status === 429 || (typeof error.status === 'number' && error.status >= 500)) return true;
    return false;
  }

  private backoffMs(attempt: number, retryAfterMs?: number): number {
    if (retryAfterMs !== undefined) return Math.min(30_000, Math.max(0, retryAfterMs));
    return Math.min(8000, 500 * 2 ** Math.max(0, attempt - 1)) + Math.floor(Math.random() * 250);
  }

  private buildUrl(path: string, query?: LarkQuery): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.apiBase}${normalizedPath}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
          for (const item of value) url.searchParams.append(key, String(item));
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }
}

function parseJson(text: string): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function headerValue(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' ? value : undefined;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}
