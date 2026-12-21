import os from 'node:os';
import path from 'node:path';
import { parseLogLevel, type LogLevel } from './utils/log.js';

export type ModelPreset = 'custom' | 'openai' | 'anthropic' | 'deepseek' | 'openrouter' | 'google';
export type ModelApi = 'openai-completions' | 'anthropic-messages' | 'google-generative-ai';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high';
export type GroupMode = 'mention' | 'all';
export type ReplyFormat = 'auto' | 'text' | 'card';
export type SystemPromptMode = 'append' | 'replace';
export type ToolExecutionMode = 'parallel' | 'sequential';
export type ToolChoice = 'auto' | 'none';

/** 模型档案：LLM_PROFILES 里的单个命名项。 */
export interface LlmProfile {
  provider?: string;
  preset?: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  modelId?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: string | string[];
  thinkingLevel?: string;
  temperature?: number;
  compat?: Record<string, unknown> | string;
  toolChoice?: string;
  /** 网关适配名或自定义函数（函数仅程序化传入 profile 时可用）。 */
  adapt?: string;
}

export interface AgentConfig {
  /** LLM 瞬时错误整轮重试。 */
  retry: {
    maxRetries: number;
    delayMs: number;
  };
  /** 单轮最多模型回合数；未配置表示不限制。 */
  maxTurns?: number;
  /** 同一 assistant 消息里多个工具调用的执行方式。 */
  toolExecution: ToolExecutionMode;
}

export interface WebConfig {
  /** 是否注册内置首页（GET /）。关闭后可由 configureWeb 自己注册。 */
  home: boolean;
  /** 是否注册内置飞书登录路由（/auth/feishu/*、/api/auth/*）。 */
  auth: boolean;
}

export interface KeepaliveConfig {
  /** 有 running session 时定时 GET 自己，避免平台按无请求缩容。 */
  enabled: boolean;
  intervalMs: number;
  /** 默认取 LARK_PUBLIC_URL + /healthz；未配置公开地址时由 app 回落为本机 /healthz。 */
  url?: string;
}

export interface LarkConfig {
  appId: string;
  appSecret: string;
  domain: string;
  encryptKey?: string;
  verificationToken?: string;
  botName?: string;
  webhookPath: string;
  /** 允许的 webhook 路径列表（包含 webhookPath），可配置多个等价入口。 */
  webhookPaths: string[];
  host: string;
  port: number;
  /** 对外根地址（如 https://bot.example.com），用于拼接网页登录 OAuth 回调。 */
  publicUrl?: string;
  timeZone: string;

  ackReaction: string;
  /** 仅供系统提示建议模型按需添加，系统不会自动加。 */
  doneReaction: string;
  errorReaction: string;
  stopReaction: string;

  groupMode: GroupMode;
  /** 主会话里回复时是否新开话题；已经在话题里则始终回复到话题。 */
  replyInThread: boolean;
  replyFormat: ReplyFormat;
  streaming: boolean;
  streamIntervalMs: number;
  streamMinChars: number;
  maxStreamEdits: number;

  historyLimit: number;
  historyMaxChars: number;
  seedHistoryLimit: number;
  resolveNames: boolean;
  ignoreBots: boolean;

  maxImages: number;
  maxImageBytes: number;
  /** 历史/消息记录工具每次最多下载多少张图片。0 表示不加路径。 */
  maxImageFiles: number;
  /** 图片压缩后落盘的目录。 */
  imageDir: string;
  /** 压缩时最长边（像素）。 */
  imageMaxDimension: number;
  /** JPEG 输出质量。 */
  imageJpegQuality: number;
  /** 压缩目标字节数。 */
  imageTargetBytes: number;
  /** 临时图片保留时间。 */
  imageTtlMs: number;

  /** 历史/消息里每次最多下载多少个文件；0 表示不读取文件内容。 */
  maxFiles: number;
  /** 单个文件下载上限。 */
  maxFileBytes: number;
  /** 文件落盘的临时目录。 */
  fileDir: string;
  /** 文件在上下文里只保留前多少个字符（截断压缩）。默认 100。 */
  filePreviewChars: number;
  /** 临时文件保留时间。 */
  fileTtlMs: number;

  /** 出站媒体允许读取的本地目录（入站图片/文件目录 + outbox + LARK_MEDIA_DIRS）。 */
  mediaDirs: string[];
  /** 业务侧生成文件后放这里即可交给 agent 发送。 */
  outboxDir: string;
  /** 出站图片上限；飞书图片接口硬上限 10MB。 */
  sendImageMaxBytes: number;
  /** 出站文件/语音/视频上限；飞书文件接口硬上限 30MB。 */
  sendFileMaxBytes: number;
  /** 从 URL 拉取媒体的超时。 */
  mediaUrlTimeoutMs: number;
  /** 是否允许从内网/回环地址拉取媒体。默认禁止，避免 SSRF。 */
  mediaAllowPrivateUrls: boolean;

  maxMessageChars: number;
  maxToolChars: number;
  allowCrossChat: boolean;

  sessionTtlMs: number;
  maxSessions: number;
  maxContextChars: number;
  maxContextMessages: number;

  logLevel: LogLevel;
  /** webhook 签名时间戳的最大偏差。 */
  securityMaxAgeSec: number;
  /**
   * 入站消息的最大年龄。飞书推送失败会按 15s / 5min / 1h / 6h 重试；
   * 超过这个年龄的消息不再处理（迟到回复不符合用户预期）。0 表示不限制。
   */
  inboundMaxAgeSec: number;
  systemPromptExtra?: string;
  /** 追加或替换默认系统提示（配合 systemPromptMode）。 */
  systemPrompt?: string;
  systemPromptMode: SystemPromptMode;
}

export interface ModelExplicitOverrides {
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<'text' | 'image'>;
}

export interface ModelConfig {
  preset: ModelPreset;
  api: ModelApi;
  modelId: string;
  baseUrl: string;
  apiKey?: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: Array<'text' | 'image'>;
  thinkingLevel: ThinkingLevel;
  temperature?: number;
  compat?: Record<string, unknown>;
  /** 简单请求默认 toolChoice；未配置时交给 provider。 */
  toolChoice?: ToolChoice;
  /** 命名档案名（LLM_PROFILE）与网关适配名。 */
  profile?: string;
  adapt?: string;
  /** 用户显式设置的字段；内置 provider 只有显式设置时才覆盖目录元数据。 */
  explicit: ModelExplicitOverrides;
}

export interface SpeechConfig {
  /** 配置了 STT_API_KEY 且未被 STT_ENABLED=false 关闭时为 true。 */
  enabled: boolean;
  apiKey?: string;
  /** OpenAI 兼容网关地址，默认 https://openrouter.ai/api/v1。 */
  baseUrl: string;
  model: string;
  /** 可选语言提示，如 zh / en；不传自动判断。 */
  language?: string;
  /** 单个音频下载/发送上限。 */
  maxBytes: number;
  timeoutMs: number;
}

/** 入站消息里的链接预读，以及 lark_read_url 工具的行为。 */
export interface LinkConfig {
  /** 关闭后既不预读链接，也不提供 lark_read_url 工具。 */
  enabled: boolean;
  /** 是否把链接概览自动拼到当前用户消息里。 */
  preview: boolean;
  /** 每条消息最多预读多少个链接。 */
  maxPerMessage: number;
  /** 每个链接概览最多保留多少个字符。 */
  previewChars: number;
  /** 普通网页单次下载上限。 */
  maxBytes: number;
  /** 普通网页抓取超时。 */
  timeoutMs: number;
  /** 提取出的正文最大字符数；超出部分可通过 offset 续读。 */
  maxTextChars: number;
  /** 文档/网页正文缓存时间。 */
  cacheTtlMs: number;
  /** lark_read_url 读取飞书文档时最多下载几张图片。0 表示不下载。 */
  maxDocImages: number;
  /** 单张图片（文档图片或图片 URL）下载上限。 */
  imageMaxBytes: number;
  /** 是否允许抓取内网/回环地址；默认禁止，避免 SSRF。 */
  allowPrivateUrls: boolean;
  /** 普通网页 User-Agent；部分站点会拦截非浏览器 UA。 */
  userAgent?: string;
}

export type AppLinkMode = 'sidebar-semi' | 'window' | 'appCenter';

export interface OAuthConfig {
  /** 是否启用多用户 OAuth（未配置时自动降级为关闭）。 */
  enabled: boolean;
  /** OAuth 授权客户端（用户看到的应用）；默认使用机器人应用。 */
  appId: string;
  appSecret: string;
  /** larkflare DB 使用的独立飞书应用；未配置时回退到机器人应用。 */
  larkflareAppId: string;
  larkflareAppSecret: string;
  /** larkflare DB 的 OpenAPI 域名（通常与 LARK_DOMAIN 相同）。 */
  larkflareDomain: string;
  /** larkflare DB 的逻辑数据库名。 */
  database: string;
  /** 用户授权时申请的 scope。 */
  scopes: string[];
  /** 网页首页登录申请的 scope；空数组表示只获取用户身份。 */
  webScopes: string[];
  /** 网页首页登录会话有效期。 */
  webSessionTtlMs: number;
  /** 设备授权页所在域名（accounts.feishu.cn / accounts.larksuite.com）。 */
  accountsDomain: string;
  /** AppLink 打开方式；默认侧边栏。 */
  applinkMode: AppLinkMode;
  /** 设备授权最长等待时间。 */
  deviceTimeoutMs: number;
  /** access token 提前多久视为过期。 */
  expirySkewMs: number;
  /** 合并转发回源历史的时间窗口（前后各一半）。 */
  historyWindowMs: number;
}

/**
 * Langfuse 追踪（可选）。
 *
 * 通过 OTLP/HTTP（`/api/public/otel/v1/traces`）上报，兼容 Langfuse v4 的
 * events-only 写入模式；不引入额外 SDK 依赖。
 */
export interface LangfuseConfig {
  /** 配好 public/secret key 即默认开启；LANGFUSE_ENABLED=false 可强制关闭。 */
  enabled: boolean;
  publicKey?: string;
  secretKey?: string;
  /** Langfuse 地址；本地 docker compose 默认 http://localhost:3000。 */
  host: string;
  /** 写入 trace 的 deployment.environment，便于区分本地/生产。 */
  environment?: string;
  /** 可选 release 标记（默认不写）。 */
  release?: string;
  /** 单次 OTLP 上报超时。 */
  timeoutMs: number;
  /** 单个输入/输出/metadata 字段的最大字符数，超出截断。 */
  maxChars: number;
  /** 打印上报细节（只含状态与错误，不含消息内容）。 */
  debug: boolean;
}

export interface Config {
  lark: LarkConfig;
  model: ModelConfig;
  speech: SpeechConfig;
  oauth: OAuthConfig;
  links: LinkConfig;
  langfuse: LangfuseConfig;
  agent: AgentConfig;
  web: WebConfig;
  keepalive: KeepaliveConfig;
}

const PRESETS: Record<Exclude<ModelPreset, 'custom'>, { api: ModelApi; baseUrl: string }> = {
  openai: { api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
  deepseek: { api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
  openrouter: { api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1' },
  google: { api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com' },
};

/**
 * 所有配置都从环境变量来，在平台环境变量中填写即可，
 * 不在仓库里放任何密钥。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const appId = required(env, 'LARK_APP_ID');
  const appSecret = required(env, 'LARK_APP_SECRET');

  const { name: profileName, profile } = readLlmProfile(env);
  // 选中的档案覆盖对应 PI_* 环境变量；档案缺省的字段回落到环境变量默认值。
  const effective: NodeJS.ProcessEnv = profile ? { ...env, ...profileToEnv(profile) } : env;
  const modelId =
    effective.PI_MODEL?.trim() ||
    (() => {
      throw new Error('缺少必填环境变量 PI_MODEL（或在 LLM_PROFILES 当前档案的 model 中配置）');
    })();

  const presetRaw = (effective.PI_PROVIDER ?? 'custom').trim().toLowerCase();
  if (presetRaw !== 'custom' && !(presetRaw in PRESETS)) {
    throw new Error(
      `PI_PROVIDER=${presetRaw} 不支持；可选 custom / ${Object.keys(PRESETS).join(' / ')}`,
    );
  }
  const preset = presetRaw as ModelPreset;
  const presetDefaults = preset === 'custom' ? undefined : PRESETS[preset];
  const adapt = effective.PI_ADAPT?.trim() || undefined;
  const api = (effective.PI_API ??
    presetDefaults?.api ??
    (adapt === 'gemini' ? 'google-generative-ai' : 'openai-completions')) as ModelApi;
  if (
    api !== 'openai-completions' &&
    api !== 'anthropic-messages' &&
    api !== 'google-generative-ai'
  ) {
    throw new Error(
      `PI_API 只支持 openai-completions / anthropic-messages / google-generative-ai，收到 ${api}`,
    );
  }
  const baseUrl = (
    effective.PI_BASE_URL ??
    presetDefaults?.baseUrl ??
    (api === 'google-generative-ai' ? 'https://generativelanguage.googleapis.com' : '')
  ).replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('缺少 PI_BASE_URL（OpenAI/Anthropic 兼容网关地址），例如 https://api.deepseek.com/v1');
  }
  const contextWindow = int(effective, 'PI_CONTEXT_WINDOW', 128_000, 1_000, 2_000_000);
  // 字符预算按中文最坏情况（约 1 字符/token）保守估算，留出输出和工具结果空间。
  const maxContextChars = int(
    env,
    'LARK_MAX_CONTEXT_CHARS',
    Math.min(100_000, Math.max(4_000, Math.floor(contextWindow * 0.8))),
    2_000,
    2_000_000,
  );
  const defaultToolChars = Math.min(16_000, Math.max(2_000, Math.floor(maxContextChars / 4)));
  const defaultHistoryChars = Math.min(12_000, Math.max(2_000, Math.floor(maxContextChars / 3)));

  const maxTokens = int(effective, 'PI_MAX_TOKENS', 8192, 1, contextWindow);
  const reasoning = bool(effective, 'PI_REASONING', false);
  const input = parseInput(effective.PI_INPUT);
  const explicit: ModelExplicitOverrides = {
    ...(effective.PI_BASE_URL?.trim() ? { baseUrl } : {}),
    ...(effective.PI_CONTEXT_WINDOW?.trim() ? { contextWindow } : {}),
    ...(effective.PI_MAX_TOKENS?.trim() ? { maxTokens } : {}),
    ...(effective.PI_REASONING?.trim() ? { reasoning } : {}),
    ...(effective.PI_INPUT?.trim() ? { input } : {}),
  };

  const adaptCompat: Record<string, Record<string, unknown>> = {
    deepseek: { thinkingFormat: 'deepseek' },
    qwen: { thinkingFormat: 'qwen' },
    'qwen-chat-template': { thinkingFormat: 'qwen-chat-template' },
    openrouter: { thinkingFormat: 'openrouter' },
  };
  const envCompat = effective.PI_COMPAT_JSON ? parseCompat(effective.PI_COMPAT_JSON) : undefined;
  const adaptDefaults = adapt ? adaptCompat[adapt] : undefined;
  const compat =
    adaptDefaults || envCompat
      ? { ...(adaptDefaults ?? {}), ...(envCompat ?? {}) }
      : undefined;
  const toolChoice = parseToolChoice(effective.PI_TOOL_CHOICE);

  const model: ModelConfig = {
    preset,
    api,
    modelId,
    baseUrl,
    ...(effective.PI_API_KEY?.trim() ? { apiKey: effective.PI_API_KEY.trim() } : {}),
    contextWindow,
    maxTokens,
    reasoning,
    input,
    thinkingLevel: parseThinkingLevel(effective.PI_THINKING_LEVEL),
    ...(effective.PI_TEMPERATURE ? { temperature: float(effective.PI_TEMPERATURE, 0, 2) } : {}),
    ...(compat ? { compat } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(profileName ? { profile: profileName } : {}),
    ...(adapt ? { adapt } : {}),
    explicit,
  };

  if (!model.apiKey && preset === 'custom' && !isLocalUrl(baseUrl)) {
    throw new Error('缺少 PI_API_KEY（自定义模型网关需要鉴权；本地 Ollama/vLLM 可留空）');
  }

  const sttApiKey = env.STT_API_KEY?.trim() || undefined;
  const sttEnabled = env.STT_ENABLED?.trim()
    ? bool(env, 'STT_ENABLED', Boolean(sttApiKey))
    : Boolean(sttApiKey);
  if (sttEnabled && !sttApiKey) {
    throw new Error('STT_ENABLED=true 需要配置 STT_API_KEY');
  }
  const sttBaseUrl = (env.STT_BASE_URL?.trim() || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  try {
    const parsed = new URL(sttBaseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
  } catch {
    throw new Error(`STT_BASE_URL 不是合法的 http(s) URL: ${sttBaseUrl}`);
  }
  const speech: SpeechConfig = {
    enabled: sttEnabled,
    ...(sttApiKey ? { apiKey: sttApiKey } : {}),
    baseUrl: sttBaseUrl,
    model: env.STT_MODEL?.trim() || 'qwen/qwen3-asr-0.6b',
    ...(env.STT_LANGUAGE?.trim() ? { language: env.STT_LANGUAGE.trim() } : {}),
    maxBytes: int(env, 'STT_MAX_BYTES', 20 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    timeoutMs: int(env, 'STT_TIMEOUT_MS', 60_000, 5_000, 300_000),
  };

  const langfusePublicKey = env.LANGFUSE_PUBLIC_KEY?.trim() || undefined;
  const langfuseSecretKey = env.LANGFUSE_SECRET_KEY?.trim() || undefined;
  const langfuseEnabled = bool(
    env,
    'LANGFUSE_ENABLED',
    Boolean(langfusePublicKey && langfuseSecretKey),
  );
  if (langfuseEnabled && (!langfusePublicKey || !langfuseSecretKey)) {
    throw new Error(
      'LANGFUSE_ENABLED=true 需要同时配置 LANGFUSE_PUBLIC_KEY 和 LANGFUSE_SECRET_KEY',
    );
  }
  const langfuseHost = (env.LANGFUSE_HOST?.trim() || 'http://localhost:3000').replace(/\/+$/, '');
  try {
    const parsed = new URL(langfuseHost);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
  } catch {
    throw new Error(`LANGFUSE_HOST 不是合法的 http(s) URL: ${langfuseHost}`);
  }
  const langfuse: LangfuseConfig = {
    enabled: langfuseEnabled,
    ...(langfusePublicKey ? { publicKey: langfusePublicKey } : {}),
    ...(langfuseSecretKey ? { secretKey: langfuseSecretKey } : {}),
    host: langfuseHost,
    ...(env.LANGFUSE_ENVIRONMENT?.trim()
      ? { environment: env.LANGFUSE_ENVIRONMENT.trim() }
      : {}),
    ...(env.LANGFUSE_RELEASE?.trim() ? { release: env.LANGFUSE_RELEASE.trim() } : {}),
    timeoutMs: int(env, 'LANGFUSE_TIMEOUT_MS', 10_000, 500, 120_000),
    maxChars: int(env, 'LANGFUSE_MAX_CHARS', 12_000, 500, 200_000),
    debug: bool(env, 'LANGFUSE_DEBUG', false),
  };

  const timeZone = env.LARK_TIMEZONE?.trim() || 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat('en', { timeZone }).format(new Date());
  } catch {
    throw new Error(`LARK_TIMEZONE 不是合法时区: ${timeZone}`);
  }

  const domain = (env.LARK_DOMAIN ?? 'https://open.feishu.cn').replace(/\/+$/, '');
  try {
    const parsed = new URL(domain);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
  } catch {
    throw new Error(`LARK_DOMAIN 不是合法的 http(s) URL: ${domain}`);
  }

  const larkflareDomain = (env.LARKFLARE_DOMAIN?.trim() || domain).replace(/\/+$/, '');
  try {
    const parsed = new URL(larkflareDomain);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
  } catch {
    throw new Error(`LARKFLARE_DOMAIN 不是合法的 http(s) URL: ${larkflareDomain}`);
  }
  const accountsDomain = (
    env.LARK_OAUTH_ACCOUNTS_DOMAIN?.trim() ||
    (domain.includes('larksuite') ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn')
  ).replace(/\/+$/, '');
  const publicUrl = parsePublicUrl(env.LARK_PUBLIC_URL);
  const oauth: OAuthConfig = {
    // 默认只在显式配置了独立的 larkflare 应用时启用；避免模板默认建多维表格。
    enabled: bool(
      env,
      'LARK_OAUTH_ENABLED',
      Boolean(env.LARKFLARE_APP_ID?.trim() && env.LARKFLARE_APP_SECRET?.trim()),
    ),
    appId: env.LARK_OAUTH_APP_ID?.trim() || appId,
    appSecret: env.LARK_OAUTH_APP_SECRET?.trim() || appSecret,
    larkflareAppId: env.LARKFLARE_APP_ID?.trim() || appId,
    larkflareAppSecret: env.LARKFLARE_APP_SECRET?.trim() || appSecret,
    larkflareDomain,
    database: env.LARKFLARE_DATABASE?.trim() || 'larkfaas',
    scopes: parseOAuthScopes(env.LARK_OAUTH_SCOPES),
    webScopes: parseScopes(env.LARK_WEB_AUTH_SCOPES),
    webSessionTtlMs: int(
      env,
      'LARK_WEB_SESSION_TTL_MS',
      7 * 24 * 60 * 60 * 1000,
      60_000,
      30 * 24 * 60 * 60 * 1000,
    ),
    accountsDomain,
    applinkMode: parseAppLinkMode(env.LARK_OAUTH_APPLINK_MODE),
    deviceTimeoutMs: int(env, 'LARK_OAUTH_DEVICE_TIMEOUT_MS', 600_000, 60_000, 1_800_000),
    expirySkewMs: int(env, 'LARK_OAUTH_EXPIRY_SKEW_MS', 60_000, 0, 600_000),
    historyWindowMs: int(
      env,
      'LARK_OAUTH_HISTORY_WINDOW_MS',
      10 * 60 * 1000,
      60_000,
      24 * 60 * 60 * 1000,
    ),
  };

  const links: LinkConfig = {
    enabled: bool(env, 'LARK_LINK_READING', true),
    preview: bool(env, 'LARK_LINK_PREVIEW', true),
    maxPerMessage: int(env, 'LARK_LINK_MAX_PER_MESSAGE', 3, 0, 10),
    previewChars: int(env, 'LARK_LINK_PREVIEW_CHARS', 500, 100, 4000),
    maxBytes: int(env, 'LARK_LINK_MAX_BYTES', 2 * 1024 * 1024, 1024, 20 * 1024 * 1024),
    timeoutMs: int(env, 'LARK_LINK_TIMEOUT_MS', 8000, 1000, 60_000),
    maxTextChars: int(env, 'LARK_LINK_MAX_TEXT_CHARS', 300_000, 1000, 2_000_000),
    cacheTtlMs: int(env, 'LARK_LINK_CACHE_TTL_MS', 5 * 60 * 1000, 10_000, 60 * 60 * 1000),
    maxDocImages: int(env, 'LARK_LINK_MAX_DOC_IMAGES', 4, 0, 10),
    imageMaxBytes: int(
      env,
      'LARK_LINK_IMAGE_MAX_BYTES',
      10 * 1024 * 1024,
      1024,
      30 * 1024 * 1024,
    ),
    allowPrivateUrls: bool(env, 'LARK_LINK_ALLOW_PRIVATE_URLS', false),
    ...(env.LARK_LINK_USER_AGENT?.trim()
      ? { userAgent: env.LARK_LINK_USER_AGENT.trim() }
      : {}),
  };

  const imageDir = env.LARK_IMAGE_DIR?.trim() || path.join(os.tmpdir(), 'larkfaas-images');
  const fileDir = env.LARK_FILE_DIR?.trim() || path.join(os.tmpdir(), 'larkfaas-files');
  const outboxDir = env.LARK_OUTBOX_DIR?.trim() || path.join(os.tmpdir(), 'larkfaas-outbox');
  const mediaDirs = uniquePaths([
    imageDir,
    fileDir,
    outboxDir,
    ...splitPaths(env.LARK_MEDIA_DIRS),
  ]);

  const webhookPaths = parseWebhookPaths(env);
  const lark: LarkConfig = {
    appId,
    appSecret,
    domain,
    ...(env.LARK_ENCRYPT_KEY?.trim() ? { encryptKey: env.LARK_ENCRYPT_KEY.trim() } : {}),
    ...(env.LARK_VERIFICATION_TOKEN?.trim()
      ? { verificationToken: env.LARK_VERIFICATION_TOKEN.trim() }
      : {}),
    ...(env.LARK_BOT_NAME?.trim() ? { botName: env.LARK_BOT_NAME.trim() } : {}),
    webhookPath: webhookPaths[0] ?? '/webhook',
    webhookPaths,
    host: env.HOST ?? '0.0.0.0',
    port: int(env, 'PORT', 3227, 1, 65_535),
    ...(publicUrl ? { publicUrl } : {}),
    timeZone,

    ackReaction: optionalReaction(env, 'LARK_ACK_REACTION', 'THINKING'),
    doneReaction: optionalReaction(env, 'LARK_DONE_REACTION', 'DONE'),
    errorReaction: optionalReaction(env, 'LARK_ERROR_REACTION', 'ERROR'),
    stopReaction: optionalReaction(env, 'LARK_STOP_REACTION', 'DONE'),

    groupMode: parseGroupMode(env.LARK_GROUP_MODE),
    replyInThread: bool(env, 'LARK_REPLY_IN_THREAD', false),
    replyFormat: parseReplyFormat(env.LARK_REPLY_FORMAT),
    streaming: bool(env, 'LARK_STREAMING', false),
    streamIntervalMs: int(env, 'LARK_STREAM_INTERVAL_MS', 1500, 300, 60_000),
    streamMinChars: int(env, 'LARK_STREAM_MIN_CHARS', 8, 1, 1000),
    maxStreamEdits: int(env, 'LARK_MAX_STREAM_EDITS', 15, 0, 18),

    historyLimit: int(env, 'LARK_HISTORY_LIMIT', 20, 1, 200),
    historyMaxChars: int(env, 'LARK_HISTORY_MAX_CHARS', defaultHistoryChars, 1000, 200_000),
    seedHistoryLimit: int(env, 'LARK_SEED_HISTORY_LIMIT', 12, 0, 100),
    resolveNames: bool(env, 'LARK_RESOLVE_NAMES', true),
    ignoreBots: bool(env, 'LARK_IGNORE_BOTS', true),

    maxImages: int(env, 'LARK_MAX_IMAGES', 4, 0, 20),
    maxImageBytes: int(env, 'LARK_MAX_IMAGE_BYTES', 5 * 1024 * 1024, 1024, 30 * 1024 * 1024),
    maxImageFiles: int(env, 'LARK_MAX_IMAGE_FILES', 8, 0, 50),
    imageDir,
    imageMaxDimension: int(env, 'LARK_IMAGE_MAX_DIMENSION', 1600, 64, 4096),
    imageJpegQuality: int(env, 'LARK_IMAGE_QUALITY', 82, 30, 95),
    imageTargetBytes: int(
      env,
      'LARK_IMAGE_TARGET_BYTES',
      1_500_000,
      64 * 1024,
      30 * 1024 * 1024,
    ),
    imageTtlMs: int(
      env,
      'LARK_IMAGE_TTL_MS',
      24 * 60 * 60 * 1000,
      60_000,
      30 * 24 * 60 * 60 * 1000,
    ),

    maxFiles: int(env, 'LARK_MAX_FILES', 8, 0, 50),
    maxFileBytes: int(
      env,
      'LARK_MAX_FILE_BYTES',
      30 * 1024 * 1024,
      1024,
      200 * 1024 * 1024,
    ),
    fileDir,
    filePreviewChars: int(env, 'LARK_FILE_PREVIEW_CHARS', 100, 1, 10_000),
    fileTtlMs: int(
      env,
      'LARK_FILE_TTL_MS',
      24 * 60 * 60 * 1000,
      60_000,
      30 * 24 * 60 * 60 * 1000,
    ),

    mediaDirs,
    outboxDir,
    // 飞书图片接口硬上限 10MB、文件接口硬上限 30MB，默认贴着上限。
    sendImageMaxBytes: int(env, 'LARK_SEND_IMAGE_MAX_BYTES', 10 * 1024 * 1024, 1024, 30 * 1024 * 1024),
    sendFileMaxBytes: int(env, 'LARK_SEND_FILE_MAX_BYTES', 30 * 1024 * 1024, 1024, 200 * 1024 * 1024),
    mediaUrlTimeoutMs: int(env, 'LARK_MEDIA_URL_TIMEOUT_MS', 30_000, 1_000, 300_000),
    mediaAllowPrivateUrls: bool(env, 'LARK_MEDIA_ALLOW_PRIVATE_URLS', false),

    maxMessageChars: int(env, 'LARK_MAX_MESSAGE_CHARS', 8000, 500, 100_000),
    maxToolChars: int(env, 'LARK_MAX_TOOL_CHARS', defaultToolChars, 1000, 200_000),
    allowCrossChat: bool(env, 'LARK_ALLOW_CROSS_CHAT', true),

    sessionTtlMs: int(env, 'LARK_SESSION_TTL_MS', 4 * 60 * 60 * 1000, 60_000, 7 * 24 * 60 * 60 * 1000),
    maxSessions: int(env, 'LARK_MAX_SESSIONS', 200, 1, 5000),
    maxContextChars,
    maxContextMessages: int(env, 'LARK_MAX_CONTEXT_MESSAGES', 160, 8, 2000),

    logLevel: parseLogLevel(env.LOG_LEVEL),
    securityMaxAgeSec: int(env, 'LARK_EVENT_MAX_AGE_SEC', 600, 0, 86_400),
    inboundMaxAgeSec: int(env, 'LARK_INBOUND_MAX_AGE_SEC', 60, 0, 86_400),
    ...(env.LARK_SYSTEM_PROMPT_EXTRA?.trim()
      ? { systemPromptExtra: env.LARK_SYSTEM_PROMPT_EXTRA.trim() }
      : {}),
    ...(env.LARK_SYSTEM_PROMPT?.trim()
      ? { systemPrompt: env.LARK_SYSTEM_PROMPT.trim() }
      : {}),
    systemPromptMode: parseSystemPromptMode(env.LARK_SYSTEM_PROMPT_MODE),
  };

  const retryDisabled = env.LARK_LLM_RETRY?.trim()
    ? !bool(env, 'LARK_LLM_RETRY', true)
    : false;
  const maxTurnsRaw = env.LARK_MAX_TURNS?.trim();
  const maxTurns = maxTurnsRaw ? int(env, 'LARK_MAX_TURNS', 0, 0, 1000) : 0;
  const agent: AgentConfig = {
    retry: {
      maxRetries: retryDisabled ? 0 : int(env, 'LARK_LLM_RETRY_MAX', 1, 0, 10),
      delayMs: int(env, 'LARK_LLM_RETRY_DELAY_MS', 500, 0, 60_000),
    },
    ...(maxTurns > 0 ? { maxTurns } : {}),
    toolExecution: parseToolExecution(env.LARK_TOOL_EXECUTION),
  };

  const web: WebConfig = {
    home: bool(env, 'LARK_WEB_HOME', true),
    auth: bool(env, 'LARK_WEB_AUTH', true),
  };

  const keepaliveUrl = env.LARK_KEEPALIVE_URL?.trim() || undefined;
  const keepalive: KeepaliveConfig = {
    enabled: bool(env, 'LARK_KEEPALIVE', Boolean(publicUrl || keepaliveUrl)),
    intervalMs: int(env, 'LARK_KEEPALIVE_INTERVAL_MS', 20_000, 1_000, 300_000),
    ...(keepaliveUrl
      ? { url: keepaliveUrl }
      : publicUrl
        ? { url: `${publicUrl}/healthz` }
        : {}),
  };

  if (!lark.encryptKey && !lark.verificationToken && env.NODE_ENV === 'production') {
    // 不阻止启动（有些内网测试环境先跑起来再配），但必须显式提醒。
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: 'warn',
        msg: '生产环境未配置 LARK_ENCRYPT_KEY / LARK_VERIFICATION_TOKEN，webhook 来源无法校验',
      })}\n`,
    );
  }

  return { lark, model, speech, oauth, links, langfuse, agent, web, keepalive };
}

/**
 * 内置 provider 的 contextWindow 来自 pi-ai 目录，只有拿到真实模型后才知道。
 * 在 main 里用最终模型元数据修正上下文/工具结果预算（用户显式设置的不动）。
 */
export function applyResolvedModelContext(
  config: Config,
  contextWindow: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!env.LARK_MAX_CONTEXT_CHARS?.trim()) {
    config.lark.maxContextChars = Math.min(
      100_000,
      Math.max(4_000, Math.floor(contextWindow * 0.8)),
    );
  }
  if (!env.LARK_MAX_TOOL_CHARS?.trim()) {
    config.lark.maxToolChars = Math.min(
      16_000,
      Math.max(2_000, Math.floor(config.lark.maxContextChars / 4)),
    );
  }
  if (!env.LARK_HISTORY_MAX_CHARS?.trim()) {
    config.lark.historyMaxChars = Math.min(
      12_000,
      Math.max(2_000, Math.floor(config.lark.maxContextChars / 3)),
    );
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`缺少必填环境变量 ${name}`);
  return value;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} 需要是 true/false，收到 ${env[name]}`);
}

function int(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 需要是 ${min}..${max} 的整数，收到 ${raw}`);
  }
  return value;
}

function float(raw: string, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`数值需要是 ${min}..${max}，收到 ${raw}`);
  }
  return value;
}

/** 表情回复配置：空值用默认；none/off/- 显式关闭。 */
function optionalReaction(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (['none', 'off', '-', 'false'].includes(raw.toLowerCase())) return '';
  return raw;
}

function readLlmProfile(env: NodeJS.ProcessEnv): {
  name?: string;
  profile?: LlmProfile;
} {
  const name = env.LLM_PROFILE?.trim();
  if (!name) return {};
  const raw = env.LLM_PROFILES?.trim();
  if (!raw) {
    throw new Error('LLM_PROFILE 需要同时配置 LLM_PROFILES（JSON 对象，键是档案名）');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('LLM_PROFILES 需要是 JSON 对象');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM_PROFILES 需要是 JSON 对象');
  }
  const entry = (parsed as Record<string, unknown>)[name];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`LLM_PROFILES 里没有名为 ${name} 的档案`);
  }
  return { name, profile: entry as LlmProfile };
}

function profileToEnv(profile: LlmProfile): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const provider = profile.provider ?? profile.preset;
  if (provider !== undefined) out.PI_PROVIDER = String(provider);
  if (profile.api !== undefined) out.PI_API = String(profile.api);
  if (profile.baseUrl !== undefined) out.PI_BASE_URL = String(profile.baseUrl);
  if (profile.apiKey !== undefined) out.PI_API_KEY = String(profile.apiKey);
  const model = profile.model ?? profile.modelId;
  if (model !== undefined) out.PI_MODEL = String(model);
  if (profile.contextWindow !== undefined) out.PI_CONTEXT_WINDOW = String(profile.contextWindow);
  if (profile.maxTokens !== undefined) out.PI_MAX_TOKENS = String(profile.maxTokens);
  if (profile.reasoning !== undefined) out.PI_REASONING = String(profile.reasoning);
  if (profile.input !== undefined) {
    out.PI_INPUT = Array.isArray(profile.input) ? profile.input.join(',') : profile.input;
  }
  if (profile.thinkingLevel !== undefined) out.PI_THINKING_LEVEL = String(profile.thinkingLevel);
  if (profile.temperature !== undefined) out.PI_TEMPERATURE = String(profile.temperature);
  if (profile.compat !== undefined) {
    out.PI_COMPAT_JSON =
      typeof profile.compat === 'string' ? profile.compat : JSON.stringify(profile.compat);
  }
  if (profile.toolChoice !== undefined) out.PI_TOOL_CHOICE = String(profile.toolChoice);
  if (profile.adapt !== undefined) out.PI_ADAPT = String(profile.adapt);
  return out;
}

function parseToolChoice(raw: string | undefined): ToolChoice | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === 'auto' || value === 'none') return value;
  throw new Error(`PI_TOOL_CHOICE 只支持 auto / none，收到 ${raw}`);
}

function parseSystemPromptMode(raw: string | undefined): SystemPromptMode {
  const value = (raw ?? 'append').trim().toLowerCase();
  if (value === 'append' || value === 'replace') return value;
  throw new Error(`LARK_SYSTEM_PROMPT_MODE 只支持 append / replace，收到 ${raw}`);
}

function parseToolExecution(raw: string | undefined): ToolExecutionMode {
  const value = (raw ?? 'parallel').trim().toLowerCase();
  if (value === 'parallel' || value === 'sequential') return value;
  throw new Error(`LARK_TOOL_EXECUTION 只支持 parallel / sequential，收到 ${raw}`);
}

function parseWebhookPaths(env: NodeJS.ProcessEnv): string[] {
  const paths: string[] = [];
  const single = env.LARK_WEBHOOK_PATH?.trim();
  if (single) paths.push(normalizePath(single));
  const many = env.LARK_WEBHOOK_PATHS?.trim();
  if (many) {
    for (const part of many.split(',')) {
      const value = part.trim();
      if (value) paths.push(normalizePath(value));
    }
  }
  if (paths.length === 0) paths.push('/webhook');
  return [...new Set(paths)];
}

function parseInput(raw: string | undefined): Array<'text' | 'image'> {
  const value = (raw ?? 'text,image').toLowerCase();
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const input = parts.filter((part): part is 'text' | 'image' => part === 'text' || part === 'image');
  if (input.length === 0) throw new Error('PI_INPUT 需要包含 text 和/或 image');
  return [...new Set(input)];
}

function parseThinkingLevel(raw: string | undefined): ThinkingLevel {
  const value = (raw ?? 'off').trim().toLowerCase();
  if (value === 'off' || value === 'minimal' || value === 'low' || value === 'medium' || value === 'high') {
    return value;
  }
  throw new Error(`PI_THINKING_LEVEL 不合法: ${raw}`);
}

/** 网页登录的 scope：空表示只获取用户身份，不注入机器人设备授权用的权限。 */
function parseScopes(raw: string | undefined): string[] {
  const value = (raw ?? '').trim();
  if (!value) return [];
  return [...new Set(value.split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean))];
}

function parsePublicUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`LARK_PUBLIC_URL 不是合法的 URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`LARK_PUBLIC_URL 必须是 http(s) 地址，收到 ${value}`);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(
      `LARK_PUBLIC_URL 只应包含协议和域名（如 https://bot.example.com），收到 ${value}`,
    );
  }
  return url.origin;
}

function parseOAuthScopes(raw: string | undefined): string[] {
  const value = (raw ?? '').trim();
  const scopes = value
    ? value.split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean)
    : [
        'im:message:readonly',
        'im:message.group_msg:get_as_user',
        'im:message.p2p_msg:get_as_user',
        'offline_access',
      ];
  for (const required of [
    'im:message:readonly',
    'im:message.group_msg:get_as_user',
    'im:message.p2p_msg:get_as_user',
  ]) {
    if (!scopes.includes(required)) scopes.push(required);
  }
  if (!scopes.includes('offline_access')) scopes.push('offline_access');
  return [...new Set(scopes)];
}

function parseAppLinkMode(raw: string | undefined): AppLinkMode {
  const value = (raw ?? 'sidebar-semi').trim();
  if (value === 'sidebar-semi' || value === 'window' || value === 'appCenter') return value;
  throw new Error(`LARK_OAUTH_APPLINK_MODE 只支持 sidebar-semi / window / appCenter，收到 ${raw}`);
}

function parseGroupMode(raw: string | undefined): GroupMode {
  const value = (raw ?? 'mention').trim().toLowerCase();
  if (value === 'mention' || value === 'all') return value;
  throw new Error(`LARK_GROUP_MODE 只支持 mention / all，收到 ${raw}`);
}

function parseReplyFormat(raw: string | undefined): ReplyFormat {
  const value = (raw ?? 'auto').trim().toLowerCase();
  if (value === 'auto' || value === 'text' || value === 'card') return value;
  throw new Error(`LARK_REPLY_FORMAT 只支持 auto / text / card，收到 ${raw}`);
}

function normalizePath(raw: string): string {
  const value = raw.trim() || '/webhook';
  return value.startsWith('/') ? value : `/${value}`;
}

/** `LARK_MEDIA_DIRS` 用系统路径分隔符（Linux 上是 `:`）分隔。 */
function splitPaths(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths.map((item) => path.resolve(item)))];
}

function isLocalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function parseCompat(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('PI_COMPAT_JSON 需要是 JSON 对象，例如 {"supportsStrictMode":false}');
  }
}
