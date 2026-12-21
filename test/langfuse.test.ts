import assert from 'node:assert/strict';
import test from 'node:test';
import type { LangfuseConfig } from '../src/config.js';
import {
  LangfuseTracer,
  serializeAssistantMessage,
  serializeLlmMessages,
  serializeToolResult,
  toLangfuseUsage,
} from '../src/tracing/langfuse.js';
import { LARKFAAS_VERSION } from '../src/version.js';
import { Logger } from '../src/utils/log.js';

const silent = new Logger('error');

const config: LangfuseConfig = {
  enabled: true,
  publicKey: 'unit-public',
  secretKey: 'unit-secret',
  host: 'http://langfuse.test',
  timeoutMs: 1000,
  maxChars: 40,
  debug: false,
};

interface OtlpAttribute {
  key: string;
  value: { stringValue: string };
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

interface OtlpPayload {
  resourceSpans: Array<{
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: Array<{
      scope?: { name?: string; version?: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

function attrs(span: OtlpSpan): Record<string, string> {
  return Object.fromEntries(span.attributes.map((item) => [item.key, item.value.stringValue]));
}

test('disabled tracer does not create traces or send requests', async () => {
  const calls: string[] = [];
  const tracer = new LangfuseTracer({
    config: { ...config, enabled: false },
    logger: silent,
    fetchImpl: async (input) => {
      calls.push(String(input));
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(tracer.enabled, false);
  assert.equal(tracer.startTrace({ name: 'feishu.message' }), undefined);
  await tracer.close();
  assert.deepEqual(calls, []);
});

test('exports trace, generation and tool span as OTLP JSON', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const tracer = new LangfuseTracer({
    config,
    logger: silent,
    serviceName: 'larkfaas-test',
    serviceVersion: '9.9.9',
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response('{"partialSuccess":{}}', { status: 200 });
    },
  });

  const trace = tracer.startTrace({
    name: 'feishu.message',
    sessionId: 'oc_chat',
    userId: 'ou_user',
    input: '帮我查一下明天天气',
    tags: ['larkfaas', 'feishu:p2p'],
    metadata: { chatId: 'oc_chat', senderName: '张三' },
  });
  assert.ok(trace);

  const generation = trace.startGeneration({
    model: 'deepseek-v4.1-flash',
    input: [{ role: 'user', content: '帮我查一下明天天气' }],
    modelParameters: { temperature: 0.2, maxTokens: 8192 },
    metadata: { provider: 'custom' },
  });
  generation.startCompletion();
  generation.end({
    output: { role: 'assistant', content: [{ type: 'text', text: '明天晴。' }] },
    usage: {
      input: 10,
      output: 5,
      cacheRead: 2,
      total: 17,
      cost: { total: 0.0001 },
    },
    metadata: { stopReason: 'stop' },
  });

  const tool = trace.startSpan({
    name: 'tool.lark_send_message',
    input: { text: '明天晴。' },
    metadata: { tool: 'lark_send_message' },
  });
  tool.end({ output: { ok: true }, metadata: { durationMs: 12 } });

  trace.end({ output: '明天晴。' });
  await tracer.close();

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, 'http://langfuse.test/api/public/otel/v1/traces');
  assert.equal(
    (call.init?.headers as Record<string, string>).authorization,
    `Basic ${Buffer.from('unit-public:unit-secret').toString('base64')}`,
  );

  const payload = JSON.parse(String(call.init?.body)) as OtlpPayload;
  const resource = payload.resourceSpans[0];
  assert.ok(resource);
  const resourceAttrs = Object.fromEntries(
    resource.resource.attributes.map((item) => [item.key, item.value.stringValue]),
  );
  assert.equal(resourceAttrs['service.name'], 'larkfaas-test');
  assert.equal(resourceAttrs['service.version'], '9.9.9');

  const scope = resource.scopeSpans[0]?.scope;
  assert.equal(scope?.name, 'langfuse-sdk-larkfaas');
  assert.equal(scope?.version, LARKFAAS_VERSION);

  const spans = resource.scopeSpans[0]?.spans ?? [];
  assert.equal(spans.length, 3);
  const [root, gen, toolSpan] = spans;
  assert.ok(root && gen && toolSpan);

  // trace id 16 字节 / span id 8 字节，OTLP 用十六进制。
  assert.match(root.traceId, /^[0-9a-f]{32}$/);
  assert.match(root.spanId, /^[0-9a-f]{16}$/);
  assert.equal(gen.traceId, root.traceId);
  assert.equal(gen.parentSpanId, root.spanId);
  assert.equal(toolSpan.parentSpanId, root.spanId);

  const rootAttrs = attrs(root);
  assert.equal(rootAttrs['langfuse.trace.name'], 'feishu.message');
  assert.equal(rootAttrs['langfuse.session.id'], 'oc_chat');
  assert.equal(rootAttrs['langfuse.user.id'], 'ou_user');
  assert.deepEqual(JSON.parse(rootAttrs['langfuse.trace.tags'] ?? '[]'), [
    'larkfaas',
    'feishu:p2p',
  ]);
  assert.equal(rootAttrs['langfuse.observation.input'], '帮我查一下明天天气');
  assert.equal(rootAttrs['langfuse.observation.output'], '明天晴。');
  assert.equal(rootAttrs['langfuse.observation.metadata.chatId'], 'oc_chat');
  assert.equal(rootAttrs['langfuse.observation.metadata.senderName'], '张三');

  const genAttrs = attrs(gen);
  assert.equal(genAttrs['langfuse.observation.type'], 'generation');
  assert.equal(genAttrs['langfuse.observation.model.name'], 'deepseek-v4.1-flash');
  // Langfuse 3.x 会 JSON.parse 这个属性，所以必须是带引号的 JSON 字符串。
  const completionStart = JSON.parse(
    genAttrs['langfuse.observation.completion_start_time'] ?? 'null',
  );
  assert.equal(typeof completionStart, 'string');
  assert.match(completionStart, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  const usage = JSON.parse(genAttrs['langfuse.observation.usage_details'] ?? '{}');
  assert.deepEqual(usage, {
    input: 10,
    output: 5,
    cache_read_input_tokens: 2,
    total: 17,
  });
  const cost = JSON.parse(genAttrs['langfuse.observation.cost_details'] ?? '{}');
  assert.deepEqual(cost, { total: 0.0001 });
  assert.equal(genAttrs['langfuse.observation.metadata.stopReason'], 'stop');

  const toolAttrs = attrs(toolSpan);
  assert.equal(toolAttrs['langfuse.observation.input'], '{"text":"明天晴。"}');
  assert.equal(toolAttrs['langfuse.observation.metadata.durationMs'], '12');
});

test('export failures do not reject or break the bot', async () => {
  const tracer = new LangfuseTracer({
    config,
    logger: silent,
    fetchImpl: async () => new Response('bad gateway', { status: 502 }),
  });
  const trace = tracer.startTrace({ name: 'feishu.message', input: 'hi' });
  trace?.end({ output: 'ok' });
  await tracer.close();
});

test('serializers strip image bytes and truncate long text', () => {
  const serialize = serializeLlmMessages(
    [
      {
        role: 'user',
        content: [
          { type: 'image', data: 'BASE64DATA', mimeType: 'image/png' },
          { type: 'text', text: 'x'.repeat(100) },
        ],
      },
      { role: 'toolResult', toolCallId: 'call_1', toolName: 'lark_read_file', isError: true },
    ],
    20,
  ) as Array<Record<string, unknown>>;
  const blocks = serialize[0]?.content as Array<Record<string, unknown>>;
  assert.equal(blocks[0]?.type, 'image');
  assert.equal(blocks[0]?.omitted, true);
  assert.equal('data' in (blocks[0] ?? {}), false);
  assert.match(String(blocks[1]?.text), /\[truncated 80 chars\]$/);
  assert.equal(serialize[1]?.toolName, 'lark_read_file');
  assert.equal(serialize[1]?.isError, true);

  const assistant = serializeAssistantMessage(
    { content: [{ type: 'toolCall', id: 'call_1', name: 'lark_send_message', arguments: { text: 'hi' } }], stopReason: 'toolUse', model: 'm1' },
    20,
  );
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.stopReason, 'toolUse');

  const result = serializeToolResult(
    { content: [{ type: 'text', text: 'ok' }], details: { bytes: 123 }, isError: false },
    20,
  ) as Record<string, unknown>;
  assert.equal(result.isError, false);
});

test('maps pi-ai usage to langfuse usage details', () => {
  assert.deepEqual(
    toLangfuseUsage({
      input: 12,
      output: 3,
      cacheRead: 4,
      cacheWrite: 1,
      totalTokens: 20,
      cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
    }),
    {
      input: 12,
      output: 3,
      cacheRead: 4,
      cacheWrite: 1,
      total: 20,
      cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
    },
  );
  assert.equal(toLangfuseUsage(undefined), undefined);
});
