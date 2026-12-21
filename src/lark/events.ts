import {
  createDecipheriv,
  createHash,
  timingSafeEqual,
} from 'node:crypto';
import { Logger } from '../utils/log.js';
import type { LarkEventEnvelope } from './types.js';

export type IncomingHeaders = Record<string, string | string[] | undefined>;

export interface LarkEventVerifierOptions {
  encryptKey?: string;
  verificationToken?: string;
  /** 拒绝过旧的请求，0 表示不检查。默认 10 分钟。 */
  maxAgeSec?: number;
  logger: Logger;
}

export type VerifiedLarkRequest =
  | { kind: 'challenge'; challenge: string; payload: LarkEventEnvelope }
  | { kind: 'event'; payload: LarkEventEnvelope; eventId?: string; eventType?: string };

export class LarkSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LarkSignatureError';
  }
}

/**
 * 飞书事件订阅（HTTP 回调）的验签 + 解密。
 *
 * - 配置 Encrypt Key 时：X-Lark-Signature = sha256(timestamp + nonce + encrypt_key + rawBody)
 * - 加密体：AES-256-CBC；key = sha256(encrypt_key)；iv = 密文前 16 字节；PKCS7 填充。
 * - 未配置 Encrypt Key 时退化为 Verification Token 校验。
 */
export class LarkEventVerifier {
  private readonly encryptKey?: string;
  private readonly aesKey?: Buffer;
  private readonly verificationTokenBuf?: Buffer;
  private readonly maxAgeSec: number;
  private readonly logger: Logger;

  constructor(options: LarkEventVerifierOptions) {
    this.encryptKey = options.encryptKey;
    this.aesKey = options.encryptKey
      ? createHash('sha256').update(options.encryptKey, 'utf8').digest()
      : undefined;
    this.verificationTokenBuf = options.verificationToken
      ? Buffer.from(options.verificationToken, 'utf8')
      : undefined;
    this.maxAgeSec = options.maxAgeSec ?? 600;
    this.logger = options.logger;
    if (!this.encryptKey && !this.verificationTokenBuf) {
      this.logger.warn('未配置 LARK_ENCRYPT_KEY / LARK_VERIFICATION_TOKEN，webhook 将不做来源校验');
    }
  }

  verify(rawBody: Buffer, headers: IncomingHeaders): VerifiedLarkRequest {
    if (this.encryptKey) this.verifySignature(rawBody, headers);

    let payload = parseJsonString(rawBody.toString('utf8'));
    if (!payload) throw new LarkSignatureError('请求体不是合法 JSON');

    if (typeof payload.encrypt === 'string') {
      if (!this.aesKey) throw new LarkSignatureError('收到加密事件，但未配置 LARK_ENCRYPT_KEY');
      const decrypted = this.decrypt(payload.encrypt);
      payload = parseJsonString(decrypted);
      if (!payload) throw new LarkSignatureError('解密后的请求体不是合法 JSON');
    }

    // URL 校验事件不携带 header.token，顶层 token 用于确认应用归属。
    const token = payload.header?.token ?? payload.token;
    if (this.verificationTokenBuf) {
      if (typeof token !== 'string' || !safeEqualBuffer(Buffer.from(token, 'utf8'), this.verificationTokenBuf)) {
        throw new LarkSignatureError('Verification Token 不匹配');
      }
    }

    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { kind: 'challenge', challenge: payload.challenge, payload };
    }

    const header = payload.header;
    if (!header?.event_type && !payload.event && !isCardActionPayload(payload)) {
      throw new LarkSignatureError('无法识别的事件体');
    }
    return {
      kind: 'event',
      payload,
      eventId: header?.event_id,
      eventType:
        header?.event_type ??
        (isCardActionPayload(payload) ? 'card.action.trigger' : undefined),
    };
  }

  private verifySignature(rawBody: Buffer, headers: IncomingHeaders): void {
    const timestamp = getHeader(headers, 'x-lark-request-timestamp');
    const nonce = getHeader(headers, 'x-lark-request-nonce');
    const signature = getHeader(headers, 'x-lark-signature');
    if (!timestamp || !nonce || !signature) {
      throw new LarkSignatureError('缺少飞书签名请求头');
    }
    const ts = Number(timestamp);
    if (this.maxAgeSec > 0) {
      if (!Number.isFinite(ts)) throw new LarkSignatureError('签名时间戳非法');
      const age = Math.abs(Date.now() / 1000 - ts);
      if (age > this.maxAgeSec) throw new LarkSignatureError('请求已过期');
    }
    const expected = createHash('sha256')
      .update(timestamp + nonce + this.encryptKey)
      .update(rawBody)
      .digest('hex');
    if (!safeEqual(expected, signature)) throw new LarkSignatureError('飞书签名校验失败');
  }

  decrypt(encrypted: string): string {
    if (!this.aesKey) throw new LarkSignatureError('未配置 Encrypt Key');
    const raw = Buffer.from(encrypted, 'base64');
    if (raw.length <= 16 || (raw.length - 16) % 16 !== 0) {
      throw new LarkSignatureError('加密事件长度非法');
    }
    const iv = raw.subarray(0, 16);
    const ciphertext = raw.subarray(16);
    const decipher = createDecipheriv('aes-256-cbc', this.aesKey, iv);
    decipher.setAutoPadding(true);
    return decipher.update(ciphertext, undefined, 'utf8') + decipher.final('utf8');
  }
}


/** 判断是否是卡片回调（新版 card.action.trigger 或旧版扁平卡片回调）。 */
export function isCardActionPayload(payload: Record<string, unknown>): boolean {
  const header = payload.header as Record<string, unknown> | undefined;
  if (header?.event_type === 'card.action.trigger') return true;
  const action = payload.action;
  if (!action || typeof action !== 'object') return false;
  return Boolean(
    payload.open_message_id ||
      payload.open_chat_id ||
      payload.open_id ||
      payload.user_id ||
      payload.token,
  );
}

function getHeader(headers: IncomingHeaders, lower: string): string | undefined {
  const direct = headers[lower];
  if (direct !== undefined) return Array.isArray(direct) ? direct[0] : direct;
  for (const key in headers) {
    if (key.toLowerCase() !== lower) continue;
    const value = headers[key];
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function safeEqualBuffer(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseJsonString(raw: string): LarkEventEnvelope | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return undefined;
    return value as LarkEventEnvelope;
  } catch {
    return undefined;
  }
}
