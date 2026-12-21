import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { CookieOptions } from 'hono/utils/cookie';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Config } from '../config.js';
import type { BotHandler } from '../bot/handler.js';
import type { SessionManager } from '../agent/manager.js';
import type { Lark } from '../lark/index.js';
import type { LinkService } from '../links/index.js';
import type { LangfuseTracer } from '../tracing/langfuse.js';
import type { UserOAuthService } from '../oauth/index.js';
import type { FileFileStore } from '../utils/file-store.js';
import type { ImageFileStore } from '../utils/image-store.js';
import { LarkEventVerifier, LarkSignatureError } from '../lark/events.js';
import { FeishuWebAuth, WEB_CALLBACK_PATH, type WebSession } from '../oauth/web.js';
import { errorMessage, TtlSet } from '../utils/async.js';
import { Logger } from '../utils/log.js';
import { renderHomePage } from './home.js';

/** 自定义首页渲染器；返回 Response。 */
export type WebHomePage = (context: WebHomeContext) => Response | Promise<Response>;

export interface WebHomeContext {
  c: Context;
  config: Config;
  logger: Logger;
  webAuth: FeishuWebAuth;
  sessions: SessionManager;
  handler: BotHandler;
  readSession(c: Context): WebSession | undefined;
  lark?: Lark;
  images?: ImageFileStore;
  files?: FileFileStore;
  links?: LinkService;
  tracer?: LangfuseTracer;
  oauth?: UserOAuthService;
}

export interface WebServerOptions {
  /** 内置首页：true 默认；false 关闭（可由 configureWeb 自己注册 GET /）；函数自定义渲染。 */
  home?: boolean | WebHomePage;
  /** 内置 OAuth 登录路由：false 关闭，由 configureWeb 接管。 */
  auth?: boolean;
}

/** 扩展网页应用路由时拿到的上下文。 */
export interface WebAppContext {
  config: Config;
  logger: Logger;
  webAuth: FeishuWebAuth;
  /** 读取当前请求的登录用户；未登录返回 undefined。 */
  readSession(c: Context): WebSession | undefined;
  sessions: SessionManager;
  handler: BotHandler;
  lark?: Lark;
  images?: ImageFileStore;
  files?: FileFileStore;
  links?: LinkService;
  tracer?: LangfuseTracer;
  oauth?: UserOAuthService;
  /** 复用内置 webhook 的验签 + 去重 + 同步/异步分发（可在自定义路径挂载）。 */
  handleWebhook(c: Context): Promise<Response>;
}

/**
 * 注册自己的网页应用路由。
 *
 * 在模板内置路由之后、404 兜底之前调用；可以直接使用 `app.get/post/...`
 * 添加页面或 API，通过 `context.readSession(c)` 判断登录状态。
 */
export type ConfigureWeb = (app: Hono, context: WebAppContext) => void;

export interface AppServerOptions {
  config: Config;
  verifier: LarkEventVerifier;
  handler: BotHandler;
  sessions: SessionManager;
  logger: Logger;
  modelDisplay: string;
  /** 可选：注入给网页应用的业务依赖（旧的调用方可以不传）。 */
  lark?: Lark;
  images?: ImageFileStore;
  files?: FileFileStore;
  links?: LinkService;
  tracer?: LangfuseTracer;
  oauth?: UserOAuthService;
  /** 覆盖内置首页/OAuth 登录路由。 */
  web?: WebServerOptions;
  /** 可选：追加网页应用页面/API。 */
  configureWeb?: ConfigureWeb;
}

export interface AppServer {
  server: Server;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const JSAPI_BODY_BYTES = 16 * 1024;
const SESSION_COOKIE = 'larkfaas_session';
const STATE_COOKIE = 'larkfaas_oauth_state';
const LOGIN_PATH = '/auth/feishu/login';
const JSAPI_PATH = '/api/auth/feishu/jsapi';
const ME_PATH = '/api/auth/me';
const LOGOUT_PATH = '/api/auth/logout';
const H5_SDK_VERSION = '1.5.30';

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: '你取消了飞书授权。',
  oauth_error: '飞书授权失败，请重试。',
  state_mismatch: '登录会话已失效，请重新发起登录。',
  missing_code: '飞书没有返回授权码，请重试。',
  exchange_failed: '换取飞书用户身份失败，请稍后重试。',
};

/**
 * 进程常驻，入口是一个普通 HTTP 服务（路由由 Hono 接管）：
 * - POST <LARK_WEBHOOK_PATH>：飞书事件订阅；
 * - GET /healthz：健康检查；
 * - GET /：首页（飞书端内自动登录 / 浏览器 OAuth 登录）；
 * - /auth/feishu/*、/api/auth/*：网页登录与当前用户接口。
 *
 * 飞书要求 3 秒内响应，所以 webhook 验签/去重后立刻 200，
 * 业务处理放到 setImmediate 里异步执行。
 */
export function createAppServer(options: AppServerOptions): AppServer {
  const { config, sessions, logger } = options;
  // 去重窗口必须覆盖签名有效窗口（LARK_EVENT_MAX_AGE_SEC 最大可配到 86400s）：
  // 窗口内重放的签名能通过验签，靠去重拦截；固定 10 分钟会在长窗配置下漏放。
  const signatureWindowMs =
    config.lark.securityMaxAgeSec > 0 ? config.lark.securityMaxAgeSec * 1000 + 60_000 : 0;
  const dedupe = new TtlSet<string>(Math.max(10 * 60 * 1000, signatureWindowMs), 20_000);
  const startedAt = Date.now();

  // 网页登录复用 OAuth 客户端的 appId/appSecret，但不需要 larkflare 数据库。
  const webAuth = new FeishuWebAuth({
    appId: config.oauth.appId,
    appSecret: config.oauth.appSecret,
    domain: config.lark.domain,
    accountsDomain: config.oauth.accountsDomain,
    ...(config.lark.publicUrl ? { publicUrl: config.lark.publicUrl } : {}),
    scopes: config.oauth.webScopes,
    sessionTtlMs: config.oauth.webSessionTtlMs,
    logger,
  });
  const jssdkUrl = h5SdkUrl(config.lark.domain);

  const app = new Hono();

  app.use('*', async (c, next) => {
    const started = Date.now();
    await next();
    logger.debug('http', {
      method: c.req.method,
      path: requestPath(c),
      status: c.res.status,
      ms: Date.now() - started,
    });
  });

  app.onError((error, c) => {
    logger.error('http handler crashed', {
      method: c.req.method,
      path: requestPath(c),
      error: errorMessage(error),
    });
    return json(c, 500, { code: 500, msg: 'internal error' });
  });

  const health = (c: Context): Response =>
    json(c, 200, {
      ok: true,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      sessions: sessions.stats(),
      model: options.modelDisplay,
    });

  app.get('/healthz', health);
  app.get('/health', health);

  const webOptions =
    options.web ?? (config.web as WebServerOptions | undefined) ?? {};
  const homeOption = webOptions.home ?? true;
  const authEnabled = webOptions.auth ?? true;
  const webContext: WebHomeContext = {
    c: undefined as never,
    config,
    logger,
    webAuth,
    sessions,
    handler: options.handler,
    readSession: (c) => readSession(c, webAuth),
    ...(options.lark ? { lark: options.lark } : {}),
    ...(options.images ? { images: options.images } : {}),
    ...(options.files ? { files: options.files } : {}),
    ...(options.links ? { links: options.links } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
  };

  if (homeOption !== false) {
    app.get('/', async (c) => {
      if (typeof homeOption === 'function') {
        return homeOption({ ...webContext, c });
      }
      const session = readSession(c, webAuth);
      const errorCode = c.req.query('auth_error');
      const error = errorCode ? AUTH_ERROR_MESSAGES[errorCode] : undefined;
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
      c.header('referrer-policy', 'same-origin');
      // 只限制被任意站点 iframe；不限制脚本，避免影响 JSSDK 动态加载。
      c.header(
        'content-security-policy',
        "frame-ancestors 'self' https://*.feishu.cn https://feishu.cn https://*.larksuite.com https://larksuite.com https://*.feishu.net",
      );
      return c.html(
        renderHomePage({
          appId: config.oauth.appId,
          jssdkUrl,
          authenticated: Boolean(session),
          ...(session ? { user: session.user } : {}),
          ...(error ? { error } : {}),
          autoLogin: !session && !error,
          paths: {
            jsapi: JSAPI_PATH,
            login: LOGIN_PATH,
            logout: LOGOUT_PATH,
            home: '/',
          },
        }),
      );
    });
  }

  if (authEnabled) {
  app.get(LOGIN_PATH, (c) => {
    const redirectUri = webAuth.callbackUrl(requestOrigin(c, config.lark.publicUrl));
    const state = webAuth.createState(redirectUri);
    setCookie(c, STATE_COOKIE, state, cookieOptions(c, 600, config.lark.publicUrl));
    // 重定向地址必须与飞书后台「重定向 URL」逐字符一致，出错时这行日志最有用。
    logger.info('web login started', { redirectUri });
    return c.redirect(webAuth.authorizeUrl(redirectUri, state), 302);
  });

  app.get(WEB_CALLBACK_PATH, async (c) => {
    const queryState = c.req.query('state');
    const cookieState = getCookie(c, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: '/' });
    if (!queryState || !cookieState || queryState !== cookieState) {
      logger.warn('web login rejected', { reason: 'state mismatch' });
      return authError(c, 'state_mismatch');
    }
    const redirectUri = webAuth.consumeState(queryState);
    if (!redirectUri) {
      logger.warn('web login rejected', { reason: 'state expired' });
      return authError(c, 'state_mismatch');
    }

    const oauthError = c.req.query('error');
    if (oauthError) {
      logger.info('web login denied', { error: oauthError });
      return authError(
        c,
        oauthError === 'access_denied' ? 'access_denied' : 'oauth_error',
      );
    }
    const code = c.req.query('code');
    if (!code) {
      logger.warn('web login rejected', { reason: 'missing code' });
      return authError(c, 'missing_code');
    }

    try {
      const user = await webAuth.completeLogin(code, redirectUri);
      const { id } = webAuth.createSession(user);
      setCookie(
        c,
        SESSION_COOKIE,
        id,
        cookieOptions(c, webAuth.sessionMaxAgeSec, config.lark.publicUrl),
      );
      logger.info('web login succeeded', {
        method: 'oauth',
        openId: maskOpenId(user.openId),
      });
      return c.redirect('/', 302);
    } catch (error) {
      logger.warn('web login failed', {
        method: 'oauth',
        error: errorMessage(error),
      });
      return authError(c, 'exchange_failed');
    }
  });

  app.post(
    JSAPI_PATH,
    bodyLimit({
      maxSize: JSAPI_BODY_BYTES,
      onError: (c) => json(c, 413, { ok: false, message: '请求体过大' }),
    }),
    async (c) => {
      if (!sameOriginFetch(c)) {
        return json(c, 403, { ok: false, message: 'forbidden' });
      }
      let payload: unknown;
      try {
        payload = await c.req.json();
      } catch {
        return json(c, 400, { ok: false, message: '请求体不是合法 JSON' });
      }
      const code = readLoginCode(payload);
      if (!code) {
        return json(c, 400, { ok: false, message: '缺少飞书授权码' });
      }
      try {
        const user = await webAuth.completeLogin(code);
        const { id } = webAuth.createSession(user);
        setCookie(
          c,
          SESSION_COOKIE,
          id,
          cookieOptions(c, webAuth.sessionMaxAgeSec, config.lark.publicUrl),
        );
        logger.info('web login succeeded', {
          method: 'jsapi',
          openId: maskOpenId(user.openId),
        });
        return json(c, 200, { ok: true, user });
      } catch (error) {
        logger.warn('web login failed', {
          method: 'jsapi',
          error: errorMessage(error),
        });
        return json(c, 502, { ok: false, message: '飞书登录失败，请重试' });
      }
    },
  );

  app.get(ME_PATH, (c) => {
    const session = readSession(c, webAuth);
    return json(
      c,
      200,
      session ? { authenticated: true, user: session.user } : { authenticated: false },
    );
  });

  app.post(LOGOUT_PATH, (c) => {
    const id = getCookie(c, SESSION_COOKIE);
    if (id) webAuth.destroySession(id);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return json(c, 200, { ok: true });
  });
  }

  const webhookDeps: WebhookDependencies = {
    verifier: options.verifier,
    handler: options.handler,
    logger,
  };
  const webhookPaths =
    config.lark.webhookPaths && config.lark.webhookPaths.length > 0
      ? config.lark.webhookPaths
      : [config.lark.webhookPath];
  for (const webhookPath of webhookPaths) {
    app.post(
      webhookPath,
      bodyLimit({
        maxSize: MAX_BODY_BYTES,
        onError: (c) => json(c, 413, { code: 413, msg: 'request body too large' }),
      }),
      (c) => handleWebhook(c, webhookDeps, dedupe),
    );
    app.on(
      ['GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
      webhookPath,
      (c) => {
        c.header('allow', 'POST');
        return json(c, 405, { code: 405, msg: 'method not allowed' });
      },
    );
  }

  app.notFound((c) => json(c, 404, { code: 404, msg: 'not found' }));

  // 业务侧扩展路由放在内置路由之后、404 之前；不会影响 /webhook 和登录接口。
  options.configureWeb?.(app, {
    config,
    logger,
    webAuth,
    readSession: (c) => readSession(c, webAuth),
    sessions,
    handler: options.handler,
    ...(options.lark ? { lark: options.lark } : {}),
    ...(options.images ? { images: options.images } : {}),
    ...(options.files ? { files: options.files } : {}),
    ...(options.links ? { links: options.links } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
    handleWebhook: (c) => handleWebhook(c, webhookDeps, dedupe),
  });

  // Hono 只负责路由，HTTP server 的监听/超时/关闭仍由 app.ts 控制。
  const server = createServer(getRequestListener(app.fetch));
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 65_000;
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

export interface WebhookDependencies {
  verifier: LarkEventVerifier;
  handler: BotHandler;
  logger: Logger;
}

/** 创建一个绑定验签/去重状态的 webhook handler，便于在自定义路径复用。 */
export function createWebhookHandler(
  options: WebhookDependencies,
  dedupe?: TtlSet<string>,
): (c: Context) => Promise<Response> {
  const store = dedupe ?? new TtlSet<string>(10 * 60 * 1000, 20_000);
  return (c) => handleWebhook(c, options, store);
}

export async function handleWebhook(
  c: Context,
  options: WebhookDependencies,
  dedupe: TtlSet<string>,
): Promise<Response> {
  const { verifier, handler, logger } = options;

  let raw: Buffer;
  try {
    raw = Buffer.from(await c.req.arrayBuffer());
  } catch (error) {
    logger.warn('webhook body read failed', { error: errorMessage(error) });
    return json(c, 400, { code: 400, msg: 'invalid request body' });
  }
  if (raw.length > MAX_BODY_BYTES) {
    return json(c, 413, { code: 413, msg: 'request body too large' });
  }

  let verified;
  try {
    verified = verifier.verify(raw, c.req.header());
  } catch (error) {
    const isSignature = error instanceof LarkSignatureError;
    logger.warn('webhook rejected', {
      reason: errorMessage(error),
      signature: isSignature,
    });
    return json(c, isSignature ? 401 : 400, {
      code: isSignature ? 401 : 400,
      msg: 'invalid request',
    });
  }

  if (verified.kind === 'challenge') {
    logger.info('webhook challenge verified');
    return json(c, 200, { challenge: verified.challenge });
  }

  const payload = verified.payload;
  const eventId = verified.eventId;
  const eventType = verified.eventType;

  // 卡片回调等同步事件：在当前 HTTP 请求内执行并直接返回响应体，不进异步 ACK/去重。
  const syncHandler = handler as Partial<Pick<BotHandler, 'handleSyncEvent'>>;
  if (typeof syncHandler.handleSyncEvent === 'function') {
    const sync = await syncHandler.handleSyncEvent(payload);
    if (sync.handled) {
      logger.info('sync event handled', {
        eventId: eventId ?? null,
        eventType: eventType ?? null,
      });
      return respondSyncResult(c, sync.result);
    }
  }

  const messageId = readMessageId(payload);
  const eventKey = eventId
    ? `event:${eventId}`
    : `body:${createHash('sha256').update(raw).digest('hex')}`;

  if (!dedupe.add(eventKey)) {
    logger.debug('duplicate event ignored', { eventId });
    return json(c, 200, { code: 0 });
  }
  if (messageId && !dedupe.add(`message:${messageId}`)) {
    logger.debug('duplicate message ignored', { messageId });
    return json(c, 200, { code: 0 });
  }

  // 先 ACK，再处理。处理期间进程常驻；不要 await handler。
  setImmediate(() => {
    void handler.onEvent(payload).catch((error) => {
      logger.error('event processing failed', {
        eventId,
        eventType,
        error: errorMessage(error),
      });
    });
  });
  logger.info('event accepted', {
    eventId,
    eventType,
    messageId: messageId ?? null,
  });
  return json(c, 200, { code: 0 });
}

function respondSyncResult(c: Context, result: unknown): Response {
  if (result instanceof Response) return result;
  if (result === undefined || result === null) return json(c, 200, {});
  if (typeof result === 'string') {
    c.header('cache-control', 'no-store');
    return c.text(result, 200);
  }
  if (typeof result === 'object') {
    c.header('cache-control', 'no-store');
    return c.json(result as Record<string, unknown>, 200);
  }
  return json(c, 200, { data: result });
}

function readMessageId(payload: Record<string, unknown>): string | undefined {
  const event = payload.event;
  if (!event || typeof event !== 'object') return undefined;
  const message = (event as { message?: unknown }).message;
  if (!message || typeof message !== 'object') return undefined;
  const id = (message as { message_id?: unknown }).message_id;
  return typeof id === 'string' ? id : undefined;
}

function readLoginCode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const code = (payload as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 && code.length <= 4096
    ? code
    : undefined;
}

function readSession(c: Context, webAuth: FeishuWebAuth): WebSession | undefined {
  const id = getCookie(c, SESSION_COOKIE);
  return id ? webAuth.getSession(id) : undefined;
}

/** 防登录 CSRF：浏览器标记为跨站时拒绝提交端内授权码。 */
function sameOriginFetch(c: Context): boolean {
  const site = c.req.header('sec-fetch-site');
  return !site || site === 'same-origin' || site === 'none';
}

function authError(c: Context, code: string): Response {
  return c.redirect(`/?auth_error=${encodeURIComponent(code)}`, 302);
}

function cookieOptions(
  c: Context,
  maxAge: number,
  publicUrl?: string,
): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge,
    secure: isSecureRequest(c, publicUrl),
  };
}

function isSecureRequest(c: Context, publicUrl?: string): boolean {
  if (publicUrl?.startsWith('https://')) return true;
  const forwarded = firstHeader(c.req.header('x-forwarded-proto'));
  if (forwarded) return forwarded.toLowerCase() === 'https';
  return new URL(c.req.url).protocol === 'https:';
}

/** 对外 origin：优先 LARK_PUBLIC_URL；否则信任反向代理的 X-Forwarded-* / Host。 */
function requestOrigin(c: Context, publicUrl?: string): string {
  if (publicUrl) return publicUrl;
  const url = new URL(c.req.url);
  const forwardedProto = firstHeader(c.req.header('x-forwarded-proto'))?.toLowerCase();
  const proto =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : url.protocol.replace(/:$/, '');
  const candidate =
    firstHeader(c.req.header('x-forwarded-host')) ?? c.req.header('host') ?? url.host;
  const host = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d+)?$/i.test(candidate)
    ? candidate
    : url.host;
  return `${proto}://${host}`;
}

function firstHeader(value: string | undefined): string | undefined {
  return value?.split(',')[0]?.trim() || undefined;
}

function requestPath(c: Context): string {
  try {
    return new URL(c.req.url).pathname;
  } catch {
    return c.req.path;
  }
}

function maskOpenId(openId: string): string {
  return openId.length <= 8 ? openId : `${openId.slice(0, 4)}…${openId.slice(-4)}`;
}

/** 端内 JSAPI 脚本；国内版和国际版用不同的 CDN。 */
function h5SdkUrl(domain: string): string {
  const host = /larksuite/i.test(domain)
    ? 'lf-scm-us.feishucdn.com'
    : 'lf-scm-cn.feishucdn.com';
  return `https://${host}/lark/op/h5-js-sdk-${H5_SDK_VERSION}.js`;
}

function json(
  c: Context,
  status: ContentfulStatusCode,
  body: Record<string, unknown>,
): Response {
  c.header('cache-control', 'no-store');
  return c.json(body, status);
}
