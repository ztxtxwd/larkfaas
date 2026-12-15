import { createD1, type D1, type D1Database } from '@larkflare/d1';
import { errorMessage } from '../utils/async.js';
import type { Logger } from '../utils/log.js';

/** 存在 larkflare D1（底层是飞书多维表格）里的用户 token。 */
export interface StoredUserToken {
  openId: string;
  name?: string;
  accessToken: string;
  refreshToken: string;
  /** 毫秒时间戳。 */
  expiresAt: number;
  /** 毫秒时间戳。 */
  refreshExpiresAt: number;
  scope?: string;
  updatedAt: number;
}

export interface UserTokenStore {
  get(openId: string): Promise<StoredUserToken | undefined>;
  put(token: StoredUserToken): Promise<void>;
  delete(openId: string): Promise<void>;
  close(): Promise<void>;
}

export interface LarkflareTokenStoreOptions {
  appId: string;
  appSecret: string;
  domain: string;
  database: string;
  fetch?: typeof fetch;
  logger?: Logger;
}

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS oauth_tokens (
    open_id TEXT PRIMARY KEY,
    name TEXT,
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    refresh_expires_at INTEGER NOT NULL,
    scope TEXT,
    updated_at INTEGER NOT NULL
  )
`;

/**
 * 用 @larkflare/d1 把用户 token 存到飞书多维表格。
 *
 * 懒初始化：第一次读写时才创建 D1 客户端和表。首次创建 Base 可能需要
 * 几十秒（Bitable 建库建表），之后的查询通常在 1 秒内。
 */
export class LarkflareTokenStore implements UserTokenStore {
  private d1?: D1;
  private database?: D1Database;
  private initPromise?: Promise<D1Database>;

  constructor(private readonly options: LarkflareTokenStoreOptions) {}

  async get(openId: string): Promise<StoredUserToken | undefined> {
    const db = await this.ensure();
    const row = await db
      .prepare(
        'SELECT open_id, name, access_token, refresh_token, expires_at, refresh_expires_at, scope, updated_at FROM oauth_tokens WHERE open_id = ?',
      )
      .bind(openId)
      .first<Record<string, unknown>>();
    return row ? rowToToken(row) : undefined;
  }

  async put(token: StoredUserToken): Promise<void> {
    const db = await this.ensure();
    const update = () =>
      db
        .prepare(
          'UPDATE oauth_tokens SET name = ?, access_token = ?, refresh_token = ?, expires_at = ?, refresh_expires_at = ?, scope = ?, updated_at = ? WHERE open_id = ?',
        )
        .bind(
          token.name ?? null,
          token.accessToken,
          token.refreshToken,
          token.expiresAt,
          token.refreshExpiresAt,
          token.scope ?? null,
          token.updatedAt,
          token.openId,
        )
        .run();
    // 先 UPDATE（命中行即完成更新），未命中才 INSERT；这替代了原来
    // SELECT-then-INSERT/UPDATE 的非原子写法，并发 put 不再撞 PRIMARY KEY。
    // 注：已装的 @larkflare/d1@0.1.1 解析器不支持 INSERT ... ON CONFLICT
    // DO UPDATE（ trailing 子句会抛 D1SyntaxError），故用这条等价路径：
    // 两方都 UPDATE 未命中时至多一方 INSERT 成功，另一方在 UNIQUE 冲突后
    // 补一次 UPDATE 收敛成一行，后写者胜出。
    const updated = await update();
    if (updated.meta.changes > 0) return;
    try {
      await db
        .prepare(
          'INSERT INTO oauth_tokens (open_id, name, access_token, refresh_token, expires_at, refresh_expires_at, scope, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          token.openId,
          token.name ?? null,
          token.accessToken,
          token.refreshToken,
          token.expiresAt,
          token.refreshExpiresAt,
          token.scope ?? null,
          token.updatedAt,
        )
        .run();
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      const retried = await update();
      if (retried.meta.changes === 0) throw error;
    }
  }

  async delete(openId: string): Promise<void> {
    const db = await this.ensure();
    await db.prepare('DELETE FROM oauth_tokens WHERE open_id = ?').bind(openId).run();
  }

  async close(): Promise<void> {
    const d1 = this.d1;
    this.d1 = undefined;
    this.database = undefined;
    this.initPromise = undefined;
    if (d1) {
      try {
        await d1.close();
      } catch (error) {
        this.options.logger?.warn('larkflare store close failed', {
          error: errorMessage(error),
        });
      }
    }
  }

  private async ensure(): Promise<D1Database> {
    if (this.database) return this.database;
    if (!this.initPromise) {
      this.initPromise = this.init().catch((error) => {
        this.initPromise = undefined;
        throw error;
      });
    }
    return this.initPromise;
  }

  private async init(): Promise<D1Database> {
    const started = Date.now();
    this.options.logger?.info('larkflare token store initializing', {
      database: this.options.database,
    });
    const d1 = createD1({
      appId: this.options.appId,
      appSecret: this.options.appSecret,
      domain: this.options.domain,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    });
    const db = d1.database(this.options.database);
    await db.exec(CREATE_TABLE_SQL);
    this.d1 = d1;
    this.database = db;
    this.options.logger?.info('larkflare token store ready', {
      database: this.options.database,
      elapsedMs: Date.now() - started,
    });
    return db;
  }
}

function isUniqueConflict(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function rowToToken(row: Record<string, unknown>): StoredUserToken {
  return {
    openId: String(row.open_id ?? ''),
    ...(row.name ? { name: String(row.name) } : {}),
    accessToken: String(row.access_token ?? ''),
    refreshToken: String(row.refresh_token ?? ''),
    expiresAt: toNumber(row.expires_at) ?? 0,
    refreshExpiresAt: toNumber(row.refresh_expires_at) ?? 0,
    ...(row.scope ? { scope: String(row.scope) } : {}),
    updatedAt: toNumber(row.updated_at) ?? 0,
  };
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
