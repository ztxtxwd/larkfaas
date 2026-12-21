import { randomBytes } from 'node:crypto';
import type { LangfuseConfig } from '../config.js';
import { LARKFAAS_VERSION } from '../version.js';
import { errorMessage } from '../utils/async.js';
import type { Logger } from '../utils/log.js';

/**
 * 轻量 Langfuse 上报：直接走 OTLP/HTTP，不依赖 langfuse SDK。
 *
 * Langfuse v4 的 events-only 写入模式不再接受 /api/public/ingestion 里的
 * trace-create / generation-create 事件，官方推荐路径是 OTLP：
 *   POST {LANGFUSE_HOST}/api/public/otel/v1/traces
 * 使用 Basic auth（public key:secret key），body 为 OTLP JSON。
 *
 * 语义约定（Langfuse v4）：
 * - 根 span 上的 langfuse.trace.name / langfuse.session.id / langfuse.user.id /
 *   langfuse.trace.tags 映射为 trace 属性；
 * - langfuse.observation.type=generation 的 span 映射为 generation；
 * - input/output/usage/cost 等都以 JSON 字符串放在 langfuse.observation.* 属性里。
 */

export type LangfuseLevel = 'DEFAULT' | 'DEBUG' | 'WARNING' | 'ERROR';

export interface LangfuseUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
}

export interface TraceStartOptions {
  name: string;
  sessionId?: string;
  userId?: string;
  input?: unknown;
  metadata?: Record<string, unknown>;
  tags?: string[];
}

export interface TraceEndOptions {
  output?: unknown;
  level?: LangfuseLevel;
  statusMessage?: string;
}

export interface GenerationStartOptions {
  name?: string;
  model?: string;
  input?: unknown;
  modelParameters?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface GenerationEndOptions {
  output?: unknown;
  usage?: LangfuseUsage;
  level?: LangfuseLevel;
  statusMessage?: string;
  metadata?: Record<string, unknown>;
}

export interface SpanStartOptions {
  name: string;
  input?: unknown;
  metadata?: Record<string, unknown>;
}

export interface SpanEndOptions {
  output?: unknown;
  level?: LangfuseLevel;
  statusMessage?: string;
  metadata?: Record<string, unknown>;
}

export interface LangfuseTracerOptions {
  config: LangfuseConfig;
  logger: Logger;
  /** 资源属性 service.name，默认 larkfaas。 */
  serviceName?: string;
  /** 资源属性 service.version。 */
  serviceVersion?: string;
  /** 测试注入用。 */
  fetchImpl?: FetchLike;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const SDK_NAME = 'larkfaas';
/** Langfuse 只把 scope.name 以 langfuse-sdk 开头的 span 当作 SDK span 解析（usage/cost 等）。 */
const LANGFUSE_SCOPE_NAME = 'langfuse-sdk-larkfaas';
const SDK_VERSION = LARKFAAS_VERSION;

interface ObservationState {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: 'span' | 'generation';
  readonly startMs: number;
  endMs?: number;
  finished: boolean;
  completionStartMs?: number;
  input?: unknown;
  output?: unknown;
  level: LangfuseLevel;
  statusMessage?: string;
  model?: string;
  modelParameters?: Record<string, unknown>;
  metadata: Record<string, unknown>;
  usage?: LangfuseUsage;
}

interface FinishOptions {
  output?: unknown;
  level?: LangfuseLevel;
  statusMessage?: string;
  metadata?: Record<string, unknown>;
  usage?: LangfuseUsage;
  completionStartMs?: number;
}

export class LangfuseGeneration {
  constructor(private readonly state: ObservationState) {}

  /** 记录首个 token 到达时间（TTFT）；重复调用只记第一次。 */
  startCompletion(at: number = Date.now()): void {
    if (this.state.completionStartMs === undefined) this.state.completionStartMs = at;
  }

  end(options: GenerationEndOptions = {}): void {
    finishObservation(this.state, options);
  }
}

export class LangfuseSpan {
  constructor(private readonly state: ObservationState) {}

  end(options: SpanEndOptions = {}): void {
    finishObservation(this.state, options);
  }
}

export class LangfuseTrace {
  readonly traceId: string;
  readonly startMs: number;
  private readonly root: ObservationState;
  private observations: ObservationState[] = [];
  private ended = false;
  private readonly traceOptions: TraceStartOptions;

  /** @internal 通过 LangfuseTracer.startTrace() 创建。 */
  constructor(
    private readonly tracer: LangfuseTracer,
    options: TraceStartOptions,
  ) {
    this.traceOptions = options;
    this.traceId = randomBytes(16).toString('hex');
    this.startMs = Date.now();
    this.root = {
      spanId: randomBytes(8).toString('hex'),
      name: options.name,
      kind: 'span',
      startMs: this.startMs,
      finished: false,
      level: 'DEFAULT',
      metadata: { ...options.metadata },
      ...(options.input !== undefined ? { input: options.input } : {}),
    };
  }

  /** @internal */
  addObservation(options: {
    name: string;
    kind: 'span' | 'generation';
    model?: string;
    input?: unknown;
    modelParameters?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }): ObservationState {
    const state: ObservationState = {
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: this.root.spanId,
      name: options.name,
      kind: options.kind,
      startMs: Date.now(),
      finished: false,
      level: 'DEFAULT',
      metadata: options.metadata ?? {},
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.input !== undefined ? { input: options.input } : {}),
      ...(options.modelParameters !== undefined
        ? { modelParameters: options.modelParameters }
        : {}),
    };
    this.observations.push(state);
    return state;
  }

  startGeneration(options: GenerationStartOptions = {}): LangfuseGeneration {
    return new LangfuseGeneration(
      this.addObservation({
        name: options.name ?? 'llm.chat',
        kind: 'generation',
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.modelParameters !== undefined
          ? { modelParameters: options.modelParameters }
          : {}),
        ...(options.metadata !== undefined ? { metadata: { ...options.metadata } } : {}),
      }),
    );
  }

  startSpan(options: SpanStartOptions): LangfuseSpan {
    return new LangfuseSpan(
      this.addObservation({
        name: options.name,
        kind: 'span',
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.metadata !== undefined ? { metadata: { ...options.metadata } } : {}),
      }),
    );
  }

  end(options: TraceEndOptions = {}): void {
    if (this.ended) return;
    this.ended = true;
    finishObservation(this.root, options);
    // 正常情况下子 observation 都已结束；进程被强杀/异常路径下兜底，避免永远挂起。
    for (const observation of this.observations) {
      if (!observation.finished) {
        finishObservation(observation, {
          level: 'WARNING',
          statusMessage: 'observation did not end before trace',
        });
      }
    }
    this.tracer.exportTrace(this);
  }

  /** @internal */
  buildPayload(serviceName: string, serviceVersion: string): Record<string, unknown> {
    const attributes: OtlpAttribute[] = [
      ...traceAttributes(this.traceOptions),
      // Langfuse 的语义约定把环境放在 langfuse.environment；resource 上的
      // deployment.environment 也保留，兼容标准 OTel 消费方。
      ...(this.tracer.environment
        ? [attr('langfuse.environment', this.tracer.environment)]
        : []),
      ...observationAttributes(this.root, this.tracer.maxChars),
    ];
    const spans: OtlpSpan[] = [this.toSpan(this.root, attributes)];
    for (const observation of this.observations) {
      spans.push(
        this.toSpan(observation, observationAttributes(observation, this.tracer.maxChars)),
      );
    }
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [
              attr('service.name', serviceName),
              attr('service.version', serviceVersion),
              ...(this.tracer.environment
                ? [attr('deployment.environment', this.tracer.environment)]
                : []),
              ...(this.tracer.release ? [attr('langfuse.release', this.tracer.release)] : []),
            ],
          },
          scopeSpans: [
            {
              scope: { name: LANGFUSE_SCOPE_NAME, version: SDK_VERSION },
              spans,
            },
          ],
        },
      ],
    };
  }

  private toSpan(observation: ObservationState, attributes: OtlpAttribute[]): OtlpSpan {
    return {
      traceId: this.traceId,
      spanId: observation.spanId,
      ...(observation.parentSpanId ? { parentSpanId: observation.parentSpanId } : {}),
      name: observation.name,
      kind: 1,
      startTimeUnixNano: toNanos(observation.startMs),
      endTimeUnixNano: toNanos(observation.endMs ?? Date.now()),
      attributes,
      status: {
        code: observation.level === 'ERROR' ? 2 : 1,
        ...(observation.statusMessage ? { message: observation.statusMessage } : {}),
      },
    };
  }
}

export class LangfuseTracer {
  readonly enabled: boolean;
  readonly maxChars: number;
  readonly environment?: string;
  readonly release?: string;
  private readonly config: LangfuseConfig;
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;
  private readonly serviceName: string;
  private readonly serviceVersion: string;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(options: LangfuseTracerOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.maxChars = options.config.maxChars;
    this.environment = options.config.environment ?? undefined;
    this.release = options.config.release ?? undefined;
    this.serviceName = options.serviceName?.trim() || SDK_NAME;
    this.serviceVersion = options.serviceVersion?.trim() || SDK_VERSION;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.enabled = Boolean(
      options.config.enabled && options.config.publicKey && options.config.secretKey,
    );
  }

  startTrace(options: TraceStartOptions): LangfuseTrace | undefined {
    if (!this.enabled) return undefined;
    return new LangfuseTrace(this, options);
  }

  /** @internal 由 LangfuseTrace.end() 调用；不阻塞调用方。 */
  exportTrace(trace: LangfuseTrace): void {
    if (!this.enabled) return;
    const payload = trace.buildPayload(this.serviceName, this.serviceVersion);
    let task: Promise<void>;
    task = this.send(payload)
      .catch((error) => {
        this.logger.warn('langfuse export failed', { error: errorMessage(error) });
      })
      .finally(() => {
        this.inFlight.delete(task);
      });
    this.inFlight.add(task);
  }

  /** 等待已排队的上报完成；进程退出前调用，避免丢最后几条 trace。 */
  async close(): Promise<void> {
    if (this.inFlight.size === 0) return;
    await Promise.allSettled([...this.inFlight]);
  }

  private async send(payload: Record<string, unknown>): Promise<void> {
    const publicKey = this.config.publicKey;
    const secretKey = this.config.secretKey;
    if (!publicKey || !secretKey) return;
    const authorization = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`;
    const response = await this.fetchImpl(`${this.config.host}/api/public/otel/v1/traces`, {
      method: 'POST',
      headers: {
        authorization,
        'content-type': 'application/json',
        'user-agent': `${SDK_NAME}/${SDK_VERSION}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    const body = await response.text().catch(() => '');
    if (!response.ok) {
      this.logger.warn('langfuse export rejected', {
        status: response.status,
        body: truncate(body, 300),
      });
      return;
    }
    if (this.config.debug) {
      this.logger.debug('langfuse trace exported', {
        status: response.status,
        response: truncate(body, 300),
      });
    }
  }
}

function finishObservation(state: ObservationState, options: FinishOptions): void {
  if (state.finished) return;
  state.finished = true;
  state.endMs = Date.now();
  if (options.output !== undefined) state.output = options.output;
  if (options.level !== undefined) state.level = options.level;
  if (options.statusMessage !== undefined) state.statusMessage = options.statusMessage;
  if (options.usage !== undefined) state.usage = options.usage;
  if (options.completionStartMs !== undefined) {
    state.completionStartMs = options.completionStartMs;
  }
  if (options.metadata) state.metadata = { ...state.metadata, ...options.metadata };
}

interface OtlpAttribute {
  key: string;
  value: { stringValue: string };
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

function attr(key: string, value: string): OtlpAttribute {
  return { key, value: { stringValue: value } };
}

function toNanos(ms: number): string {
  return (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
}

function traceAttributes(options: TraceStartOptions): OtlpAttribute[] {
  const attributes: OtlpAttribute[] = [attr('langfuse.trace.name', options.name)];
  if (options.sessionId) attributes.push(attr('langfuse.session.id', options.sessionId));
  if (options.userId) attributes.push(attr('langfuse.user.id', options.userId));
  if (options.tags && options.tags.length > 0) {
    attributes.push(attr('langfuse.trace.tags', JSON.stringify(options.tags)));
  }
  return attributes;
}

function observationAttributes(state: ObservationState, maxChars: number): OtlpAttribute[] {
  const attributes: OtlpAttribute[] = [];
  if (state.kind === 'generation') {
    attributes.push(attr('langfuse.observation.type', 'generation'));
    if (state.model) attributes.push(attr('langfuse.observation.model.name', state.model));
    if (state.modelParameters) {
      attributes.push(
        attr('langfuse.observation.model.parameters', stringify(state.modelParameters, maxChars)),
      );
    }
    if (state.completionStartMs !== undefined) {
      // Langfuse 3.88 直接 JSON.parse 这个属性；裸 ISO 字符串会让 TTFT 变成 null。
      // 传 JSON 编码后的字符串（即带引号的 ISO），新版 Langfuse 同样兼容。
      attributes.push(
        attr(
          'langfuse.observation.completion_start_time',
          JSON.stringify(new Date(state.completionStartMs).toISOString()),
        ),
      );
    }
    const usage = usageDetails(state.usage);
    if (usage) {
      attributes.push(attr('langfuse.observation.usage_details', JSON.stringify(usage)));
    }
    const cost = costDetails(state.usage);
    if (cost) {
      attributes.push(attr('langfuse.observation.cost_details', JSON.stringify(cost)));
    }
  }
  if (state.input !== undefined) {
    attributes.push(attr('langfuse.observation.input', stringify(state.input, maxChars)));
  }
  if (state.output !== undefined) {
    attributes.push(attr('langfuse.observation.output', stringify(state.output, maxChars)));
  }
  for (const [key, value] of Object.entries(state.metadata)) {
    if (value === undefined) continue;
    attributes.push(attr(`langfuse.observation.metadata.${key}`, stringify(value, maxChars)));
  }
  attributes.push(attr('langfuse.observation.level', state.level));
  if (state.statusMessage) {
    attributes.push(attr('langfuse.observation.status_message', state.statusMessage));
  }
  return attributes;
}

function usageDetails(usage: LangfuseUsage | undefined): Record<string, number> | undefined {
  if (!usage) return undefined;
  const details: Record<string, number> = {};
  if (isNumber(usage.input)) details.input = usage.input;
  if (isNumber(usage.output)) details.output = usage.output;
  // cache 为 0 时省略，避免 Langfuse 里出现一堆无意义的 cache 列。
  if (isNumber(usage.cacheRead) && usage.cacheRead > 0) {
    details.cache_read_input_tokens = usage.cacheRead;
  }
  if (isNumber(usage.cacheWrite) && usage.cacheWrite > 0) {
    details.cache_creation_input_tokens = usage.cacheWrite;
  }
  if (isNumber(usage.total)) {
    details.total = usage.total;
  } else if (Object.keys(details).length > 0) {
    details.total = Object.values(details).reduce((sum, value) => sum + value, 0);
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function costDetails(usage: LangfuseUsage | undefined): Record<string, number> | undefined {
  const cost = usage?.cost;
  if (!cost) return undefined;
  const details: Record<string, number> = {};
  if (isNumber(cost.input) && cost.input > 0) details.input = cost.input;
  if (isNumber(cost.output) && cost.output > 0) details.output = cost.output;
  if (isNumber(cost.cacheRead) && cost.cacheRead > 0) {
    details.cache_read_input_tokens = cost.cacheRead;
  }
  if (isNumber(cost.cacheWrite) && cost.cacheWrite > 0) {
    details.cache_creation_input_tokens = cost.cacheWrite;
  }
  if (isNumber(cost.total) && cost.total > 0) {
    details.total = cost.total;
  } else {
    const total = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite]
      .filter(isNumber)
      .reduce((sum, value) => sum + value, 0);
    if (total > 0) details.total = total;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function stringify(value: unknown, maxChars: number): string {
  if (typeof value === 'string') return truncate(value, maxChars);
  let text: string;
  try {
    const json = JSON.stringify(value);
    text = typeof json === 'string' ? json : String(value);
  } catch {
    text = String(value);
  }
  return truncate(text, maxChars);
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`;
}

/** 把 pi-ai 的 LLM 上下文转换成 Langfuse 可读的 JSON；图片去掉 base64 数据。 */
export function serializeLlmMessages(
  messages: readonly unknown[],
  maxChars: number,
): unknown[] {
  return messages.map((raw) => {
    if (!raw || typeof raw !== 'object') {
      return { role: 'unknown', content: truncate(String(raw), maxChars) };
    }
    const message = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {
      role: typeof message.role === 'string' ? message.role : 'unknown',
    };
    if (message.content !== undefined) out.content = serializeContent(message.content, maxChars);
    if (typeof message.toolName === 'string') out.toolName = message.toolName;
    if (typeof message.toolCallId === 'string') out.toolCallId = message.toolCallId;
    if (typeof message.isError === 'boolean') out.isError = message.isError;
    return out;
  });
}

/** 模型回复的 output 表示（保留 text/thinking/toolCall，去掉图片原始数据）。 */
export function serializeAssistantMessage(
  message: unknown,
  maxChars: number,
): Record<string, unknown> {
  const raw =
    message && typeof message === 'object' ? (message as Record<string, unknown>) : {};
  return {
    role: 'assistant',
    content: serializeContent(raw.content, maxChars),
    ...(typeof raw.stopReason === 'string' ? { stopReason: raw.stopReason } : {}),
    ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
    ...(typeof raw.errorMessage === 'string' ? { errorMessage: raw.errorMessage } : {}),
  };
}

/** 工具执行结果；content 里的图片只保留类型，details 超长时转成截断字符串。 */
export function serializeToolResult(result: unknown, maxChars: number): unknown {
  if (!result || typeof result !== 'object') {
    return truncate(String(result), maxChars);
  }
  const raw = result as Record<string, unknown>;
  return {
    ...(raw.content !== undefined ? { content: serializeContent(raw.content, maxChars) } : {}),
    ...(raw.details !== undefined ? { details: boundedValue(raw.details, maxChars) } : {}),
    ...(typeof raw.isError === 'boolean' ? { isError: raw.isError } : {}),
  };
}

/** pi-ai Usage → Langfuse usage（input 不含 cache 读写，分别映射到 cache_* token）。 */
export function toLangfuseUsage(usage: unknown): LangfuseUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const raw = usage as Record<string, unknown>;
  const cost =
    raw.cost && typeof raw.cost === 'object' ? (raw.cost as Record<string, unknown>) : undefined;
  const out: LangfuseUsage = {
    ...(isNumber(raw.input) ? { input: raw.input } : {}),
    ...(isNumber(raw.output) ? { output: raw.output } : {}),
    ...(isNumber(raw.cacheRead) ? { cacheRead: raw.cacheRead } : {}),
    ...(isNumber(raw.cacheWrite) ? { cacheWrite: raw.cacheWrite } : {}),
    ...(isNumber(raw.totalTokens)
      ? { total: raw.totalTokens }
      : isNumber(raw.total)
        ? { total: raw.total }
        : {}),
  };
  if (cost) {
    const mapped: NonNullable<LangfuseUsage['cost']> = {
      ...(isNumber(cost.input) ? { input: cost.input } : {}),
      ...(isNumber(cost.output) ? { output: cost.output } : {}),
      ...(isNumber(cost.cacheRead) ? { cacheRead: cost.cacheRead } : {}),
      ...(isNumber(cost.cacheWrite) ? { cacheWrite: cost.cacheWrite } : {}),
      ...(isNumber(cost.total) ? { total: cost.total } : {}),
    };
    if (Object.keys(mapped).length > 0) out.cost = mapped;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function serializeContent(content: unknown, maxChars: number): unknown {
  if (typeof content === 'string') return truncate(content, maxChars);
  if (!Array.isArray(content)) return boundedValue(content, maxChars);
  return content.map((block) => {
    if (!block || typeof block !== 'object') return truncate(String(block), maxChars);
    const raw = block as Record<string, unknown>;
    switch (raw.type) {
      case 'text':
        return { type: 'text', text: truncate(asString(raw.text), maxChars) };
      case 'thinking':
        return { type: 'thinking', text: truncate(asString(raw.text), maxChars) };
      case 'image':
        return {
          type: 'image',
          // 不上传 base64，避免 trace 体积失控。
          mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : undefined,
          omitted: true,
        };
      case 'toolCall':
        return {
          type: 'toolCall',
          id: typeof raw.id === 'string' ? raw.id : undefined,
          name: typeof raw.name === 'string' ? raw.name : undefined,
          arguments: boundedValue(raw.arguments, maxChars),
        };
      default:
        return { type: typeof raw.type === 'string' ? raw.type : 'unknown' };
    }
  });
}

function boundedValue(value: unknown, maxChars: number): unknown {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return truncate(value, maxChars);
  const text = stringify(value, maxChars);
  return text.length <= maxChars ? value : text;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined ? '' : String(value);
}
