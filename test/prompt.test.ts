import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSystemPrompt } from '../src/agent/prompt.js';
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

test('disabled done reaction is reflected in the prompt', () => {
  const text = prompt({ LARK_DONE_REACTION: 'none' });
  assert.doesNotMatch(text, /emoji_type=/);
  assert.match(text, /不要主动添加完成类表情/);
});
