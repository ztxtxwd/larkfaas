import type { OAuthConfig } from '../config.js';
import { errorMessage } from '../utils/async.js';
import type { Logger } from '../utils/log.js';
import {
  buildAppLink,
  getOAuthUserInfo,
  pollDeviceToken,
  refreshUserToken,
  requestDeviceAuthorization,
  type OAuthApp,
  type OAuthTokenSet,
} from './device.js';
import type { StoredUserToken, UserTokenStore } from './store.js';

export interface AuthorizationStart {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  /** 已包成飞书 AppLink，可直接作为卡片按钮 URL。 */
  appLink: string;
  expiresIn: number;
  /** true 表示复用了已存在的设备授权，不需要重复发卡片。 */
  reused: boolean;
}

export interface AuthorizationSuccess {
  /** 实际完成授权的用户 open_id；token 按这个 id 落库。 */
  openId: string;
  /** 发起这次授权的用户 open_id（可能是另一个人，比如群里点了登录卡片的人不同）。 */
  initiatorOpenId: string;
  /** openId 是否就是发起授权的人。false 时不能拿这次授权替发起人做事（如回源补图）。 */
  matched: boolean;
  name?: string;
  /** 是否成功写入 larkflare 数据库。false 时只在当前进程内存里有效。 */
  persisted: boolean;
}

export interface AuthorizationCallbacks {
  onSuccess?: (result: AuthorizationSuccess) => void | Promise<void>;
  onFailure?: (
    reason: 'expired' | 'denied' | 'error',
    error?: unknown,
  ) => void | Promise<void>;
}

export interface AuthorizationStatus {
  authorized: boolean;
  name?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
}

interface PendingAuth {
  initiatorOpenId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  appLink: string;
  expiresAt: number;
  intervalMs: number;
  callbacks: AuthorizationCallbacks;
}

/**
 * 多用户 OAuth：每个用户独立授权，token 按 open_id 存进 larkflare 数据库。
 *
 * 设备授权流程不需要公网回调；授权页通过 AppLink 在飞书侧边栏打开。
 * access token 快过期时自动用 refresh token 续期。
 */
export class UserOAuthService {
  private readonly app: OAuthApp;
  private readonly cache = new Map<string, StoredUserToken>();
  private readonly pending = new Map<string, PendingAuth>();
  /** 同一 openId 同时只允许一个在途 refresh，并发调用共享同一个 promise。 */
  private readonly refreshing = new Map<string, Promise<string | undefined>>();
  private closed = false;

  constructor(
    private readonly config: OAuthConfig,
    private readonly store: UserTokenStore,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    /** 测试注入；默认真实等待。 */
    private readonly delayFn: (ms: number) => Promise<void> = delay,
  ) {
    this.app = {
      appId: config.appId,
      appSecret: config.appSecret,
      domain: config.larkflareDomain,
      accountsDomain: config.accountsDomain,
    };
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  /** 发起或复用设备授权；授权完成后由后台轮询自动落库。 */
  async startAuthorization(
    initiatorOpenId: string,
    callbacks: AuthorizationCallbacks = {},
  ): Promise<AuthorizationStart> {
    if (!this.enabled) throw new Error('OAuth 未启用');
    const existing = this.pending.get(initiatorOpenId);
    if (existing && existing.expiresAt > Date.now()) {
      existing.callbacks = callbacks;
      return publicStart(existing, true);
    }

    const authorization = await requestDeviceAuthorization(
      this.app,
      this.config.scopes,
      this.fetchImpl,
    );
    const appLink = buildAppLink(authorization.verificationUriComplete, {
      mode: this.config.applinkMode,
      app: this.app,
    });
    const pending: PendingAuth = {
      initiatorOpenId,
      deviceCode: authorization.deviceCode,
      userCode: authorization.userCode,
      verificationUri: authorization.verificationUri,
      verificationUriComplete: authorization.verificationUriComplete,
      appLink,
      expiresAt: Date.now() + Math.min(authorization.expiresIn * 1000, this.config.deviceTimeoutMs),
      intervalMs: Math.max(5_000, authorization.interval * 1000),
      callbacks,
    };
    this.pending.set(initiatorOpenId, pending);
    this.logger.info('oauth authorization started', {
      openId: maskOpenId(initiatorOpenId),
      expiresIn: authorization.expiresIn,
    });
    void this.poll(pending);
    return publicStart(pending, false);
  }

  /**
   * 取用户 access token；过期时自动 refresh。
   * 没有授权、refresh 失效或存储异常时返回 undefined。
   */
  async getAccessToken(openId: string): Promise<string | undefined> {
    if (!this.enabled || !openId) return undefined;
    let token = this.cache.get(openId);
    if (!token) {
      try {
        token = await this.store.get(openId);
      } catch (error) {
        this.logger.warn('oauth token load failed', {
          openId: maskOpenId(openId),
          error: errorMessage(error),
        });
        return undefined;
      }
      if (token) this.cache.set(openId, token);
    }
    if (!token) return undefined;

    if (token.expiresAt - this.config.expirySkewMs > Date.now()) {
      return token.accessToken;
    }
    if (token.refreshExpiresAt > 0 && token.refreshExpiresAt <= Date.now()) {
      await this.removeTokenIfUnchanged(openId, token.refreshToken);
      return undefined;
    }

    const inFlight = this.refreshing.get(openId);
    if (inFlight) return inFlight;
    const refreshPromise = this.performRefresh(openId, token);
    this.refreshing.set(openId, refreshPromise);
    try {
      return await refreshPromise;
    } finally {
      if (this.refreshing.get(openId) === refreshPromise) {
        this.refreshing.delete(openId);
      }
    }
  }

  async status(openId: string): Promise<AuthorizationStatus> {
    const token = await this.loadForStatus(openId);
    if (!token) return { authorized: false };
    return {
      authorized: true,
      ...(token.name ? { name: token.name } : {}),
      expiresAt: token.expiresAt,
      refreshExpiresAt: token.refreshExpiresAt,
    };
  }

  /** 删除用户授权；返回之前是否存在。 */
  async logout(openId: string): Promise<boolean> {
    const pending = this.pending.get(openId);
    if (pending) this.pending.delete(openId);
    const cached = this.cache.get(openId);
    const stored = cached ?? (await this.store.get(openId).catch(() => undefined));
    await this.removeToken(openId);
    return Boolean(stored);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pending.clear();
    this.refreshing.clear();
    this.cache.clear();
    await this.store.close();
  }

  /** 这个 pending 是否仍是当前条目（同一对象）；被 logout/重发替换后旧轮询必须静默退出。 */
  private isCurrent(pending: PendingAuth): boolean {
    return this.pending.get(pending.initiatorOpenId) === pending;
  }

  private async poll(pending: PendingAuth): Promise<void> {
    while (!this.closed && Date.now() < pending.expiresAt) {
      await this.delayFn(pending.intervalMs);
      if (this.closed || !this.isCurrent(pending)) return;
      if (Date.now() >= pending.expiresAt) break;

      try {
        const result = await pollDeviceToken(
          this.app,
          pending.deviceCode,
          this.fetchImpl,
        );
        if (!this.isCurrent(pending)) return;
        if (result.status === 'pending') continue;
        if (result.status === 'slow_down') {
          pending.intervalMs += 5_000;
          continue;
        }
        if (result.status === 'expired') {
          await this.fail(pending, 'expired');
          return;
        }
        if (result.status === 'denied') {
          await this.fail(pending, 'denied');
          return;
        }

        const user = await getOAuthUserInfo(this.app, result.token.accessToken, this.fetchImpl);
        if (!this.isCurrent(pending)) return;
        const token = toStoredToken(user.openId, user.name, result.token);
        this.cache.set(token.openId, token);
        const persisted = await this.persist(token);
        if (!this.isCurrent(pending)) return;
        this.pending.delete(pending.initiatorOpenId);
        this.logger.info('oauth authorization succeeded', {
          initiator: maskOpenId(pending.initiatorOpenId),
          user: maskOpenId(user.openId),
          name: user.name ?? null,
          persisted,
          matched: user.openId === pending.initiatorOpenId,
          scope: result.token.scope ?? null,
        });
        await callSafely(
          () =>
            pending.callbacks.onSuccess?.({
              openId: user.openId,
              initiatorOpenId: pending.initiatorOpenId,
              matched: user.openId === pending.initiatorOpenId,
              ...(user.name ? { name: user.name } : {}),
              persisted,
            }),
          this.logger,
        );
        return;
      } catch (error) {
        if (!this.isCurrent(pending)) return;
        this.logger.warn('oauth authorization poll failed', {
          openId: maskOpenId(pending.initiatorOpenId),
          error: errorMessage(error),
        });
        pending.intervalMs = Math.min(15_000, pending.intervalMs + 2_000);
      }
    }

    if (this.isCurrent(pending)) {
      await this.fail(pending, 'expired');
    }
  }

  private async fail(
    pending: PendingAuth,
    reason: 'expired' | 'denied' | 'error',
  ): Promise<void> {
    if (!this.isCurrent(pending)) return;
    this.pending.delete(pending.initiatorOpenId);
    this.logger.info('oauth authorization failed', {
      openId: maskOpenId(pending.initiatorOpenId),
      reason,
    });
    await callSafely(
      () => pending.callbacks.onFailure?.(reason),
      this.logger,
    );
  }

  /**
   * 真正执行一次 refresh（由 getAccessToken 的单飞入口调用，同一时刻最多一个）。
   * refresh token 是一次性的：并发调用若各自发请求，失败方还会误删成功方刚轮换出的新 token。
   */
  private async performRefresh(
    openId: string,
    attempted: StoredUserToken,
  ): Promise<string | undefined> {
    let previous = attempted;
    const latest = this.cache.get(openId);
    if (latest && latest.refreshToken !== attempted.refreshToken) {
      // 期间已有更新的 token 落入缓存（刚刷新完或重新授权成功）：别再拿旧的去换。
      if (latest.expiresAt - this.config.expirySkewMs > Date.now()) {
        return latest.accessToken;
      }
      previous = latest;
    }
    try {
      const refreshed = await refreshUserToken(
        this.app,
        previous.refreshToken,
        this.fetchImpl,
      );
      // 写回前再核对：期间被 /logout 删除或被更新的 token（重新授权）取代时，
      // 不能把这次刷新结果写回缓存/存储——那会复活已注销的授权或覆盖新授权。
      const settled = this.cache.get(openId);
      if (!settled || settled.refreshToken !== previous.refreshToken) {
        if (
          settled &&
          settled.expiresAt - this.config.expirySkewMs > Date.now()
        ) {
          return settled.accessToken;
        }
        return undefined;
      }
      const updated = mergeRefreshed(openId, previous, refreshed);
      this.cache.set(openId, updated);
      await this.persist(updated);
      return updated.accessToken;
    } catch (error) {
      this.logger.warn('oauth token refresh failed', {
        openId: maskOpenId(openId),
        error: errorMessage(error),
      });
      await this.removeTokenIfUnchanged(openId, previous.refreshToken);
      return undefined;
    }
  }

  /**
   * 只删「仍是刚尝试过的那个 token」的那条；若期间已有更新的 token
   * （缓存或存储里 refresh token 已不一样），原样留着，绝不误删。
   */
  private async removeTokenIfUnchanged(
    openId: string,
    attemptedRefreshToken: string,
  ): Promise<void> {
    const cached = this.cache.get(openId);
    if (cached && cached.refreshToken !== attemptedRefreshToken) return;
    const stored = await this.store.get(openId).catch(() => undefined);
    if (stored && stored.refreshToken !== attemptedRefreshToken) {
      this.cache.set(openId, stored);
      return;
    }
    await this.removeToken(openId);
  }

  private async persist(token: StoredUserToken): Promise<boolean> {
    try {
      await this.store.put(token);
      return true;
    } catch (error) {
      this.logger.error('oauth token persist failed', {
        openId: maskOpenId(token.openId),
        error: errorMessage(error),
      });
      return false;
    }
  }

  private async loadForStatus(openId: string): Promise<StoredUserToken | undefined> {
    const cached = this.cache.get(openId);
    if (cached) return cached;
    const stored = await this.store.get(openId).catch(() => undefined);
    if (stored) this.cache.set(openId, stored);
    return stored;
  }

  private async removeToken(openId: string): Promise<void> {
    this.cache.delete(openId);
    await this.store.delete(openId).catch((error) => {
      this.logger.warn('oauth token delete failed', {
        openId: maskOpenId(openId),
        error: errorMessage(error),
      });
    });
  }
}

function publicStart(pending: PendingAuth, reused: boolean): AuthorizationStart {
  return {
    userCode: pending.userCode,
    verificationUri: pending.verificationUri,
    verificationUriComplete: pending.verificationUriComplete,
    appLink: pending.appLink,
    expiresIn: Math.max(0, Math.round((pending.expiresAt - Date.now()) / 1000)),
    reused,
  };
}

function toStoredToken(
  openId: string,
  name: string | undefined,
  token: OAuthTokenSet,
): StoredUserToken {
  const now = Date.now();
  return {
    openId,
    ...(name ? { name } : {}),
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    expiresAt: now + token.expiresIn * 1000,
    refreshExpiresAt: token.refreshTokenExpiresIn
      ? now + token.refreshTokenExpiresIn * 1000
      : now + 30 * 24 * 60 * 60 * 1000,
    ...(token.scope ? { scope: token.scope } : {}),
    updatedAt: now,
  };
}

function mergeRefreshed(
  openId: string,
  previous: StoredUserToken,
  refreshed: OAuthTokenSet,
): StoredUserToken {
  const now = Date.now();
  return {
    openId,
    ...(previous.name ? { name: previous.name } : {}),
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken || previous.refreshToken,
    expiresAt: now + refreshed.expiresIn * 1000,
    refreshExpiresAt: refreshed.refreshTokenExpiresIn
      ? now + refreshed.refreshTokenExpiresIn * 1000
      : previous.refreshExpiresAt,
    ...(refreshed.scope
      ? { scope: refreshed.scope }
      : previous.scope
        ? { scope: previous.scope }
        : {}),
    updatedAt: now,
  };
}

function maskOpenId(openId: string): string {
  return openId.length <= 8 ? openId : `${openId.slice(0, 4)}…${openId.slice(-4)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function callSafely(
  callback: () => void | Promise<void>,
  logger: Logger,
): Promise<void> {
  try {
    await callback();
  } catch (error) {
    logger.warn('oauth callback failed', { error: errorMessage(error) });
  }
}
