import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig, type LarkConfig } from '../src/config.js';
import { ReplySender, type ReplyTarget } from '../src/agent/reply.js';
import type { Lark } from '../src/lark/index.js';
import type { OutboundMessage } from '../src/lark/format.js';
import { Logger } from '../src/utils/log.js';
import { sleep } from '../src/utils/async.js';

const silent = new Logger('error');
const baseConfig = loadConfig({
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
}).lark;

interface FakeLark {
  lark: Lark;
  calls: string[];
  sent: Array<{ target: string; message: OutboundMessage }>;
  updates: string[];
}

function fakeLark(): FakeLark {
  const calls: string[] = [];
  const sent: FakeLark['sent'] = [];
  const updates: string[] = [];
  let seq = 0;
  const lark = {
    im: {
      sendToChat: async (chatId: string, message: OutboundMessage) => {
        calls.push('sendToChat');
        sent.push({ target: chatId, message });
        seq += 1;
        return { messageId: `om_send_${seq}`, chatId };
      },
      replyMessage: async (messageId: string, input: { message: OutboundMessage; replyInThread?: boolean }) => {
        calls.push(`reply:${messageId}:${input.replyInThread === true}`);
        sent.push({ target: messageId, message: input.message });
        seq += 1;
        return {
          messageId: `om_reply_${seq}`,
          chatId: 'oc_test',
          ...(input.replyInThread ? { threadId: 'omt_1' } : {}),
        };
      },
      updateText: async (messageId: string, text: string) => {
        calls.push(`update:${messageId}`);
        updates.push(text);
      },
    },
  } as unknown as Lark;
  return { lark, calls, sent, updates };
}

const p2pTarget: ReplyTarget = {
  chatId: 'oc_test',
  chatType: 'p2p',
  messageId: 'om_in',
  replyInThread: false,
};

function config(overrides: Partial<LarkConfig> = {}): LarkConfig {
  return { ...baseConfig, ...overrides };
}

test('non-streaming final text sends once', async () => {
  const fake = fakeLark();
  const sender = new ReplySender(fake.lark, config({ replyFormat: 'text' }), p2pTarget, silent);
  await sender.finalize({ finalText: '你好' });
  assert.deepEqual(fake.calls, ['sendToChat']);
  assert.equal(fake.sent[0]?.message.msgType, 'text');
  assert.deepEqual(fake.sent[0]?.message.content, { text: '你好' });
});

test('streaming preview updates instead of duplicating', async () => {
  const fake = fakeLark();
  const sender = new ReplySender(
    fake.lark,
    config({
      streaming: true,
      streamIntervalMs: 5,
      streamMinChars: 1,
      maxStreamEdits: 8,
      replyFormat: 'text',
    }),
    p2pTarget,
    silent,
  );
  sender.onTextDelta('你好');
  await sleep(40);
  assert.equal(fake.calls.filter((call) => call === 'sendToChat').length, 1);
  await sender.finalize({ finalText: '你好，世界' });
  assert.equal(fake.calls.filter((call) => call === 'sendToChat').length, 1);
  assert.equal(fake.updates.at(-1), '你好，世界');
});

test('streaming with zero edit budget still delivers the full final text', async () => {
  const fake = fakeLark();
  const sender = new ReplySender(
    fake.lark,
    config({
      streaming: true,
      streamIntervalMs: 5,
      streamMinChars: 1,
      maxStreamEdits: 0,
      replyFormat: 'text',
    }),
    p2pTarget,
    silent,
  );
  sender.onTextDelta('Hello wo');
  await sleep(40);
  assert.equal(fake.sent.length, 1);
  await sender.finalize({ finalText: 'Hello world, full answer' });
  const texts = fake.sent.map(
    (entry) => (entry.message.content as { text?: string }).text ?? '',
  );
  assert.ok(texts.join('').includes('world, full answer'), `sent texts: ${texts.join('|')}`);
});

test('tool-sent messages suppress automatic final text', async () => {
  const fake = fakeLark();
  const sender = new ReplySender(fake.lark, config({ replyFormat: 'text' }), p2pTarget, silent);
  sender.noteToolSent();
  await sender.finalize({ finalText: '不应该重复发送' });
  assert.equal(fake.calls.length, 0);
});

test('group thread target replies in thread', async () => {
  const fake = fakeLark();
  const sender = new ReplySender(
    fake.lark,
    config({ replyFormat: 'text' }),
    {
      chatId: 'oc_test',
      chatType: 'group',
      threadId: 'omt_1',
      messageId: 'om_in',
      replyInThread: true,
    },
    silent,
  );
  await sender.finalize({ finalText: '话题回复' });
  assert.deepEqual(fake.calls, ['reply:om_in:true']);
});

test('auto format renders markdown as card', async () => {
  const fake = fakeLark();
  const sender = new ReplySender(fake.lark, config({ replyFormat: 'auto' }), p2pTarget, silent);
  await sender.finalize({ finalText: '## 标题\n\n**粗体**内容' });
  assert.equal(fake.sent[0]?.message.msgType, 'interactive');
  const card = fake.sent[0]?.message.content as { schema?: string };
  assert.equal(card.schema, '2.0');
});

test('tool-only mode does not stream or auto-send final text but sendNow still works', async () => {
  const fake = fakeLark();
  const sender = new ReplySender(
    fake.lark,
    config({ streaming: true, streamIntervalMs: 5, streamMinChars: 1, replyFormat: 'text' }),
    p2pTarget,
    silent,
    undefined,
    { autoReply: false },
  );
  sender.onTextDelta('不应出现的预览');
  await sleep(30);
  await sender.finalize({ finalText: '不应自动发送的最终文本' });
  assert.equal(fake.calls.length, 0);
  const sent = await sender.sendNow({ msgType: 'text', content: { text: '工具发送' } });
  assert.equal(sent.messageId, 'om_send_1');
  assert.equal(fake.sent.length, 1);
});

test('beforeSend transforms messages and onSent observes delivered ids', async () => {
  const fake = fakeLark();
  const seen: Array<{ kind: string; text: string }> = [];
  const sender = new ReplySender(fake.lark, config({ replyFormat: 'text' }), p2pTarget, silent, undefined, {
    beforeSend: (message, context) => {
      if (message.msgType === 'text') {
        const text = (message.content as { text?: string }).text ?? '';
        return { ...message, content: { text: `${text}\n\n(cursor=42)` } };
      }
      return message;
    },
    onSent: (sent, message, context) => {
      const text = (message.content as { text?: string }).text ?? '';
      seen.push({ kind: context.kind, text: `${sent.messageId}:${text}` });
    },
  });
  await sender.finalize({ finalText: '正文' });
  assert.match(seen[0]?.text ?? '', /om_send_1:正文\n\n\(cursor=42\)/);
  assert.equal(seen[0]?.kind, 'auto');
  await sender.sendNow({ msgType: 'text', content: { text: '工具消息' } });
  assert.equal(seen[1]?.kind, 'tool');
  assert.match(seen[1]?.text ?? '', /\(cursor=42\)/);
});
