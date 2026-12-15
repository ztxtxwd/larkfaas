import type { Config } from '../config.js';
import type { Lark } from '../lark/index.js';
import { LarkMessages, type OutboundMessage } from '../lark/index.js';
import type { LarkMessage } from '../lark/types.js';
import type { SessionManager } from '../agent/manager.js';
import { buildCommandHelp } from '../agent/prompt.js';
import { buildLoginCard, type UserOAuthService } from '../oauth/index.js';
import { errorMessage } from '../utils/async.js';
import { Logger } from '../utils/log.js';
import { truncate } from '../utils/text.js';

export interface CommandDeps {
  lark: Lark;
  config: Config;
  sessions: SessionManager;
  logger: Logger;
  botName: string;
  modelDisplay: string;
  oauth?: UserOAuthService;
}

/**
 * 硬编码命令走飞书 API 抽象，不经过模型：
 * 快、确定、不花 token，也演示了硬编码 handler 如何与 agent 共用同一套 API。
 */
export async function handleCommand(
  text: string,
  message: LarkMessage,
  deps: CommandDeps,
): Promise<boolean> {
  const trimmed = text.trim().replace(/^／/, '/');
  if (!trimmed.startsWith('/')) return false;
  const command = trimmed.split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!['/stop', '/new', '/status', '/help', '/login', '/logout'].includes(command)) {
    return false;
  }

  const sessionKey = deps.sessions.resolveKey(message.chatId, message.threadId);
  const session = deps.sessions.get(sessionKey);

  if (command === '/login') {
    await handleLogin(deps, message);
    deps.logger.info('command handled', { command, chatId: message.chatId, session: sessionKey });
    return true;
  }

  let reply: string;
  switch (command) {
    case '/stop': {
      const stopped = session?.stop() ?? false;
      reply = stopped ? '已停止当前任务。' : '当前没有正在执行的任务。';
      break;
    }
    case '/new': {
      if (session) await session.reset();
      reply = '已开启新会话，之前的上下文已清空。';
      break;
    }
    case '/status': {
      if (!session) {
        reply = `会话状态：空闲（还没有对话）\n模型：${deps.modelDisplay}`;
        break;
      }
      const status = session.status();
      reply = [
        `会话状态：${status.running ? '正在处理' : '空闲'}`,
        `模型：${deps.modelDisplay}`,
        `上下文消息：${status.messages}`,
        `排队消息：${status.queued}`,
      ].join('\n');
      break;
    }
    case '/logout': {
      if (!deps.oauth?.enabled) {
        reply = '当前没有启用用户 OAuth。';
        break;
      }
      const removed = await deps.oauth.logout(message.sender.id);
      reply = removed ? '已删除你的飞书授权。' : '你还没有授权记录。';
      break;
    }
    case '/help':
    default: {
      reply = buildCommandHelp(deps.botName);
      break;
    }
  }

  await sendCommandReply(deps, message, reply);
  deps.logger.info('command handled', { command, chatId: message.chatId, session: sessionKey });
  return true;
}

async function handleLogin(deps: CommandDeps, message: LarkMessage): Promise<void> {
  if (!deps.oauth?.enabled) {
    await sendCommandReply(deps, message, '当前没有启用用户 OAuth（LARK_OAUTH_ENABLED）。');
    return;
  }
  if (message.sender.senderType !== 'user' || !message.sender.id) {
    await sendCommandReply(deps, message, '只有用户可以使用 /login。');
    return;
  }

  try {
    const start = await deps.oauth.startAuthorization(message.sender.id, {
      onSuccess: async (result) => {
        const who = result.name ? `（${result.name}）` : '';
        await sendCommandReply(
          deps,
          message,
          !result.matched
            ? `授权成功${who}，已保存到实际授权的账号下${result.persisted ? '' : '（当前进程内，重启后需重新授权）'}。但这不代表发起授权的用户本人已完成授权，合并转发里的图片仍需由实际需要读取的用户本人发送 /login 授权后才能读取。`
            : result.persisted
              ? `授权成功${who}。现在可以读取合并转发里来自其他会话的图片了。`
              : `授权成功${who}，但写入 larkflare 数据库失败；当前进程内仍可用，重启后需要重新 /login。`,
        );
      },
      onFailure: async (reason) => {
        await sendCommandReply(
          deps,
          message,
          reason === 'denied'
            ? '授权被拒绝，未保存任何 token。'
            : '授权已过期，请重新发送 /login。',
        );
      },
    });
    await sendCommandMessage(deps, message, LarkMessages.card(buildLoginCard(start)));
    deps.logger.info('oauth login card sent', {
      chatId: message.chatId,
      messageId: message.messageId,
      userCode: start.userCode,
    });
  } catch (error) {
    deps.logger.warn('oauth login failed', {
      chatId: message.chatId,
      error: errorMessage(error),
    });
    await sendCommandReply(deps, message, `发起授权失败：${errorMessage(error)}`);
  }
}

async function sendCommandReply(
  deps: CommandDeps,
  message: LarkMessage,
  text: string,
): Promise<void> {
  await sendCommandMessage(
    deps,
    message,
    LarkMessages.text(truncate(text, deps.config.lark.maxMessageChars)),
  );
}

async function sendCommandMessage(
  deps: CommandDeps,
  message: LarkMessage,
  content: OutboundMessage,
): Promise<void> {
  try {
    if (message.chatType === 'p2p' && !message.threadId) {
      await deps.lark.im.sendToChat(message.chatId, content);
      return;
    }
    await deps.lark.im.replyMessage(message.messageId, {
      message: content,
      replyInThread:
        Boolean(message.threadId) ||
        (message.chatType === 'group' && deps.config.lark.replyInThread),
    });
  } catch (error) {
    deps.logger.warn('command reply failed', {
      commandMessageId: message.messageId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
