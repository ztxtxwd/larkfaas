import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Logger } from '../utils/log.js';

export interface PruneOptions {
  maxChars: number;
  maxMessages: number;
  logger?: Logger;
}

const IMAGE_CHAR_COST = 10_000;
const CHAR_ESTIMATE_CACHE = new WeakMap<object, number>();

/**
 * 粗略估算一条 AgentMessage 占用。图片按固定值而不是 base64 长度算，
 * 否则一张图就会把预算吃光；实际 token 消耗由 provider 计费。
 */
export function estimateMessageChars(message: AgentMessage): number {
  const cached = CHAR_ESTIMATE_CACHE.get(message);
  if (cached !== undefined) return cached;
  const content = (message as { content?: unknown }).content;
  let total = 0;
  if (typeof content === 'string') {
    total = content.length;
  } else if (!Array.isArray(content)) {
    try {
      total = JSON.stringify(message).length;
    } catch {
      total = 1000;
    }
  } else {
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (!block || typeof block !== 'object') continue;
      const record = block as Record<string, unknown>;
      if (record.type === 'image') {
        total += IMAGE_CHAR_COST;
      } else if (typeof record.text === 'string') {
        total += record.text.length;
      } else if (typeof record.thinking === 'string') {
        total += record.thinking.length;
      } else {
        try {
          total += JSON.stringify(record).length;
        } catch {
          total += 100;
        }
      }
    }
  }
  CHAR_ESTIMATE_CACHE.set(message, total);
  return total;
}

/**
 * 上下文裁剪：
 * - 保留全部 system 消息（系统提示可能被后续 system 消息 patch）；
 * - 按「一个 user 消息开启一组对话」分组，从最新往前保留，保证
 *   assistant toolCall 与 toolResult 不被拆散；
 * - 至少保留最后一组，即使它自身超预算。
 */
export function pruneMessages(messages: AgentMessage[], options: PruneOptions): AgentMessage[] {
  const { maxChars, maxMessages } = options;
  const system: AgentMessage[] = [];
  const conversation: AgentMessage[] = [];
  const conversationSizes: number[] = [];
  let systemChars = 0;
  let conversationChars = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const chars = estimateMessageChars(message);
    if (message.role === 'system') {
      system.push(message);
      systemChars += chars;
    } else {
      conversation.push(message);
      conversationSizes.push(chars);
      conversationChars += chars;
    }
  }

  if (systemChars + conversationChars <= maxChars && messages.length <= maxMessages) {
    return messages;
  }

  const groups: AgentMessage[][] = [];
  const groupSizes: number[] = [];
  for (let i = 0; i < conversation.length; i++) {
    const message = conversation[i]!;
    const chars = conversationSizes[i]!;
    if (message.role === 'user' || groups.length === 0) {
      groups.push([message]);
      groupSizes.push(chars);
    } else {
      const lastIdx = groups.length - 1;
      groups[lastIdx]!.push(message);
      groupSizes[lastIdx] = groupSizes[lastIdx]! + chars;
    }
  }

  const budget = Math.max(0, maxChars - systemChars);
  // 消息数上限同样计入 system 消息；至少给最后一组留 1 个名额（isLast 豁免）。
  const conversationBudget = Math.max(1, maxMessages - system.length);
  let firstKept = groups.length;
  let total = 0;
  let count = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i]!;
    const groupChars = groupSizes[i]!;
    const isLast = i === groups.length - 1;
    if (!isLast && (total + groupChars > budget || count + group.length > conversationBudget)) break;
    firstKept = i;
    total += groupChars;
    count += group.length;
  }

  if (firstKept > 0) {
    options.logger?.debug('context pruned', {
      beforeMessages: messages.length,
      afterMessages: system.length + count,
      beforeChars: systemChars + conversationChars,
      afterChars: systemChars + total,
      maxChars,
    });
  }

  const out: AgentMessage[] = [...system];
  for (let i = firstKept; i < groups.length; i++) {
    const group = groups[i]!;
    for (let j = 0; j < group.length; j++) out.push(group[j]!);
  }
  return out;
}
