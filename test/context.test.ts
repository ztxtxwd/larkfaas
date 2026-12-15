import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { pruneMessages } from '../src/agent/context.js';

function user(text: string): AgentMessage {
  return { role: 'user', content: text, timestamp: 1 };
}

function assistant(text: string, toolCall = false): AgentMessage {
  return {
    role: 'assistant',
    content: toolCall
      ? [{ type: 'toolCall', id: 'call_1', name: 'x', arguments: {} }]
      : [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'test',
    model: 'm',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 2,
  } as AgentMessage;
}

function toolResult(text: string): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId: 'call_1',
    toolName: 'x',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: 3,
  } as AgentMessage;
}

test('keeps system + newest complete groups', () => {
  const system = { role: 'system', content: 'system prompt', timestamp: 0 } as AgentMessage;
  const messages: AgentMessage[] = [
    system,
    user('old user message'),
    assistant('old answer'),
    user('new user message'),
    assistant('', true),
    toolResult('tool output'),
    assistant('new answer'),
  ];
  const pruned = pruneMessages(messages, { maxChars: 120, maxMessages: 100 });
  assert.equal(pruned[0], system);
  assert.ok(pruned.length >= 4);
  const text = JSON.stringify(pruned);
  assert.ok(!text.includes('old user message'));
  assert.ok(text.includes('new user message'));
  assert.ok(text.includes('tool output'));
  assert.equal(pruned[1]?.role, 'user');
});

test('message-count budget includes system messages', () => {
  const system = { role: 'system', content: 's', timestamp: 0 } as AgentMessage;
  const system2 = { role: 'system', content: 's', timestamp: 0 } as AgentMessage;
  const messages: AgentMessage[] = [
    system,
    system2,
    user('u1'),
    user('u2'),
    user('u3'),
    user('u4'),
    user('u5'),
  ];
  const pruned = pruneMessages(messages, { maxChars: 100_000, maxMessages: 4 });
  assert.ok(pruned.length <= 4, `expected <= 4 messages, got ${pruned.length}`);
  assert.equal(pruned[0], system);
  assert.equal(pruned[1], system2);
});

test('always keeps at least the last group', () => {
  const messages = [user('x'.repeat(1000)), assistant('y'.repeat(1000))];
  const pruned = pruneMessages(messages, { maxChars: 10, maxMessages: 100 });
  assert.equal(pruned.length, 2);
});
