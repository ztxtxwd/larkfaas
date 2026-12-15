import type { AuthorizationStart } from './service.js';

export interface LoginCardOptions {
  /** 卡片正文开头的一句话，用来说明为什么需要授权。 */
  reason?: string;
}

/** 飞书卡片（schema 1.0）：说明授权原因 + 侧边栏按钮 + 设备码。 */
export function buildLoginCard(
  start: Pick<
    AuthorizationStart,
    'userCode' | 'verificationUri' | 'appLink' | 'expiresIn'
  >,
  options: LoginCardOptions = {},
): Record<string, unknown> {
  const minutes = Math.max(1, Math.ceil(start.expiresIn / 60));
  const reason =
    options.reason ??
    '为了读取**合并转发**里来自其他会话的图片，需要你用自己的飞书身份授权一次。';
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '需要飞书用户授权' },
      template: 'blue',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: [
            reason,
            '',
            '- 只申请只读权限：读取你可见的群聊/单聊消息、下载消息资源',
            `- 设备码：**${start.userCode}**（${minutes} 分钟内有效）`,
            '- 随时可以发送 `/logout` 删除授权',
          ].join('\n'),
        },
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '在侧边栏中授权' },
            type: 'primary',
            url: start.appLink,
          },
        ],
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: `侧边栏打不开时，可在浏览器打开：${start.verificationUri}`,
          },
        ],
      },
    ],
  };
}
