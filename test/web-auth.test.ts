import assert from 'node:assert/strict';
import test from 'node:test';
import { FeishuWebAuth } from '../src/oauth/web.js';
import { Logger } from '../src/utils/log.js';

function makeAuth(options: {
  scopes?: string[];
  sessionTtlMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
} = {}): FeishuWebAuth {
  return new FeishuWebAuth({
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'https://open.feishu.cn',
    accountsDomain: 'https://accounts.feishu.cn',
    scopes: options.scopes ?? [],
    sessionTtlMs: options.sessionTtlMs ?? 60_000,
    logger: new Logger('error'),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function bodyOf(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
}

test('authorizeUrl includes client_id, redirect_uri, state and scopes', () => {
  const auth = makeAuth({ scopes: ['contact:user.base:readonly', 'calendar:calendar'] });
  const url = new URL(
    auth.authorizeUrl('https://bot.example.com/auth/feishu/callback', 'state-1'),
  );
  assert.equal(url.origin, 'https://accounts.feishu.cn');
  assert.equal(url.pathname, '/open-apis/authen/v1/authorize');
  assert.equal(url.searchParams.get('client_id'), 'cli_test');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'https://bot.example.com/auth/feishu/callback',
  );
  assert.equal(url.searchParams.get('state'), 'state-1');
  assert.equal(
    url.searchParams.get('scope'),
    'contact:user.base:readonly calendar:calendar',
  );
});

test('authorizeUrl omits scope when only identity is requested', () => {
  const url = new URL(
    makeAuth().authorizeUrl('https://bot.example.com/auth/feishu/callback', 's'),
  );
  assert.equal(url.searchParams.has('scope'), false);
});

test('callbackUrl prefers the configured public URL', () => {
  const auth = new FeishuWebAuth({
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'https://open.feishu.cn',
    accountsDomain: 'https://accounts.feishu.cn',
    publicUrl: 'https://bot.example.com/',
    logger: new Logger('error'),
  });
  assert.equal(
    auth.callbackUrl('http://internal:3227'),
    'https://bot.example.com/auth/feishu/callback',
  );
  assert.equal(
    makeAuth().callbackUrl('https://relative.example.com'),
    'https://relative.example.com/auth/feishu/callback',
  );
});

test('OAuth state is single use and expires', () => {
  let now = 1_000_000;
  const auth = makeAuth({ now: () => now });
  const state = auth.createState('https://bot.example.com/auth/feishu/callback');
  assert.equal(
    auth.consumeState(state),
    'https://bot.example.com/auth/feishu/callback',
  );
  assert.equal(auth.consumeState(state), undefined);

  const expired = auth.createState('https://bot.example.com/auth/feishu/callback');
  now += 10 * 60 * 1000 + 1;
  assert.equal(auth.consumeState(expired), undefined);
});

test('browser login exchanges the code with redirect_uri and reads the user', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let now = 1_700_000_000_000;
  const auth = makeAuth({
    now: () => now,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      const url = String(input);
      if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
        return jsonResponse({
          code: 0,
          access_token: 'user-access',
          refresh_token: 'user-refresh',
          expires_in: 7200,
          refresh_token_expires_in: 604800,
        });
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return jsonResponse({
          code: 0,
          data: {
            open_id: 'ou_user',
            name: '测试用户',
            avatar_url: 'https://example.com/avatar.png',
          },
        });
      }
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch,
  });

  const user = await auth.completeLogin(
    'code-1',
    'https://bot.example.com/auth/feishu/callback',
  );
  assert.deepEqual(user, {
    openId: 'ou_user',
    name: '测试用户',
    avatarUrl: 'https://example.com/avatar.png',
  });

  const tokenCall = calls[0];
  assert.ok(tokenCall);
  assert.match(tokenCall.url, /\/open-apis\/authen\/v2\/oauth\/token$/);
  assert.equal(tokenCall.init?.method, 'POST');
  assert.match(
    String((tokenCall.init?.headers as Record<string, string>)['content-type']),
    /application\/json/,
  );
  assert.deepEqual(bodyOf(tokenCall.init), {
    grant_type: 'authorization_code',
    client_id: 'cli_test',
    client_secret: 'secret',
    code: 'code-1',
    redirect_uri: 'https://bot.example.com/auth/feishu/callback',
  });

  const userCall = calls[1];
  assert.ok(userCall);
  assert.equal(
    (userCall.init?.headers as Record<string, string>)['authorization'],
    'Bearer user-access',
  );

  // 会话按 TTL 过期。
  const { id } = auth.createSession(user);
  assert.equal(auth.getSession(id)?.user.openId, 'ou_user');
  now += 60_001;
  assert.equal(auth.getSession(id), undefined);
});

test('JSAPI login omits redirect_uri', async () => {
  let body: Record<string, unknown> | undefined;
  const auth = makeAuth({
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
        body = bodyOf(init);
        return jsonResponse({
          access_token: 'user-access',
          expires_in: 7200,
          refresh_token_expires_in: 604800,
        });
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return jsonResponse({ code: 0, data: { open_id: 'ou_jsapi' } });
      }
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch,
  });

  const user = await auth.completeLogin('code-2');
  assert.deepEqual(user, { openId: 'ou_jsapi' });
  assert.ok(body);
  assert.equal('redirect_uri' in body, false);
  assert.equal(body.code, 'code-2');
});

test('token exchange errors are surfaced without leaking the code', async () => {
  const auth = makeAuth({
    fetchImpl: (async () =>
      jsonResponse(
        { code: 20003, error: 'invalid_grant', error_description: 'code expired' },
        400,
      )) as typeof fetch,
  });
  await assert.rejects(
    () => auth.completeLogin('secret-code'),
    (error: Error) => {
      assert.match(error.message, /invalid_grant/);
      assert.doesNotMatch(error.message, /secret-code/);
      return true;
    },
  );
});

test('session store supports destroy and capacity eviction', () => {
  const auth = makeAuth({ sessionTtlMs: 60_000 });
  const marker = auth.createSession({ openId: 'ou_marker' });
  assert.equal(auth.getSession(marker.id)?.user.openId, 'ou_marker');
  auth.destroySession(marker.id);
  assert.equal(auth.getSession(marker.id), undefined);

  const oldest = auth.createSession({ openId: 'ou_oldest' });
  for (let i = 0; i < 5_001; i += 1) {
    auth.createSession({ openId: `ou_${i}` });
  }
  // 最多保留 5000 条；最早的会被淘汰。
  assert.equal(auth.getSession(oldest.id), undefined);
});
