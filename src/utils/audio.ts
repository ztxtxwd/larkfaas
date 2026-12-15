import type { Logger } from './log.js';

/** OpenAI / OpenRouter 兼容转写接口常用的音频格式。 */
export type AudioFormat = 'wav' | 'mp3' | 'ogg' | 'flac' | 'm4a' | 'webm' | 'aac' | 'amr' | 'opus';

const CONTENT_TYPE_FORMATS: Record<string, AudioFormat> = {
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/webm': 'webm',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'audio/x-amr': 'amr',
};

const EXTENSION_FORMATS: Record<string, AudioFormat> = {
  wav: 'wav',
  mp3: 'mp3',
  ogg: 'ogg',
  oga: 'ogg',
  opus: 'ogg',
  flac: 'flac',
  m4a: 'm4a',
  mp4: 'm4a',
  webm: 'webm',
  aac: 'aac',
  amr: 'amr',
};

/**
 * 根据 magic bytes 判断音频格式。
 *
 * 飞书语音消息下载下来是 Ogg Opus（`OggS`），而且
 * `downloadResource` 的 content-type 经常是 application/octet-stream，
 * 所以不能只信 header。
 */
export function detectAudioFormat(buffer: Buffer): AudioFormat | undefined {
  if (buffer.length < 4) return undefined;
  const ascii = (start: number, end: number): string => buffer.subarray(start, end).toString('ascii');

  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 4) === 'fLaC') return 'flac';
  if (ascii(0, 3) === 'ID3') return 'mp3';
  if (ascii(4, 8) === 'ftyp') return 'm4a';
  if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'webm';
  }
  if (ascii(0, 5) === '#!AMR') return 'amr';
  // MPEG audio / ADTS 帧头：0xFF 0xEx / 0xFx。两者都按 mp3/aac 的常见容器头处理。
  if (buffer[0] === 0xff && buffer[1] !== undefined && (buffer[1] & 0xe0) === 0xe0) {
    const layer = (buffer[1] >> 1) & 0x03;
    return layer === 0 ? 'aac' : 'mp3';
  }
  return undefined;
}

export function audioFormatFromContentType(contentType: string | undefined): AudioFormat | undefined {
  const normalized = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  return CONTENT_TYPE_FORMATS[normalized];
}

export function audioFormatFromFileName(fileName: string | undefined): AudioFormat | undefined {
  const ext = fileName?.split('.').pop()?.trim().toLowerCase() ?? '';
  return EXTENSION_FORMATS[ext];
}

export interface AudioFormatHints {
  buffer: Buffer;
  contentType?: string;
  fileName?: string;
}

/** magic bytes 优先，其次 content-type，最后文件名后缀。 */
export function inferAudioFormat(hints: AudioFormatHints): AudioFormat | undefined {
  return (
    detectAudioFormat(hints.buffer) ??
    audioFormatFromContentType(hints.contentType) ??
    audioFormatFromFileName(hints.fileName)
  );
}

export interface AudioTranscriberOptions {
  /** 没有 key 时 transcriber 处于关闭状态，不会发请求。 */
  apiKey?: string;
  /** OpenAI 兼容网关地址；默认 https://openrouter.ai/api/v1。 */
  baseUrl: string;
  /** 转写模型，默认 qwen/qwen3-asr-0.6b。 */
  model: string;
  /** 可选语言提示（ISO 639-1，如 zh / en）；不传由模型自动判断。 */
  language?: string;
  timeoutMs?: number;
  logger?: Logger;
  /** 测试注入。 */
  fetchImpl?: typeof fetch;
}

export interface TranscribeOptions {
  contentType?: string;
  fileName?: string;
  /** 显式指定格式时跳过探测。 */
  format?: AudioFormat;
}

export interface TranscriptionResult {
  text: string;
  format: AudioFormat;
  seconds?: number;
  cost?: number;
  usage?: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * 通过 OpenAI 兼容的 `/audio/transcriptions` 接口把语音转成文本。
 *
 * 默认配置对应 OpenRouter 的 qwen3-asr；请求体使用 base64 JSON，
 * 避免 multipart 的 25MB 限制和 FormData 兼容问题。
 */
export class AudioTranscriber {
  readonly enabled: boolean;
  readonly model: string;
  private readonly apiKey?: string;
  private readonly endpoint: string;
  private readonly language?: string;
  private readonly timeoutMs: number;
  private readonly logger?: Logger;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AudioTranscriberOptions) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.enabled = Boolean(this.apiKey);
    this.model = options.model;
    this.endpoint = transcriptionEndpoint(options.baseUrl);
    this.language = options.language?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async transcribe(buffer: Buffer, options: TranscribeOptions = {}): Promise<TranscriptionResult> {
    if (!this.apiKey) throw new Error('未配置 STT_API_KEY，语音转写不可用');
    if (buffer.length === 0) throw new Error('音频内容为空');

    const format =
      options.format ??
      inferAudioFormat({
        buffer,
        ...(options.contentType ? { contentType: options.contentType } : {}),
        ...(options.fileName ? { fileName: options.fileName } : {}),
      });
    if (!format) throw new Error('无法识别音频格式（支持 wav/mp3/ogg/flac/m4a/webm/aac/amr）');

    const started = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'larkfaas',
        },
        body: JSON.stringify({
          model: this.model,
          input_audio: { data: buffer.toString('base64'), format },
          ...(this.language ? { language: this.language } : {}),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(
        `语音转写请求失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const raw = await response.text();
    if (!response.ok) {
      throw new Error(
        `语音转写失败（HTTP ${response.status}）：${extractApiError(raw) ?? truncate(raw, 300)}`,
      );
    }

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new Error(`语音转写响应不是合法 JSON：${truncate(raw, 300)}`);
    }
    if (typeof payload.text !== 'string') {
      throw new Error(`语音转写响应缺少 text 字段：${truncate(raw, 300)}`);
    }

    const usage =
      payload.usage && typeof payload.usage === 'object' && !Array.isArray(payload.usage)
        ? (payload.usage as Record<string, unknown>)
        : undefined;
    const seconds = numberOrUndefined(usage?.seconds);
    const cost = numberOrUndefined(usage?.cost);

    this.logger?.debug('audio transcribed', {
      model: this.model,
      format,
      bytes: buffer.length,
      chars: payload.text.length,
      elapsedMs: Date.now() - started,
      ...(seconds !== undefined ? { seconds } : {}),
      ...(cost !== undefined ? { cost } : {}),
    });

    return {
      text: payload.text,
      format,
      ...(seconds !== undefined ? { seconds } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(usage ? { usage } : {}),
    };
  }
}

function transcriptionEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('STT_BASE_URL 不能为空');
  return trimmed.endsWith('/audio/transcriptions')
    ? trimmed
    : `${trimmed}/audio/transcriptions`;
}

function extractApiError(raw: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const error = record.error;
      if (error && typeof error === 'object' && !Array.isArray(error)) {
        const message = (error as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) return message.trim();
      }
      if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
    }
  } catch {
    // fall through
  }
  return undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}
