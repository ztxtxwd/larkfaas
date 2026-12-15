import { LarkHttpClient } from './client.js';
import type { LarkChatInfo } from './types.js';

interface RawChatResponse {
  code: number;
  msg?: string;
  data?: {
    chat_id?: string;
    name?: string;
    description?: string;
    chat_mode?: string;
    chat_type?: string;
  };
}

/** 群/单聊信息，用于给模型提供「当前在哪个群」的上下文。 */
export class LarkChatApi {
  constructor(private readonly client: LarkHttpClient) {}

  async getInfo(chatId: string): Promise<LarkChatInfo> {
    const payload = await this.client.request<RawChatResponse>({
      method: 'GET',
      path: `/im/v1/chats/${encodeURIComponent(chatId)}`,
    });
    const data = payload.data ?? {};
    return {
      chatId: data.chat_id ?? chatId,
      ...(data.name ? { name: data.name } : {}),
      ...(data.description ? { description: data.description } : {}),
      ...(data.chat_mode ? { chatMode: data.chat_mode } : {}),
      ...(data.chat_type ? { chatType: data.chat_type } : {}),
    };
  }
}
