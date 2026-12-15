import { randomBytes } from 'node:crypto';
import type { Logger } from '../utils/log.js';
import {
  exchangeAuthorizationCode,
  getOAuthUserInfo,
  type OAuthApp,
} from './device.js';

/** 浏览器 OAuth 回调路径；端内 JSAPI 与首页也共用这个会话。 */
export const WEB_CALLBACK_PATH = '/auth/feishu/callback';

export interface WebAuthUser {
  openId: string;
  name?: string;
  avatarUrl?: string;
}

export interface WebSession {
  user: WebAuthUser;
  createdAt: number;
  expiresAt: number;
}

export interface FeishuWebAuthOptions {
  appId: string;
  appSecret: string;
  /** OpenAPI 域名，用于 token / user_info。 */
  domain: string;
  /** 授权页域名（accounts.feishu.cn / accounts.larksuite.com）。 */
  accountsDomain: string;
  /** 对外根地址；配置后回调地址固定用它，不再依赖请求头。 */
  publicUrl?: string;
  /** 浏览器 OAuth 申请的 scope；空数组表示只获取用户身份。 */
  scopes?: string[];
  /** 首页登录会话有效期。 */
  sessionTtlMs?: number;
  logger: Logger;
  fetchImpl?: typeof fetch;
  /** 测试注入。 */
  now?: () => number;
}

interface PendingState {
  redirectUri: string;
  expiresAt: number;
}

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_STATES = 5_000;
const MAX_SESSIONS = 5_000;
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 网页首页的飞书登录。
 *
 * - 飞书客户端内：前端走 JSAPI（requestAccess / requestAuthCode）拿 code；
 * - 浏览器：跳转授权页，回调 code；
 * - 两条路都在服务端用 code 换 user_access_token，再读 user_info。
 *
 * 会话只保存用户身份（open_id / 名字 / 头像），user_access_token 用完即弃。
 * 会话在进程内存里，和机器人会话一样要求单实例部署。
 */
export class FeishuWebAuth {
  private readonly app: OAuthApp;
  private readonly scopes: string[];
  private readonly publicUrl?: string;
  private readonly sessionTtlMs: number;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sessions = new Map<string, WebSession>();
  private readonly states = new Map<string, PendingState>();
  private lastSweep = 0;

  constructor(options: FeishuWebAuthOptions) {
    this.app = {
      appId: options.appId,
      appSecret: options.appSecret,
      domain: options.domain,
      accountsDomain: options.accountsDomain,
    };
    this.scopes = [...(options.scopes ?? [])];
    this.publicUrl = options.publicUrl?.replace(/\/+$/, '');
    this.sessionTtlMs = Math.max(1_000, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS);
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** 浏览器授权链接；scope 为空时只申请登录身份。 */
  authorizeUrl(redirectUri: string, state: string): string {
    const url = new URL(`${this.app.accountsDomain}/open-apis/authen/v1/authorize`);
    url.searchParams.set('client_id', this.app.appId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    if (this.scopes.length > 0) url.searchParams.set('scope', this.scopes.join(' '));
    return url.toString();
  }

  /** 回调地址：优先 LARK_PUBLIC_URL，否则用本次请求的 origin。 */
  callbackUrl(origin: string): string {
    const base = (this.publicUrl ?? origin).replace(/\/+$/, '');
    return `${base}${WEB_CALLBACK_PATH}`;
  }

  /** 生成一次性 OAuth state，并记住当时的 redirect_uri（换 token 时必须原样带回）。 */
  createState(redirectUri: string): string {
    this.sweep();
    if (this.states.size >= MAX_STATES) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.states.delete(oldest);
    }
    const state = randomToken();
    this.states.set(state, {
      redirectUri,
      expiresAt: this.now() + STATE_TTL_MS,
    });
    return state;
  }

  consumeState(state: string): string | undefined {
    this.sweep();
    const pending = this.states.get(state);
    if (!pending) return undefined;
    this.states.delete(state);
    if (pending.expiresAt <= this.now()) return undefined;
    return pending.redirectUri;
  }

  /**
   * code 换用户身份。浏览器回调传 redirectUri；端内 JSAPI 不传。
   * 失败只抛错，日志里不要记录 code 或 token。
   */
  async completeLogin(code: string, redirectUri?: string): Promise<WebAuthUser> {
    const token = await exchangeAuthorizationCode(this.app, code, {
      ...(redirectUri ? { redirectUri } : {}),
      fetchImpl: this.fetchImpl,
    });
    const user = await getOAuthUserInfo(this.app, token.accessToken, this.fetchImpl);
    this.logger.debug('web login user resolved', {
      openId: maskOpenId(user.openId),
      hasAvatar: Boolean(user.avatarUrl),
    });
    return {
      openId: user.openId,
      ...(user.name ? { name: user.name } : {}),
      ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
    };
  }

  createSession(user: WebAuthUser): { id: string; session: WebSession } {
    this.sweep();
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    const id = randomToken();
    const createdAt = this.now();
    const session: WebSession = {
      user,
      createdAt,
      expiresAt: createdAt + this.sessionTtlMs,
    };
    this.sessions.set(id, session);
    return { id, session };
  }

  getSession(id: string): WebSession | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    return session;
  }

  destroySession(id: string): void {
    this.sessions.delete(id);
  }

  get sessionMaxAgeSec(): number {
    return Math.max(1, Math.floor(this.sessionTtlMs / 1000));
  }

  /** 定期清理过期 state / session；被高频调用时最多每分钟扫一次。 */
  private sweep(): void {
    const now = this.now();
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    for (const [state, pending] of this.states) {
      if (pending.expiresAt <= now) this.states.delete(state);
    }
  }
}

function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

function maskOpenId(openId: string): string {
  return openId.length <= 8 ? openId : `${openId.slice(0, 4)}…${openId.slice(-4)}`;
}
