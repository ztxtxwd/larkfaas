import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { ConversationSession, type AckReactionHandle } from '../src/agent/session.js';
import { SessionManager } from '../src/agent/manager.js';
import { loadConfig } from '../src/config.js';
import { parseMessageContent, type Lark, type LarkMessage } from '../src/lark/index.js';
import { LangfuseTracer } from '../src/tracing/langfuse.js';
import { Logger } from '../src/utils/log.js';

const silent = new Logger('error');

const env = {
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
  LOG_LEVEL: 'error',
};

function replyStream(
  text: string,
  options: { stopReason?: AssistantMessage['stopReason'] } = {},
) {
  const stream = createAssistantMessageEventStream();
  const stopReason = options.stopReason ?? 'stop';
  const message: AssistantMessage = {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider: 'test',
    model: 'test-model',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: message });
    if (text) {
      stream.push({ type: 'text_start', contentIndex: 0, partial: message });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
      stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message });
    }
    if (stopReason === 'error' || stopReason === 'aborted') {
      stream.push({ type: 'error', reason: stopReason, error: message });
    } else {
      stream.push({
        type: 'done',
        reason: stopReason as 'stop' | 'length' | 'toolUse' | 'deferred',
        message,
      });
    }
    stream.end(message);
  });
  return stream;
}

function textMessage(messageId: string): LarkMessage {
  return {
    messageId,
    chatId: 'oc_test',
    chatType: 'p2p',
    msgType: 'text',
    content: JSON.stringify({ text: '你好' }),
    createTime: Date.now(),
    sender: { id: 'ou_user', idType: 'open_id', senderType: 'user' },
    mentions: [],
  };
}

function ackFor(messageId: string): AckReactionHandle {
  return { messageId, reaction: Promise.resolve(`rx_${messageId}`) };
}

function setup(
  options: {
    tracer?: LangfuseTracer;
    reply?: string;
    stopReason?: AssistantMessage['stopReason'];
  } = {},
) {
  const events: string[] = [];
  const requests: Array<Array<{ role: string; content: unknown }>> = [];
  const lark = {
    appId: 'cli_test',
    im: {
      getChatHistory: async () => ({ messages: [], hasMore: false }),
      getMessage: async () => [],
      sendToChat: async (chatId: string) => {
        events.push('reply');
        return { messageId: 'om_reply', chatId };
      },
      replyMessage: async () => {
        events.push('reply');
        return { messageId: 'om_reply', chatId: 'oc_test' };
      },
      addReaction: async (messageId: string, emoji: string) => {
        events.push(`add:${messageId}:${emoji}`);
        return `rx_${messageId}`;
      },
      removeOwnReaction: async (messageId: string, emoji: string, reactionId?: string) => {
        if (reactionId) {
          events.push(`removeId:${messageId}:${reactionId}`);
          return 1;
        }
        events.push(`removeEmoji:${messageId}:${emoji}`);
        return 1;
      },
      removeReactionByEmoji: async (messageId: string, emoji: string) => {
        events.push(`removeEmoji:${messageId}:${emoji}`);
        return 1;
      },
    },
  } as unknown as Lark;

  const config = loadConfig(env);
  const model = {
    id: 'test-model',
    name: 'test-model',
    api: 'openai-completions',
    provider: 'test',
    baseUrl: 'http://127.0.0.1:1/v1',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
    reasoning: false,
  } as unknown as Model<Api>;
  const models = {
    streamSimple: (
      _model: Model<Api>,
      context: { messages: Array<{ role: string; content: unknown }> },
    ) => {
      requests.push(context.messages);
      return replyStream(options.reply ?? '好的', {
        ...(options.stopReason ? { stopReason: options.stopReason } : {}),
      });
    },
  } as unknown as Models;

  const session = new ConversationSession({
    key: 'oc_test',
    lark,
    config,
    models,
    model,
    botName: 'test-bot',
    images: { loadMany: async () => new Map() },
    files: { loadMany: async () => new Map() },
    ...(options.tracer ? { tracer: options.tracer } : {}),
    logger: silent,
    resolveNames: async () => new Map(),
  } as never);

  return { session, events, requests };
}

function turn(messageId: string) {
  const message = textMessage(messageId);
  return {
    message,
    parsed: parseMessageContent(message),
    text: '你好',
    images: [],
    ack: ackFor(messageId),
  };
}

test('feishu turn custom envelope is used for prompt and steering', async () => {
  const { session, requests } = setup();
  session.submit({ ...turn('om_env_1'), envelope: 'CUSTOM ENVELOPE 1' });
  session.submit({ ...turn('om_env_2'), envelope: 'CUSTOM ENVELOPE 2' });
  await session.waitForIdle();

  const userTexts = requests.flatMap((messages) =>
    messages
      .filter((message) => message.role === 'user')
      .map((message) =>
        Array.isArray(message.content)
          ? (message.content[0] as { text?: string } | undefined)?.text
          : message.content,
      ),
  );
  assert.deepEqual(userTexts, ['CUSTOM ENVELOPE 1', 'CUSTOM ENVELOPE 2']);
});

test('agent run clears thinking reactions from every message it processed', async () => {
  const { session, events } = setup();
  session.submit(turn('om_1'));
  // 运行中再插一句：走 steer，仍属于同一轮处理。
  session.submit(turn('om_2'));
  await session.waitForIdle();

  assert.ok(events.includes('removeId:om_1:rx_om_1'));
  assert.ok(events.includes('removeId:om_2:rx_om_2'));
  assert.ok(events.indexOf('reply') < events.indexOf('removeId:om_1:rx_om_1'));
  assert.ok(events.indexOf('reply') < events.indexOf('removeId:om_2:rx_om_2'));
  // 成功完成时不再自动加 DONE；是否加由模型按提示词自行决定。
  assert.equal(events.some((event) => event.startsWith('add:')), false);
});

test('reports trace and generation to langfuse', async () => {
  const calls: RequestInit[] = [];
  const tracer = new LangfuseTracer({
    config: {
      enabled: true,
      publicKey: 'unit-public',
      secretKey: 'unit-secret',
      host: 'http://langfuse.test',
      timeoutMs: 1000,
      maxChars: 12_000,
      debug: false,
    },
    logger: silent,
    fetchImpl: async (_input, init) => {
      calls.push(init ?? {});
      return new Response('{}', { status: 200 });
    },
  });
  const { session } = setup({ tracer, reply: '好的，收到。' });
  session.submit(turn('om_lf'));
  await session.waitForIdle();
  await tracer.close();

  assert.equal(calls.length, 1);
  const payload = JSON.parse(String(calls[0]?.body)) as {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{
          name: string;
          attributes: Array<{ key: string; value: { stringValue: string } }>;
        }>;
      }>;
    }>;
  };
  const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
  assert.deepEqual(
    spans.map((span) => span.name),
    ['feishu.message', 'llm.chat'],
  );
  const attrs = (index: number): Record<string, string> => {
    const span = spans[index];
    assert.ok(span);
    return Object.fromEntries(span.attributes.map((item) => [item.key, item.value.stringValue]));
  };

  const root = attrs(0);
  assert.equal(root['langfuse.trace.name'], 'feishu.message');
  assert.equal(root['langfuse.session.id'], 'oc_test');
  assert.equal(root['langfuse.user.id'], 'ou_user');
  assert.equal(root['langfuse.observation.input'], '你好');
  assert.equal(root['langfuse.observation.output'], '好的，收到。');
  assert.equal(root['langfuse.observation.metadata.messageId'], 'om_lf');

  const generation = attrs(1);
  assert.equal(generation['langfuse.observation.type'], 'generation');
  assert.equal(generation['langfuse.observation.model.name'], 'test-model');
  assert.deepEqual(
    JSON.parse(generation['langfuse.observation.usage_details'] ?? '{}'),
    { input: 1, output: 1, total: 2 },
  );
  assert.match(generation['langfuse.observation.output'] ?? '', /好的，收到。/);
  assert.equal(generation['langfuse.observation.metadata.stopReason'], 'stop');
});

test('message arriving after /stop during teardown is still processed and its ack cleared', async () => {
  const { session, events } = setup();
  session.submit(turn('om_1'));
  session.stop();
  // /stop 已 abort，run 尚在收尾（running 仍为 true）：这条应以 steer 排队，
  // runLoop 收尾后必须重新起一段消费掉，而不是被搁置。
  session.submit(turn('om_2'));
  await session.waitForIdle();

  assert.ok(events.includes('removeId:om_1:rx_om_1'));
  assert.ok(events.includes('removeId:om_2:rx_om_2'));
});

test('ack reaction falls back to emoji cleanup when reaction_id is unavailable', async () => {
  const { session, events } = setup();
  const t = turn('om_no_id');
  session.submit({ ...t, ack: { messageId: 'om_no_id', reaction: Promise.resolve(undefined) } });
  await session.waitForIdle();

  assert.ok(events.includes('removeEmoji:om_no_id:THINKING'));
  assert.equal(events.some((event) => event.startsWith('removeId:')), false);
});

test('session manager never evicts running sessions; idle sessions still get evicted', async () => {
  const config = loadConfig({ ...env, LARK_MAX_SESSIONS: '1' });
  const model = {
    id: 'test-model',
    api: 'openai-completions',
    provider: 'test',
    baseUrl: 'http://127.0.0.1:1/v1',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
    reasoning: false,
  } as unknown as Model<Api>;
  // 永不结束的流：会话保持 running，用来验证 running 会话不会被淘汰。
  const hangingStream = createAssistantMessageEventStream();
  const models = { streamSimple: () => hangingStream } as unknown as Models;
  const lark = {
    appId: 'cli_test',
    im: {
      getChatHistory: async () => ({ messages: [], hasMore: false }),
      getMessage: async () => [],
      sendToChat: async (chatId: string) => ({ messageId: 'om_reply', chatId }),
      replyMessage: async () => ({ messageId: 'om_reply', chatId: 'oc_test' }),
      addReaction: async () => 'rx',
      removeOwnReaction: async () => 1,
      removeReactionByEmoji: async () => 1,
    },
    contact: { getUserNames: async () => new Map() },
  } as unknown as Lark;
  const manager = new SessionManager({
    lark,
    config,
    models,
    model,
    botName: 'test-bot',
    images: { loadMany: async () => new Map() },
    files: { loadMany: async () => new Map() },
    logger: silent,
    resolveNames: async () => new Map(),
  } as never);

  const a = manager.getOrCreate('oc_a');
  a.submit(turn('om_a'));
  assert.equal(a.isRunning, true);
  const b = manager.getOrCreate('oc_b');
  // 两个都在运行：允许短时超过上限，绝不中止正在跑的会话。
  assert.equal(manager.stats().sessions, 2);
  assert.equal(manager.get('oc_a'), a);
  assert.equal(manager.get('oc_b'), b);

  // 让 oc_a 变空闲后，新建会话应淘汰最久没活动的空闲会话。
  config.lark.sessionTtlMs = 1;
  a.lastActiveAt = Date.now() - 10_000;
  a.dispose();
  manager.delete('oc_a');
  manager.getOrCreate('oc_a');
  const c = manager.getOrCreate('oc_c');
  assert.equal(manager.stats().sessions, 1);
  assert.equal(manager.get('oc_c'), c);
  manager.disposeAll();
});

test('submit to a disposed session is rejected so the caller can clear the ack itself', async () => {
  const { session } = setup();
  session.dispose();
  assert.equal(session.submit(turn('om_dead')), false);
});

test('failed run still clears thinking reactions', async () => {
  const { session, events } = setup();
  session.submit(turn('om_fail'));
  // 模拟 /stop：中止当前 run。
  assert.equal(session.stop(), true);
  await session.waitForIdle();

  assert.ok(events.includes('removeId:om_fail:rx_om_fail'));
  // 停止仍然自动加状态表情（默认 LARK_STOP_REACTION=DONE）。
  assert.ok(events.includes('add:om_fail:DONE'));
});

test('length stopReason is treated as failure and adds ERROR reaction', async () => {
  const { session, events } = setup({ reply: '', stopReason: 'length' });
  session.submit(turn('om_len'));
  await session.waitForIdle();

  assert.ok(events.includes('reply'));
  assert.ok(events.includes('add:om_len:ERROR'));
  assert.ok(events.includes('removeId:om_len:rx_om_len'));
});
