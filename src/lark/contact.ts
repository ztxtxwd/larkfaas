import { LarkHttpClient } from './client.js';
import type { LarkUserInfo } from './types.js';
import { TtlCache } from '../utils/async.js';
import { Logger } from '../utils/log.js';

interface RawBatchUsersResponse {
  code: number;
  msg?: string;
  data?: {
    items?: Array<{
      open_id?: string;
      name?: string;
      en_name?: string;
      avatar_url?: string;
    }>;
  };
}

/**
 * 联系人昵称解析。可能没有 contact:user.base:readonly 权限，
 * 失败时安静降级成「用户(open_id 前缀)」，并在冷却期内不再请求。
 */
export class LarkContactApi {
  private readonly cache = new TtlCache<string, string>(60 * 60 * 1000, 2000);
  private disabledUntil = 0;

  constructor(
    private readonly client: LarkHttpClient,
    private readonly logger: Logger,
  ) {}

  async getUserName(openId: string | undefined): Promise<string | undefined> {
    if (!openId) return undefined;
    const cached = this.cache.get(openId);
    if (cached) return cached;
    const names = await this.getUserNames([openId]);
    return names.get(openId);
  }

  async getUserNames(openIds: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const missing: string[] = [];
    for (const openId of new Set(openIds)) {
      if (!openId) continue;
      const cached = this.cache.get(openId);
      if (cached) result.set(openId, cached);
      else missing.push(openId);
    }
    if (missing.length === 0) return result;
    if (Date.now() < this.disabledUntil) return result;

    for (let i = 0; i < missing.length; i += 50) {
      const chunk = missing.slice(i, i + 50);
      try {
        const payload = await this.client.request<RawBatchUsersResponse>({
          method: 'GET',
          path: '/contact/v3/users/batch',
          query: { user_ids: chunk, user_id_type: 'open_id' },
        });
        for (const item of payload.data?.items ?? []) {
          if (!item.open_id || !item.name) continue;
          this.cache.set(item.open_id, item.name);
          result.set(item.open_id, item.name);
        }
      } catch (error) {
        this.disabledUntil = Date.now() + 5 * 60 * 1000;
        this.logger.warn('解析用户昵称失败，5 分钟内不再尝试', {
          count: chunk.length,
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      }
    }
    return result;
  }

  /** 批量版，保留接口给需要更多字段的场景。 */
  async getUsers(openIds: string[]): Promise<LarkUserInfo[]> {
    const payload = await this.client.request<RawBatchUsersResponse>({
      method: 'GET',
      path: '/contact/v3/users/batch',
      query: { user_ids: [...new Set(openIds)], user_id_type: 'open_id' },
    });
    return (payload.data?.items ?? []).flatMap((item) =>
      item.open_id
        ? [
            {
              openId: item.open_id,
              ...(item.name ? { name: item.name } : {}),
              ...(item.en_name ? { enName: item.en_name } : {}),
              ...(item.avatar_url ? { avatarUrl: item.avatar_url } : {}),
            },
          ]
        : [],
    );
  }
}
