import assert from 'node:assert/strict';
import test from 'node:test';
import { LarkHttpClient } from '../src/lark/client.js';
import { LarkIm } from '../src/lark/im.js';
import { LarkMessages } from '../src/lark/format.js';
import { Logger } from '../src/utils/log.js';

const silent = new Logger('error');

interface Call {
  url: string;
  method: string;
  body?: string;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function setup() {
  const calls: Call[] = [];
  let tokenCalls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });

    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      tokenCalls += 1;
      return jsonResponse({ code: 0, tenant_access_token: 'token', expire: 7200 });
    }
    if (url.includes('/im/v1/messages?') && method === 'GET') {
      return jsonResponse({
        code: 0,
        data: {
          items: [
            {
              message_id: 'om_latest',
              chat_id: 'oc_1',
              msg_type: 'text',
              body: { content: JSON.stringify({ text: 'latest' }) },
              sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
              create_time: '1700000000000',
            },
          ],
          has_more: false,
        },
      });
    }
    if (url.includes('/reply')) {
      return jsonResponse({
        code: 0,
        data: { message_id: 'om_reply', chat_id: 'oc_1', thread_id: 'omt_1' },
      });
    }
    const pathname = new URL(url).pathname;
    if (pathname.includes('/reactions/')) {
      return jsonResponse({ code: 0, data: {} });
    }
    if (pathname.endsWith('/reactions')) {
      if (method === 'GET') {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                reaction_id: 'rx_1',
                operator: { operator_id: 'cli_test', operator_type: 'app' },
                reaction_type: { emoji_type: 'OnIt' },
              },
            ],
            has_more: false,
          },
        });
      }
      return jsonResponse({ code: 0, data: { reaction_id: 'rx_1' } });
    }
    if (url.includes('/im/v1/messages') && method === 'POST') {
      return jsonResponse({
        code: 0,
        data: { message_id: 'om_sent', chat_id: 'oc_1', create_time: '1700000000000' },
      });
    }
    return jsonResponse({ code: 404, msg: `unexpected ${method} ${url}` });
  }) as typeof fetch;

  const client = new LarkHttpClient({
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'https://open.feishu.cn',
    logger: silent,
    fetchImpl,
  });
  const im = new LarkIm(client, silent);
  return { calls, im, tokenCalls: () => tokenCalls };
}

test('sendToChat uses chat_id receive type', async () => {
  const { calls, im, tokenCalls } = setup();
  const sent = await im.sendToChat('oc_1', LarkMessages.text('hi'));
  assert.equal(sent.messageId, 'om_sent');
  const call = calls.find((c) => c.url.includes('/im/v1/messages?receive_id_type=chat_id'));
  assert.ok(call);
  const body = JSON.parse(call.body ?? '{}') as Record<string, unknown>;
  assert.equal(body.receive_id, 'oc_1');
  assert.equal(body.msg_type, 'text');
  assert.equal(body.content, JSON.stringify({ text: 'hi' }));
  assert.equal(tokenCalls(), 1);
});

test('sendToThread resolves latest message then replies in thread', async () => {
  const { calls, im } = setup();
  const sent = await im.sendToThread('omt_1', LarkMessages.text('thread hi'));
  assert.equal(sent.threadId, 'omt_1');
  const list = calls.find(
    (c) =>
      c.url.includes('/im/v1/messages?') &&
      c.url.includes('container_id_type=thread') &&
      c.url.includes('container_id=omt_1'),
  );
  assert.ok(list);
  const reply = calls.find((c) => c.url.includes('/im/v1/messages/om_latest/reply'));
  assert.ok(reply);
  const body = JSON.parse(reply.body ?? '{}') as Record<string, unknown>;
  assert.equal(body.reply_in_thread, true);
  assert.equal(body.msg_type, 'text');
});

test('reaction add and remove-by-emoji', async () => {
  const { calls, im } = setup();
  const reactionId = await im.addReaction('om_1', 'OnIt');
  assert.equal(reactionId, 'rx_1');
  const removed = await im.removeReactionByEmoji('om_1', 'OnIt');
  assert.equal(removed, 1);
  const del = calls.find((c) => c.method === 'DELETE' && c.url.includes('/reactions/rx_1'));
  assert.ok(del);
});

test('removeOwnReaction deletes by reaction_id without listing reactions', async () => {
  const { calls, im } = setup();
  const removed = await im.removeOwnReaction('om_1', 'OnIt', 'rx_1');
  assert.equal(removed, 1);
  assert.ok(calls.find((c) => c.method === 'DELETE' && c.url.includes('/reactions/rx_1')));
  assert.equal(calls.some((c) => c.method === 'GET' && c.url.includes('/reactions')), false);
});

test('removeOwnReaction falls back to list + emoji when reaction_id is missing', async () => {
  const { calls, im } = setup();
  const removed = await im.removeOwnReaction('om_1', 'OnIt');
  assert.equal(removed, 1);
  assert.ok(calls.find((c) => c.method === 'GET' && c.url.includes('/reactions')));
  assert.ok(calls.find((c) => c.method === 'DELETE' && c.url.includes('/reactions/rx_1')));
});

test('pagination stops when page_token repeats instead of looping forever', async () => {
  let reactionLists = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'token', expire: 7200 });
    }
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/reactions') && method === 'GET') {
      reactionLists += 1;
      // 服务端卡死：永远返回同一个 page_token 且 has_more=true。
      return jsonResponse({
        code: 0,
        data: {
          items: [
            {
              reaction_id: 'rx_1',
              operator: { operator_id: 'cli_other', operator_type: 'app' },
              reaction_type: { emoji_type: 'OnIt' },
            },
          ],
          has_more: true,
          page_token: 'same-token',
        },
      });
    }
    if (pathname.endsWith('/reactions') && method === 'POST') {
      return jsonResponse({ code: 0, data: { reaction_id: 'rx_1' } });
    }
    return jsonResponse({ code: 404, msg: `unexpected ${method} ${url}` });
  }) as typeof fetch;
  const client = new LarkHttpClient({
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'https://open.feishu.cn',
    logger: silent,
    fetchImpl,
  });
  const im = new LarkIm(client, silent);
  const removed = await im.removeReactionByEmoji('om_1', 'OnIt');
  assert.equal(removed, 0);
  assert.equal(reactionLists, 2);
});
