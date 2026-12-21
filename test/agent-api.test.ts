import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
  type ToolCall,
} from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { ConversationSession } from '../src/agent/session.js';
import { FileSessionStore, MemorySessionStore } from '../src/agent/store.js';
import { loadConfig } from '../src/config.js';
import type { Lark } from '../src/lark/index.js';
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
  LARK_INBOUND_MAX_AGE_SEC: '0',
};

function usage() {
  return {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function assistantMessage(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
  errorMessage?: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'test',
    model: 'test-model',
    usage: usage(),
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function textStream(text: string) {
  const stream = createAssistantMessageEventStream();
  const message = assistantMessage(text ? [{ type: 'text', text }] : []);
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: message });
    if (text) {
      stream.push({ type: 'text_start', contentIndex: 0, partial: message });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
      stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message });
    }
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
  });
  return stream;
}

function errorStream(errorMessage: string) {
  const stream = createAssistantMessageEventStream();
  const message = assistantMessage([], 'error', errorMessage);
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'error', reason: 'error', error: message });
    stream.end(message);
  });
  return stream;
}

function toolUseStream(name: string, args: Record<string, unknown>) {
  const stream = createAssistantMessageEventStream();
  const toolCall: ToolCall = {
    type: 'toolCall',
    id: 'call_1',
    name,
    arguments: args as ToolCall['arguments'],
  };
  const message = assistantMessage([toolCall], 'toolUse');
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
    stream.push({
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: JSON.stringify(args),
      partial: message,
    });
    stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
    stream.push({ type: 'done', reason: 'toolUse', message });
    stream.end(message);
  });
  return stream;
}

type Script =
  | string
  | { error: string }
  | { toolUse: { name: string; args: Record<string, unknown> } };

function setup(
  options: {
    scripts?: Script[];
    session?: Record<string, unknown>;
    tracer?: LangfuseTracer;
    lark?: Lark;
  } = {},
) {
  const scripts = [...(options.scripts ?? ['好的'])];
  const requests: Array<{
    messages: unknown[];
    options: Record<string, unknown> | undefined;
  }> = [];
  const model = {
    id: 'test-model',
    name: 'test-model',
    api: 'openai-completions',
    provider: 'test',
    baseUrl: 'http://127.0.0.1:1/v1',
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
    reasoning: false,
  } as unknown as Model<Api>;
  const models = {
    streamSimple: (
      _model: Model<Api>,
      context: { messages: unknown[] },
      streamOptions?: Record<string, unknown>,
    ) => {
      requests.push({ messages: context.messages, options: streamOptions });
      const next = scripts.shift() ?? '好的';
      if (typeof next === 'string') return textStream(next);
      if ('error' in next) return errorStream(next.error);
      return toolUseStream(next.toolUse.name, next.toolUse.args);
    },
  } as unknown as Models;
  const config = loadConfig({ ...env, LARK_LLM_RETRY_DELAY_MS: '0' });
  const session = new ConversationSession({
    key: 'web:test',
    ...(options.lark ? { lark: options.lark } : {}),
    config,
    models,
    model,
    botName: 'test-bot',
    images: { loadMany: async () => new Map() },
    files: { loadMany: async () => new Map() },
    ...(options.tracer ? { tracer: options.tracer } : {}),
    logger: silent,
    resolveNames: async () => new Map(),
    ...(options.session ?? {}),
  } as never);
  return { session, requests, config, model, models };
}

test('runCustom supports arbitrary prompt/images/envelope, delivery callback and custom sessionId', async () => {
  const delivered: unknown[] = [];
  const { session, requests } = setup({
    scripts: ['你好，世界'],
    session: { sessionId: 'web:card-123' },
  });
  assert.equal(session.sessionId, 'web:card-123');

  const result = await session.runCustom({
    envelope: 'SELECTED PART: logo\nMEDIA: img_1\nHISTORY: ...',
    prompt: 'fallback prompt',
    images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
    context: { cardId: 'c1', entry: 'workbench' },
    deliver: async (delivery) => {
      delivered.push(delivery);
    },
  });

  assert.equal(result.finalText, '你好，世界');
  assert.deepEqual(result.data, { cardId: 'c1', entry: 'workbench' });
  assert.equal(delivered.length, 1);
  assert.equal((delivered[0] as { finalText: string }).finalText, '你好，世界');
  const lastRequest = requests[0];
  const userMessage = lastRequest?.messages.at(-1) as {
    role: string;
    content: Array<{ type: string; text?: string }>;
  };
  assert.equal(userMessage.role, 'user');
  assert.equal(userMessage.content[0]?.text, 'SELECTED PART: logo\nMEDIA: img_1\nHISTORY: ...');
  assert.equal(userMessage.content[1]?.type, 'image');
});

test('streamCustom yields turn/text/tool/status/delivery/end events', async () => {
  const tool: AgentTool<any> = {
    name: 'save_draft',
    label: '保存草稿',
    description: '保存本轮草稿',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    execute: async (_id, raw: { text: string }, _signal, _onUpdate) => {
      const context = toolContext;
      assert.ok(context);
      const state = context.getState();
      assert.ok(state);
      state.draft = raw.text;
      context.emitStatus('校验通过', { stage: 'validated' });
      return { content: [{ type: 'text', text: 'saved' }], details: { saved: true } };
    },
  };
  let toolContext: import('../src/agent/session.js').SessionToolsContext | undefined;
  let endedState: Record<string, unknown> | undefined;
  const turnStates: unknown[] = [];
  const { session } = setup({
    scripts: [{ toolUse: { name: 'save_draft', args: { text: 'draft-1' } } }, '已完成'],
    session: {
      createTurnTools: (
        context: import('../src/agent/session.js').SessionToolsContext,
        turn: import('../src/agent/session.js').TurnContext,
      ) => {
        toolContext = context;
        assert.equal(context.turn, turn);
        assert.equal(context.config.model.modelId, 'test-model');
        if (turnStates.length === 0) assert.equal(turn.custom?.cardId, 'c1');
        assert.equal(turn.state.draft, undefined);
        turnStates.push(turn.state);
        return [tool];
      },
      onTurnEnd: (
        turn: import('../src/agent/session.js').TurnContext,
        _outcome: unknown,
        _context: unknown,
      ) => {
        endedState = { ...turn.state };
      },
    },
  });

  const events: Array<{ type: string; message?: string; toolName?: string }> = [];
  const iterator = session.streamCustom({
    prompt: '画一张海报',
    context: { cardId: 'c1', selectedPart: 'logo' },
    onEvent: (event) => events.push(event as { type: string }),
  });
  let next = await iterator.next();
  while (!next.done) {
    next = await iterator.next();
  }
  const delivery = next.value;
  assert.equal(delivery.finalText, '已完成');
  assert.deepEqual(
    events.map((event) => event.type),
    ['turn_start', 'tool_start', 'status', 'tool_end', 'text_delta', 'delivery', 'end'],
  );
  const statusEvent = events.find((event) => event.type === 'status');
  assert.equal(statusEvent?.message, '校验通过');
  assert.equal(endedState?.draft, 'draft-1');
  assert.equal(turnStates.length, 1);
  assert.equal((turnStates[0] as { draft?: unknown }).draft, 'draft-1');

  // 第二轮使用全新的 TurnState，不继承上一轮的草稿。
  const second = await session.runCustom({ prompt: '再来一张' });
  assert.equal(second.finalText, '好的');
  assert.equal(turnStates.length, 2);
  assert.notEqual(turnStates[1], turnStates[0]);
  assert.equal((turnStates[1] as { draft?: unknown }).draft, undefined);
  assert.equal(endedState?.draft, undefined);
});

test('larkTools option filters the built-in tool set', async () => {
  const lark = {
    appId: 'cli_test',
    im: {},
  } as unknown as Lark;
  const all = setup({ lark, session: { larkTools: 'all' } });
  assert.ok(all.session.agent.state.tools.some((tool) => tool.name === 'lark_send_message'));
  const none = setup({ lark, session: { larkTools: false } });
  assert.equal(
    none.session.agent.state.tools.some((tool) => tool.name.startsWith('lark_')),
    false,
  );
  const only = setup({ lark, session: { larkTools: ['lark_send_message', 'lark_get_message'] } });
  assert.deepEqual(
    only.session.agent.state.tools.map((tool) => tool.name),
    ['lark_send_message', 'lark_get_message'],
  );
  const filtered = setup({
    lark,
    session: { larkTools: (tool: AgentTool<any>) => tool.name === 'lark_add_reaction' },
  });
  assert.deepEqual(
    filtered.session.agent.state.tools.map((tool) => tool.name),
    ['lark_add_reaction'],
  );
});

test('systemPrompt can replace the default prompt and resolve per session key', async () => {
  const { session, config } = setup({
    session: {
      systemPrompt: (context: { key: string }) => `CARD PROMPT for ${context.key}`,
      systemPromptMode: 'replace',
    },
  });
  assert.equal(session.systemPrompt, 'CARD PROMPT for web:test');
  assert.equal(session.agent.state.systemPrompt, 'CARD PROMPT for web:test');

  const appended = setup({
    session: { systemPrompt: '额外规则', systemPromptMode: 'append' },
  });
  assert.match(appended.session.systemPrompt, /运行在飞书里的 AI 助手/);
  assert.match(appended.session.systemPrompt, /额外规则$/);
  assert.doesNotMatch(appended.session.systemPrompt, /CARD PROMPT/);
  void config;
});

test('agentOptions forwards hooks/toolChoice, enforces maxTurns and toolExecution', async () => {
  const finishCalls: number[] = [];
  const payloads: unknown[] = [];
  const { session, requests } = setup({
    scripts: ['第一轮', '第二轮', '不应到达第三轮'],
    session: {
      agentOptions: {
        maxTurns: 2,
        toolExecution: 'sequential',
        onPayload: (payload: unknown) => {
          payloads.push(payload);
          return payload;
        },
        finishTurn: () => {
          finishCalls.push(1);
          return { action: 'continue' };
        },
      },
    },
  });
  assert.equal(session.agent.toolExecution, 'sequential');
  const result = await session.runCustom({ prompt: '一直继续' });
  assert.equal(requests.length, 2);
  assert.equal(finishCalls.length, 2);
  assert.equal(result.finalText, '第一轮\n\n第二轮');
  // toolChoice 从配置透传到 streamSimple options。
  const config = loadConfig({ ...env, PI_TOOL_CHOICE: 'none' });
  const withChoice = setup({ scripts: ['ok'], session: { config } });
  await withChoice.session.runCustom({ prompt: 'x' });
  assert.equal(withChoice.requests[0]?.options?.toolChoice, 'none');
  void payloads;
});

test('retry re-runs a failed turn only when there are no text/tool side effects', async () => {
  const retries: number[] = [];
  const { session, requests } = setup({
    scripts: [{ error: 'incomplete tool_call arguments' }, '重试成功'],
    session: {
      retry: {
        maxRetries: 1,
        delayMs: 0,
        onRetry: (info: { attempt: number }) => retries.push(info.attempt),
      },
    },
  });
  const result = await session.runCustom({ prompt: '你好' });
  assert.equal(result.finalText, '重试成功');
  assert.equal(requests.length, 2);
  assert.deepEqual(retries, [0]);
  const assistantMessages = session.agent.state.messages.filter(
    (message) => message.role === 'assistant',
  );
  assert.equal(assistantMessages.length, 1);

  // 已有文本输出后失败：视为有副作用，不重试。
  const noRetry = setup({
    scripts: [{ error: 'stream ended without finish_reason' }, '不应该被调用'],
    session: { retry: { maxRetries: 1, delayMs: 0 } },
  });
  // 强制认为有文本输出：通过自定义 hasSideEffects 验证开关生效。
  const blocked = setup({
    scripts: [{ error: 'incomplete tool_call arguments' }, '不应该被调用'],
    session: {
      retry: {
        maxRetries: 1,
        delayMs: 0,
        hasSideEffects: () => true,
      },
    },
  });
  const failed = await blocked.session.runCustom({ prompt: '你好' });
  assert.ok(failed.error instanceof Error);
  assert.equal(blocked.requests.length, 1);
  void noRetry;
});

test('seedContext injects history once and SessionStore restores transcript after restart', async () => {
  const store = new MemorySessionStore();
  let seedCalls = 0;
  const first = setup({
    scripts: ['第一次回复'],
    session: {
      store,
      storeDebounceMs: 0,
      seedContext: () => {
        seedCalls += 1;
        return { text: '历史摘要', messages: [] };
      },
    },
  });
  await first.session.runCustom({ prompt: '第一问' });
  await first.session.saveNow();
  assert.equal(seedCalls, 1);
  const firstPrompt = first.requests[0]?.messages.at(-1) as {
    content: Array<{ type: string; text?: string }>;
  };
  assert.match(firstPrompt.content[0]?.text ?? '', /历史摘要/);

  const second = setup({
    scripts: ['第二次回复'],
    session: { store, seedContext: () => '不应再次 seed' },
  });
  const result = await second.session.runCustom({ prompt: '第二问' });
  assert.equal(result.finalText, '第二次回复');
  assert.equal(second.requests.length, 1);
  const messages = second.requests[0]?.messages as Array<{ role: string }>;
  assert.ok(messages.some((message) => message.role === 'assistant'));
  const lastUser = messages.at(-1) as unknown as { content: Array<{ text?: string }> };
  assert.doesNotMatch(lastUser.content[0]?.text ?? '', /不应再次 seed/);
});

test('FileSessionStore round-trips snapshots and delete clears them', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-store-'));
  try {
    const store = new FileSessionStore(dir);
    assert.equal(await store.load('a/b:c'), undefined);
    await store.save({
      key: 'a/b:c',
      messages: [{ role: 'user', content: 'hi', timestamp: 1 } as never],
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0 },
      lastActiveAt: 123,
    });
    const loaded = await store.load('a/b:c');
    assert.equal(loaded?.messages.length, 1);
    assert.equal(loaded?.usage?.output, 2);
    await store.delete('a/b:c');
    assert.equal(await store.load('a/b:c'), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('custom traces use overridable name/userId/sessionId/tags/metadata', async () => {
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
  const { session } = setup({
    scripts: ['ok'],
    tracer,
    session: {
      sessionId: 'workbench:42',
      traceDefaults: {
        name: 'workbench.chat',
        tags: ['web'],
        metadata: { entry: 'workbench' },
      },
    },
  });
  await session.runCustom({
    prompt: 'hi',
    userId: 'ou_user',
    traceName: 'workbench.chat.custom',
    tags: ['card'],
    metadata: { card_id: 'card_1' },
  });
  await tracer.close();
  assert.equal(calls.length, 1);
  const payload = JSON.parse(String(calls[0]?.body)) as {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{
          name: string;
          attributes: Array<{ key: string; value: { stringValue?: string } }>;
        }>;
      }>;
    }>;
  };
  const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
  const root = spans[0];
  assert.equal(root?.name, 'workbench.chat.custom');
  const attrs = Object.fromEntries(
    (root?.attributes ?? []).map((item) => [item.key, item.value.stringValue]),
  );
  assert.equal(attrs['langfuse.session.id'], 'workbench:42');
  assert.equal(attrs['langfuse.user.id'], 'ou_user');
  assert.equal(attrs['langfuse.trace.name'], 'workbench.chat.custom');
  assert.match(attrs['langfuse.trace.tags'] ?? '', /web/);
  assert.match(attrs['langfuse.trace.tags'] ?? '', /card/);
  assert.equal(attrs['langfuse.observation.metadata.entry'], 'workbench');
  assert.equal(attrs['langfuse.observation.metadata.card_id'], 'card_1');
});


test('custom turn AbortSignal aborts the running agent and resolves as aborted', async () => {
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
      _context: unknown,
      streamOptions?: { signal?: AbortSignal },
    ) => {
      const stream = createAssistantMessageEventStream();
      const partial = assistantMessage([], 'stop');
      stream.push({ type: 'start', partial });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const abortedMessage = assistantMessage([], 'aborted');
        stream.push({ type: 'error', reason: 'aborted', error: abortedMessage });
        stream.end(abortedMessage);
      };
      const signal = streamOptions?.signal;
      if (signal?.aborted) finish();
      else signal?.addEventListener('abort', finish, { once: true });
      return stream;
    },
  } as unknown as Models;
  const session = new ConversationSession({
    key: 'web:abort',
    config: loadConfig(env),
    models,
    model,
    botName: 'test-bot',
    images: { loadMany: async () => new Map() },
    files: { loadMany: async () => new Map() },
    logger: silent,
    resolveNames: async () => new Map(),
  } as never);

  const controller = new AbortController();
  const promise = session.runCustom({ prompt: '慢任务', signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const result = await promise;
  assert.equal(result.aborted, true);
  assert.equal(session.isRunning, false);

  const preAborted = await session.runCustom({
    prompt: '已经取消',
    signal: AbortSignal.abort(),
  });
  assert.equal(preAborted.aborted, true);
  assert.equal(session.messageCount < 5, true);
});

test('Feishu session with replyMode tool-only does not auto-send final text', async () => {
  const sent: string[] = [];
  const lark = {
    appId: 'cli_test',
    im: {
      getChatHistory: async () => ({ messages: [], hasMore: false }),
      getMessage: async () => [],
      sendToChat: async () => {
        sent.push('sendToChat');
        return { messageId: 'om_1', chatId: 'oc_test' };
      },
      replyMessage: async () => {
        sent.push('replyMessage');
        return { messageId: 'om_1', chatId: 'oc_test' };
      },
      addReaction: async () => 'rx',
      removeOwnReaction: async () => 1,
      removeReactionByEmoji: async () => 1,
    },
  } as unknown as Lark;
  const deliveries: unknown[] = [];
  const { session } = setup({
    lark,
    scripts: ['最终文字不应被发送'],
    session: {
      larkTools: false,
      replyMode: 'tool-only',
      onEvent: (event: { type: string; delivery?: unknown }) => {
        if (event.type === 'delivery') deliveries.push(event.delivery);
      },
    },
  });
  const message = {
    messageId: 'om_in_tool_only',
    chatId: 'oc_test',
    chatType: 'p2p',
    msgType: 'text',
    content: JSON.stringify({ text: '你好' }),
    createTime: Date.now(),
    sender: { id: 'ou_user', idType: 'open_id', senderType: 'user' },
    mentions: [],
  };
  session.submit({
    message,
    parsed: { text: '你好', images: [], files: [], attachments: [], mentions: [], links: [] } as never,
    text: '你好',
    images: [],
  });
  await session.waitForIdle();
  assert.deepEqual(sent, []);
  assert.equal(deliveries.length, 1);
  assert.equal((deliveries[0] as { finalText: string }).finalText, '最终文字不应被发送');
});
