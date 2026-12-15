import type { AddressInfo } from 'node:net';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { applyResolvedModelContext, loadConfig, type Config } from './config.js';
import { AudioTranscriber } from './utils/audio.js';
import { FileFileStore } from './utils/file-store.js';
import { ImageFileStore } from './utils/image-store.js';
import { Logger } from './utils/log.js';
import { Lark } from './lark/index.js';
import { LarkEventVerifier } from './lark/events.js';
import { LinkService } from './links/index.js';
import { createAgentModel } from './agent/model.js';
import { SessionManager } from './agent/manager.js';
import type { SessionToolsFactory } from './agent/session.js';
import { BotHandler } from './bot/handler.js';
import { createAppServer, type AppServer, type ConfigureWeb } from './http/server.js';
import { LarkflareTokenStore, UserOAuthService } from './oauth/index.js';
import { LangfuseTracer } from './tracing/langfuse.js';
import { errorMessage } from './utils/async.js';

/**
 * 应用装配层：把 env → 飞书客户端 → 模型 → 会话 → HTTP 服务的接线收在一处。
 *
 * 仓库入口 `src/main.ts` 与用户工程都调用它；业务工程只需要提供自己的
 * systemPromptExtra / 工具 / 路由，不需要复制启动逻辑。
 */
export interface ExtraToolsContext {
  config: Config;
  logger: Logger;
  env: NodeJS.ProcessEnv;
}

export type ExtraToolsOption =
  | AgentTool<any>[]
  | ((context: ExtraToolsContext) => AgentTool<any>[]);

export interface StartLarkBotOptions {
  /** 环境变量来源，默认 process.env。测试/示例可以传一个隔离的 env。 */
  env?: NodeJS.ProcessEnv;
  /** 日志里的应用名，也是启动日志前缀。默认 larkfaas。 */
  appName?: string;
  /** 覆盖机器人显示名；默认 LARK_BOT_NAME 或 /bot/v3/info 的 app_name。 */
  botName?: string;
  /** 追加到系统提示末尾的示例/业务规则。 */
  systemPromptExtra?: string;
  /** 示例或业务侧追加的自定义 agent 工具（静态数组或按 config/env 构建的工厂）。 */
  extraTools?: ExtraToolsOption;
  /** 按会话创建的自定义 agent 工具；工厂会拿到该会话的 transcript 读取器。 */
  sessionTools?: SessionToolsFactory;
  /** 追加网页应用页面/API 或覆盖默认行为。 */
  configureWeb?: ConfigureWeb;
  /** 覆盖监听端口；默认 PORT。传 0 让系统分配（测试/示例常用）。 */
  port?: number;
  /** 覆盖监听地址；默认 HOST。 */
  host?: string;
  logger?: Logger;
}

export interface RunningLarkBot {
  config: Config;
  logger: Logger;
  lark: Lark;
  images: ImageFileStore;
  files: FileFileStore;
  links?: LinkService;
  sessions: SessionManager;
  handler: BotHandler;
  oauth: UserOAuthService;
  tracer: LangfuseTracer;
  app: AppServer;
  modelDisplay: string;
  botName: string;
  /** 实际监听端口（port=0 时是系统分配的端口）。 */
  port: number;
  close(): Promise<void>;
}

export async function startLarkBot(options: StartLarkBotOptions = {}): Promise<RunningLarkBot> {
  const env = options.env ?? process.env;
  const config = loadConfig(env);
  const appName = options.appName?.trim() || 'larkfaas';
  const logger = options.logger ?? new Logger(config.lark.logLevel, { app: appName });

  // 追踪是旁路：未配置 key 时 enabled=false，所有埋点自动跳过，不影响主流程。
  const tracer = new LangfuseTracer({ config: config.langfuse, logger, serviceName: appName });
  if (tracer.enabled) {
    logger.info('langfuse tracing enabled', {
      host: config.langfuse.host,
      environment: config.langfuse.environment ?? null,
      release: config.langfuse.release ?? null,
    });
  }

  if (options.systemPromptExtra !== undefined) {
    config.lark.systemPromptExtra = options.systemPromptExtra;
  }
  if (options.botName) config.lark.botName = options.botName;

  const lark = new Lark({
    appId: config.lark.appId,
    appSecret: config.lark.appSecret,
    domain: config.lark.domain,
    logger,
  });

  // 启动时拿一次机器人身份；失败不阻塞启动（可能是权限/网络问题，后续 @ 判断会降级）。
  const botInfo = await lark.bot.getInfo();
  const botName = config.lark.botName ?? botInfo?.appName ?? '飞书助手';
  const botOpenId = botInfo?.openId;

  const { models, model, display } = createAgentModel(config.model, logger);
  // 让后续逻辑（图片输入判断、上下文预算）使用最终模型的真实能力。
  config.model.contextWindow = model.contextWindow;
  config.model.maxTokens = model.maxTokens;
  config.model.reasoning = model.reasoning;
  config.model.input = [...model.input];
  applyResolvedModelContext(config, model.contextWindow, env);

  // 入站消息、历史工具、lark_read_image 共用同一个图片临时文件仓库。
  const images = new ImageFileStore({
    dir: config.lark.imageDir,
    maxDimension: config.lark.imageMaxDimension,
    jpegQuality: config.lark.imageJpegQuality,
    targetBytes: config.lark.imageTargetBytes,
    maxDownloadBytes: config.lark.maxImageBytes,
    ttlMs: config.lark.imageTtlMs,
    logger,
  });

  // 入站消息、历史工具、lark_read_file 共用同一个文件临时仓库。
  // 文件内容在上下文里只保留前 LARK_FILE_PREVIEW_CHARS 个字符，完整文件落盘按需读取。
  const files = new FileFileStore({
    dir: config.lark.fileDir,
    previewChars: config.lark.filePreviewChars,
    maxDownloadBytes: config.lark.maxFileBytes,
    ttlMs: config.lark.fileTtlMs,
    logger,
  });

  // 消息里的普通链接和飞书云文档预读；关闭时不注册 lark_read_url。
  const links = config.links.enabled
    ? new LinkService({ http: lark.http, config: config.links, logger, images })
    : undefined;

  // 语音转写：没有 STT_API_KEY 时 enabled=false，handler 会跳过下载。
  const transcriber = new AudioTranscriber({
    ...(config.speech.apiKey ? { apiKey: config.speech.apiKey } : {}),
    baseUrl: config.speech.baseUrl,
    model: config.speech.model,
    ...(config.speech.language ? { language: config.speech.language } : {}),
    timeoutMs: config.speech.timeoutMs,
    logger,
  });

  // 多用户 OAuth：token 存到 larkflare D1（底层是飞书多维表格）。
  // 懒初始化，不阻塞启动；首次 /login 或合并转发回源时才会创建 Base/表。
  const oauthStore = new LarkflareTokenStore({
    appId: config.oauth.larkflareAppId,
    appSecret: config.oauth.larkflareAppSecret,
    domain: config.oauth.larkflareDomain,
    database: config.oauth.database,
    logger,
  });
  const oauth = new UserOAuthService(config.oauth, oauthStore, logger);
  if (!config.oauth.enabled) {
    logger.info('oauth disabled');
  }

  const extraTools =
    typeof options.extraTools === 'function'
      ? options.extraTools({ config, logger, env })
      : (options.extraTools ?? []);

  const sessions = new SessionManager({
    lark,
    config,
    models,
    model,
    botName,
    ...(botOpenId ? { botOpenId } : {}),
    images,
    files,
    oauth,
    ...(links ? { links } : {}),
    tracer,
    ...(extraTools.length > 0 ? { extraTools } : {}),
    ...(options.sessionTools ? { sessionTools: options.sessionTools } : {}),
    logger,
  });
  sessions.startSweeper();

  const handler = new BotHandler({
    lark,
    config,
    sessions,
    images,
    files,
    ...(transcriber.enabled ? { transcriber } : {}),
    oauth,
    ...(links ? { links } : {}),
    logger,
    modelDisplay: display,
    botName,
    ...(botOpenId ? { botOpenId } : {}),
  });

  const verifier = new LarkEventVerifier({
    ...(config.lark.encryptKey ? { encryptKey: config.lark.encryptKey } : {}),
    ...(config.lark.verificationToken
      ? { verificationToken: config.lark.verificationToken }
      : {}),
    maxAgeSec: config.lark.securityMaxAgeSec,
    logger,
  });

  const app = createAppServer({
    config,
    verifier,
    handler,
    sessions,
    logger,
    modelDisplay: display,
    ...(options.configureWeb ? { configureWeb: options.configureWeb } : {}),
  });

  const port = options.port ?? config.lark.port;
  const host = options.host ?? config.lark.host;

  await new Promise<void>((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, host, () => resolve());
  });
  const address = app.server.address();
  const actualPort =
    address && typeof address === 'object' ? (address as AddressInfo).port : port;

  logger.info(`${appName} started`, {
    host,
    port: actualPort,
    webhookPath: config.lark.webhookPath,
    publicUrl: config.lark.publicUrl ?? null,
    model: display,
    botName,
    botOpenId: botOpenId ?? null,
    groupMode: config.lark.groupMode,
    replyInThread: config.lark.replyInThread,
    streaming: config.lark.streaming,
    seedHistoryLimit: config.lark.seedHistoryLimit,
    filePreviewChars: config.lark.filePreviewChars,
    inboundMaxAgeSec: config.lark.inboundMaxAgeSec,
    speechTranscription: transcriber.enabled ? config.speech.model : null,
    hasEncryptKey: Boolean(config.lark.encryptKey),
    hasVerificationToken: Boolean(config.lark.verificationToken),
    oauthEnabled: config.oauth.enabled,
    larkflareDatabase: config.oauth.enabled ? config.oauth.database : null,
    linkReading: config.links.enabled ? config.links.preview : false,
    langfuseTracing: tracer.enabled ? `${config.langfuse.host} (${config.langfuse.environment ?? 'default'})` : null,
  });

  return {
    config,
    logger,
    lark,
    images,
    files,
    ...(links ? { links } : {}),
    sessions,
    handler,
    oauth,
    tracer,
    app,
    modelDisplay: display,
    botName,
    port: actualPort,
    close: async () => {
      await app.close().catch((error) => {
        logger.warn('http close failed', { error: errorMessage(error) });
      });
      sessions.disposeAll();
      // 给已结束的 trace 一点收尾时间；上报失败只记日志，不阻塞退出。
      await tracer.close();
      await oauth.close().catch((error) => {
        logger.warn('oauth close failed', { error: errorMessage(error) });
      });
    },
  };
}

/**
 * 长驻进程入口：启动 + 信号处理 + 未捕获异常日志。
 * 启动失败时按平台习惯输出一行 JSON 到 stderr 并退出 1。
 */
export function runLarkBot(options: StartLarkBotOptions = {}): void {
  startLarkBot(options)
    .then((bot) => {
      let shuttingDown = false;
      const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) return;
        shuttingDown = true;
        bot.logger.info('shutting down', { signal });
        await bot.close();
        // 给摘要日志一点 flush 时间。
        setTimeout(() => process.exit(0), 50).unref();
      };

      process.on('SIGINT', () => void shutdown('SIGINT'));
      process.on('SIGTERM', () => void shutdown('SIGTERM'));
      process.on('unhandledRejection', (reason) => {
        bot.logger.error('unhandled rejection', { error: errorMessage(reason) });
      });
      process.on('uncaughtException', (error) => {
        bot.logger.error('uncaught exception', { error: errorMessage(error) });
      });
    })
    .catch((error) => {
      process.stderr.write(
        `${JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          msg: 'larkfaas failed to start',
          error: errorMessage(error),
          stack: error instanceof Error ? error.stack : undefined,
        })}\n`,
      );
      process.exit(1);
    });
}
