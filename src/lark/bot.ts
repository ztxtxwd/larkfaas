import { LarkHttpClient } from './client.js';
import type { LarkBotInfo } from './types.js';
import { Logger } from '../utils/log.js';

interface RawBotInfoResponse {
  code: number;
  msg?: string;
  bot?: {
    app_name?: string;
    avatar_url?: string;
    open_id?: string;
  };
  data?: {
    bot?: {
      app_name?: string;
      avatar_url?: string;
      open_id?: string;
    };
  };
}

/** 机器人自身信息：启动时拿 open_id / 名称，用于识别 @ 和自身消息。 */
export class LarkBotApi {
  constructor(
    private readonly client: LarkHttpClient,
    private readonly logger: Logger,
  ) {}

  async getInfo(): Promise<LarkBotInfo | undefined> {
    try {
      const payload = await this.client.request<RawBotInfoResponse>({
        method: 'GET',
        path: '/bot/v3/info',
        // 启动路径上的探测，别让网络抖动拖慢冷启动。
        timeoutMs: 5_000,
        retries: 0,
      });
      const bot = payload.bot ?? payload.data?.bot;
      if (!bot) return undefined;
      return {
        ...(bot.open_id ? { openId: bot.open_id } : {}),
        ...(bot.app_name ? { appName: bot.app_name } : {}),
        ...(bot.avatar_url ? { avatarUrl: bot.avatar_url } : {}),
      };
    } catch (error) {
      this.logger.warn('获取机器人信息失败（不影响启动）', {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }
}
