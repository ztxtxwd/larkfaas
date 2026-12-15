export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_KEY_RE = /^(authorization|app_?secret|tenant_access_token|access_token|api_?key|token|secret|password|verification_?token|encrypt_?key)$/i;

/**
 * 归一化（去下划线/连字符、转小写）后的敏感键名集合，
 * 覆盖 camelCase 写法（apiKey/appSecret/accessToken/refreshToken/secretKey…），
 * 这些名字光靠 SECRET_KEY_RE 的 snake_case 精确匹配会全部漏过。
 */
const SECRET_KEYS_NORMALIZED = new Set([
  'authorization',
  'appsecret',
  'tenantaccesstoken',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'xapikey',
  'token',
  'secret',
  'secretkey',
  'clientsecret',
  'password',
  'verificationtoken',
  'encryptkey',
  'devicecode',
  'privatekey',
  'sessiontoken',
  'authtoken',
  'bearertoken',
]);

const SECRET_KEY_CACHE = new Map<string, boolean>();

function isSecretKey(key: string): boolean {
  const cached = SECRET_KEY_CACHE.get(key);
  if (cached !== undefined) return cached;
  const result =
    SECRET_KEY_RE.test(key) || SECRET_KEYS_NORMALIZED.has(key.toLowerCase().replace(/[-_]/g, ''));
  if (SECRET_KEY_CACHE.size < 512) SECRET_KEY_CACHE.set(key, result);
  return result;
}

export type LogFields = Record<string, unknown>;

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 4) return '[deep]';
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(typeof (value as { code?: unknown }).code !== 'undefined'
        ? { code: (value as { code?: unknown }).code }
        : {}),
      stack: value.stack,
    };
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSecretKey(key) ? '[redacted]' : redactValue(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 4000) return `${value.slice(0, 4000)}…`;
  return value;
}

/**
 * 极简结构化日志。单实例 FaaS 里直接落到 stdout/stderr，
 * 平台侧再收集即可；不引第三方日志库。
 */
export class Logger {
  constructor(
    private readonly level: LogLevel = 'info',
    private readonly base: LogFields = {},
  ) {}

  child(fields: LogFields): Logger {
    return new Logger(this.level, { ...this.base, ...fields });
  }

  debug(message: string, fields?: LogFields): void {
    this.write('debug', message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.write('info', message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.write('warn', message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.write('error', message, fields);
  }

  private write(level: LogLevel, message: string, fields?: LogFields): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return;
    const line = {
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...redactValue({ ...this.base, ...(fields ?? {}) }, 0) as LogFields,
    };
    const text = JSON.stringify(line);
    if (level === 'warn' || level === 'error') process.stderr.write(`${text}\n`);
    else process.stdout.write(`${text}\n`);
  }
}

export function parseLogLevel(raw: string | undefined): LogLevel {
  const value = (raw ?? 'info').toLowerCase();
  return value === 'debug' || value === 'warn' || value === 'error' ? value : 'info';
}
