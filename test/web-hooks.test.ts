import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { SessionManager } from '../src/agent/manager.js';
import { BotHandler, parseCardActionEvent } from '../src/bot/handler.js';
import { loadConfig } from '../src/config.js';
import { createAppServer, type WebAppContext } from '../src/http/server.js';
import { LarkEventVerifier } from '../src/lark/events.js';
import type { Lark } from '../src/lark/index.js';
import { Logger } from '../src/utils/log.js';

const silent = new Logger('error');

const env = {
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  LARK_VERIFICATION_TOKEN: 'verify-token',
  LARK_PUBLIC_URL: 'https://bot.example.com',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
  LOG_LEVEL: 'error',
};

const lark = {
  appId: 'cli_test',
  im: {},
  contact: { getUserNames: async () => new Map() },
} as unknown as Lark;

const sessions = {
  stats: () => ({ sessions: 0, running: 0, aliases: 0 }),
  resolveKey: () => 'oc_test',
  hasThreadSession: () => false,
  get: () => undefined,
  getOrCreate: () => {
    throw new Error('should not create session for card callbacks');
  },
} as unknown as SessionManager;

function makeHandler(
  extra: Partial<ConstructorParameters<typeof BotHandler>[0]> = {},
): BotHandler {
  return new BotHandler({
    lark,
    config: loadConfig(env),
    sessions,
    images: { loadMany: async () => new Map() } as never,
    files: { loadMany: async () => new Map() } as never,
    logger: silent,
    modelDisplay: 'test-model',
    botName: 'test-bot',
    ...extra,
  });
}

test('BotHandler.handleSyncEvent parses v2 and legacy card callbacks synchronously', async () => {
  const seen: Array<{ eventType: string; legacy: boolean; openId?: string; action?: unknown }> = [];
  const handler = makeHandler({
    onCardAction: (event) => {
      seen.push({
        eventType: event.eventType,
        legacy: event.legacy,
        ...(event.openId ? { openId: event.openId } : {}),
        action: event.action?.value,
      });
      return { toast: { type: 'info', content: '已处理' } };
    },
  });

  const v2 = await handler.handleSyncEvent({
    header: { event_id: 'evt_1', event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_user' },
      action: { tag: 'button', value: { action: 'refresh' } },
      context: { open_message_id: 'om_1', open_chat_id: 'oc_1' },
    },
  });
  assert.equal(v2.handled, true);
  assert.deepEqual(v2.result, { toast: { type: 'info', content: '已处理' } });

  const legacy = await handler.handleSyncEvent({
    token: 'verify-token',
    open_id: 'ou_legacy',
    open_message_id: 'om_old',
    open_chat_id: 'oc_old',
    action: { tag: 'button', value: { action: 'old' } },
  });
  assert.equal(legacy.handled, true);
  assert.deepEqual(seen, [
    { eventType: 'card.action.trigger', legacy: false, openId: 'ou_user', action: { action: 'refresh' } },
    { eventType: 'card.action.trigger', legacy: true, openId: 'ou_legacy', action: { action: 'old' } },
  ]);

  // 旧扁平事件解析也导出给业务直接使用。
  const parsed = parseCardActionEvent({
    open_id: 'ou_flat',
    open_message_id: 'om_flat',
    action: { tag: 'button', value: 1 },
  });
  assert.equal(parsed.legacy, true);
  assert.equal(parsed.openMessageId, 'om_flat');
  assert.equal(parsed.openId, 'ou_flat');
});

test('BotHandler calls onLarkEvent for non-message events and supports generic sync onEvent', async () => {
  const larkEvents: string[] = [];
  const handler = makeHandler({
    onLarkEvent: async (payload, context) => {
      larkEvents.push(`${context.eventType}:${payload.event?.chat_id ?? ''}`);
    },
    onEvent: (payload, context) => {
      if (context.eventType === 'custom.sync') return { handled: true, echoed: payload.event?.value };
      return undefined;
    },
  });
  await handler.onEvent({
    header: { event_type: 'im.chat.member.bot.added_v1' },
    event: { chat_id: 'oc_join' },
  });
  await handler.onEvent({
    header: { event_type: 'im.chat.access_event.bot_p2p_chat_created_v1' },
    event: { chat_id: 'oc_p2p' },
  });
  assert.deepEqual(larkEvents, [
    'im.chat.member.bot.added_v1:oc_join',
    'im.chat.access_event.bot_p2p_chat_created_v1:oc_p2p',
  ]);

  const sync = await handler.handleSyncEvent({
    header: { event_type: 'custom.sync' },
    event: { value: 42 },
  });
  assert.equal(sync.handled, true);
  assert.deepEqual(sync.result, { handled: true, echoed: 42 });

  const asyncEvent = await handler.handleSyncEvent({
    header: { event_type: 'im.message.receive_v1' },
    event: {},
  });
  assert.equal(asyncEvent.handled, false);
});

test('HTTP sync card callback returns response body immediately and skips async dedupe', async () => {
  const config = loadConfig({ ...env, LARK_WEBHOOK_PATHS: '/webhook,/feishu/events' });
  let calls = 0;
  const handler = makeHandler({
    onCardAction: (event) => {
      calls += 1;
      return {
        toast: { type: 'success', content: `card:${String(event.action?.value && (event.action.value as { id?: string }).id)}` },
      };
    },
  });
  const verifier = new LarkEventVerifier({
    verificationToken: 'verify-token',
    logger: silent,
  });
  const app = createAppServer({
    config,
    verifier,
    handler,
    sessions,
    logger: silent,
    modelDisplay: 'test-model',
  });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    const body = {
      header: { event_id: 'evt_card_http', event_type: 'card.action.trigger', token: 'verify-token' },
      event: {
        operator: { open_id: 'ou_user' },
        action: { tag: 'button', value: { id: 'abc' } },
        context: { open_message_id: 'om_1', open_chat_id: 'oc_1' },
      },
    };
    for (const path of ['/webhook', '/feishu/events']) {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        toast: { type: 'success', content: 'card:abc' },
      });
    }
    // 同一个 event_id 重复调用也直接同步执行（卡片回调依赖重试拿到响应）。
    assert.equal(calls, 2);

    // 第三个等价入口已配置时也应存在；未配置路径则 404。
    const notConfigured = await fetch(`${base}/feishu/card`, { method: 'POST', body: '{}' });
    assert.equal(notConfigured.status, 404);
  } finally {
    await app.close();
  }
});

test('WebAppContext exposes dependencies, handleWebhook, and can disable/override built-in pages', async () => {
  const config = loadConfig({ ...env, LARK_WEB_HOOK: undefined });
  const handler = makeHandler({
    onCardAction: () => ({ toast: { type: 'info', content: 'custom-route' } }),
  });
  const verifier = new LarkEventVerifier({ verificationToken: 'verify-token', logger: silent });
  let captured: WebAppContext | undefined;
  const fakeImages = { marker: 'images' };
  const fakeFiles = { marker: 'files' };
  const app = createAppServer({
    config,
    verifier,
    handler,
    sessions,
    logger: silent,
    modelDisplay: 'test-model',
    lark,
    images: fakeImages as never,
    files: fakeFiles as never,
    web: { home: false, auth: false },
    configureWeb: (hono, context) => {
      captured = context;
      hono.get('/', (c) => c.html('<h1>my workbench</h1>'));
      hono.post('/feishu/card', (c) => context.handleWebhook(c));
    },
  });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    assert.equal(captured?.lark, lark);
    assert.equal(captured?.images, fakeImages);
    assert.equal(captured?.files, fakeFiles);
    assert.equal(captured?.sessions, sessions);
    assert.equal(captured?.handler, handler);
    assert.equal(typeof captured?.handleWebhook, 'function');

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /my workbench/);

    const authRoute = await fetch(`${base}/auth/feishu/login`, { redirect: 'manual' });
    assert.equal(authRoute.status, 404);

    const card = await fetch(`${base}/feishu/card`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        header: { event_id: 'evt_custom_route', event_type: 'card.action.trigger', token: 'verify-token' },
        event: { action: { tag: 'button', value: {} }, context: {} },
      }),
    });
    assert.equal(card.status, 200);
    assert.deepEqual(await card.json(), { toast: { type: 'info', content: 'custom-route' } });
  } finally {
    await app.close();
  }

  // 自定义首页渲染函数
  const homeConfig = loadConfig(env);
  const homeApp = createAppServer({
    config: homeConfig,
    verifier,
    handler,
    sessions,
    logger: silent,
    modelDisplay: 'test-model',
    web: {
      home: ({ c }) => {
        c.header('x-custom-home', '1');
        return c.html('<h1>custom renderer</h1>');
      },
    },
  });
  await new Promise<void>((resolve) => homeApp.server.listen(0, '127.0.0.1', resolve));
  const homeBase = `http://127.0.0.1:${(homeApp.server.address() as AddressInfo).port}`;
  try {
    const response = await fetch(`${homeBase}/`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-custom-home'), '1');
    assert.match(await response.text(), /custom renderer/);
  } finally {
    await homeApp.close();
  }
});
