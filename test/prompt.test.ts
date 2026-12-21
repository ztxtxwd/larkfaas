import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSystemPrompt, buildUserEnvelope } from '../src/agent/prompt.js';
import { parseMessageContent } from '../src/lark/message.js';
import { loadConfig } from '../src/config.js';

const env = {
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
  LOG_LEVEL: 'error',
};

function prompt(extra: Record<string, string> = {}): string {
  const config = loadConfig({ ...env, ...extra });
  return buildSystemPrompt({
    lark: config.lark,
    model: config.model,
    botName: 'test-bot',
  });
}

test('system prompt lets the model decide when to add the done reaction', () => {
  const text = prompt();
  assert.match(text, /【完成表情】/);
  assert.match(text, /不会在每轮结束时自动加完成表情/);
  assert.match(text, /emoji_type=DONE/);
  assert.match(text, /更不要每轮都加/);
});

test('disabled done reaction injects no completion reaction prompt', () => {
  const text = prompt({ LARK_DONE_REACTION: 'none' });
  assert.doesNotMatch(text, /完成表情/);
  assert.doesNotMatch(text, /emoji_type=/);
  assert.doesNotMatch(text, /DONE/);
});

test('user envelope includes the sender open_id', () => {
  const message = {
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'group',
    msgType: 'text',
    content: JSON.stringify({ text: '你好' }),
    createTime: Date.now(),
    sender: { id: 'ou_sender', idType: 'open_id', senderType: 'user' },
    mentions: [],
  };
  const text = buildUserEnvelope({
    message,
    parsed: parseMessageContent(message),
    senderName: '张三',
    timeZone: 'Asia/Shanghai',
  });
  assert.match(text, /^sender: 张三 \(open_id=ou_sender\)$/m);
});

test('user envelope does not label non-user sender ids as open_id', () => {
  const message = {
    messageId: 'om_2',
    chatId: 'oc_1',
    chatType: 'p2p',
    msgType: 'text',
    content: JSON.stringify({ text: '你好' }),
    createTime: Date.now(),
    sender: { id: 'cli_app', idType: 'app_id', senderType: 'app' },
    mentions: [],
  };
  const text = buildUserEnvelope({
    message,
    parsed: parseMessageContent(message),
    senderName: '机器人',
    timeZone: 'Asia/Shanghai',
  });
  assert.match(text, /^sender: 机器人$/m);
  assert.doesNotMatch(text, /open_id=cli_app/);
});
