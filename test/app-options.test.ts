import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { startLarkBot } from '../src/app.js';

const env = {
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
  LARK_DOMAIN: 'http://127.0.0.1:1',
  LOG_LEVEL: 'error',
};

function fakeModel(): { models: Models; model: Model<Api> } {
  const model = {
    id: 'injected-model',
    name: 'injected-model',
    api: 'openai-completions',
    provider: 'injected',
    baseUrl: 'http://127.0.0.1:1/v1',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64_000,
    maxTokens: 4096,
    reasoning: false,
  } as unknown as Model<Api>;
  const models = {
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: 'injected reply' }],
        api: 'openai-completions',
        provider: 'injected',
        model: 'injected-model',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
      });
      return stream;
    },
  } as unknown as Models;
  return { models, model };
}

test('startLarkBot wires injected model, webhook paths, web options, sync hooks and session options', async () => {
  const { models, model } = fakeModel();
  const bot = await startLarkBot({
    env,
    port: 0,
    host: '127.0.0.1',
    model: { models, model, display: 'injected/injected-model' },
    webhookPaths: ['/webhook', '/feishu/card'],
    web: { home: false, auth: false },
    keepalive: false,
    larkTools: false,
    systemPrompt: 'ONLY CARD PROMPT',
    systemPromptMode: 'replace',
    replyMode: 'tool-only',
    onCardAction: (event) => ({
      toast: { type: 'success', content: `ok:${String(event.action?.value && (event.action.value as { id?: string }).id)}` },
    }),
  });
  try {
    assert.equal(bot.modelDisplay, 'injected/injected-model');
    assert.equal(bot.port > 0, true);
    const base = `http://127.0.0.1:${(bot.app.server.address() as AddressInfo).port}`;

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 404);

    const card = await fetch(`${base}/feishu/card`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        header: { event_id: 'evt_app_card', event_type: 'card.action.trigger' },
        event: { action: { tag: 'button', value: { id: 'x1' } }, context: {} },
      }),
    });
    assert.equal(card.status, 200);
    assert.deepEqual(await card.json(), { toast: { type: 'success', content: 'ok:x1' } });

    const session = bot.sessions.getOrCreate('web:card', { sessionId: 'web:card:1' });
    assert.equal(session.systemPrompt, 'ONLY CARD PROMPT');
    assert.equal(session.sessionId, 'web:card:1');
    assert.equal(session.agent.state.tools.length, 0);
    const result = await session.runCustom({ prompt: 'hi' });
    assert.equal(result.finalText, 'injected reply');
  } finally {
    await bot.close();
  }
});
