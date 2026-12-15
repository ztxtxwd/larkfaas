import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { SessionManager } from '../src/agent/manager.js';
import type { BotHandler } from '../src/bot/handler.js';
import { loadConfig } from '../src/config.js';
import { createAppServer } from '../src/http/server.js';
import { LarkEventVerifier } from '../src/lark/events.js';
import { Logger } from '../src/utils/log.js';

const env = {
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  LARK_VERIFICATION_TOKEN: 'verify-token',
  LARK_PUBLIC_URL: 'https://bot.example.com',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
};

test('Hono server serves the homepage, health, webhook and login routes', async () => {
  const config = loadConfig(env);
  const logger = new Logger('error');
  const sessions = {
    stats: () => ({ active: 0 }),
  } as unknown as SessionManager;
  const handler = {
    onEvent: async () => undefined,
  } as unknown as BotHandler;
  const verifier = new LarkEventVerifier({
    verificationToken: 'verify-token',
    logger,
  });
  const app = createAppServer({
    config,
    verifier,
    handler,
    sessions,
    logger,
    modelDisplay: 'test-model',
    configureWeb: (hono, { readSession }) => {
      hono.get('/api/custom', (c) => {
        const session = readSession(c);
        return c.json({ ok: true, authenticated: Boolean(session) });
      });
    },
  });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type') ?? '', /text\/html/);
    assert.match(home.headers.get('cache-control') ?? '', /no-store/);
    const html = await home.text();
    assert.match(html, /使用飞书登录/);
    assert.match(html, /"appId":"cli_test"/);
    assert.match(html, /"autoLogin":true/);
    assert.doesNotMatch(html, /secret/);

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as {
      ok: boolean;
      uptimeSec: number;
      sessions: unknown;
      model: string;
    };
    assert.equal(healthBody.ok, true);
    assert.equal(typeof healthBody.uptimeSec, 'number');
    assert.deepEqual(healthBody.sessions, { active: 0 });
    assert.equal(healthBody.model, 'test-model');

    const challenge = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'url_verification',
        token: 'verify-token',
        challenge: 'ch-1',
      }),
    });
    assert.equal(challenge.status, 200);
    assert.deepEqual(await challenge.json(), { challenge: 'ch-1' });

    const rejected = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'url_verification', token: 'wrong', challenge: 'x' }),
    });
    assert.equal(rejected.status, 401);

    const methodNotAllowed = await fetch(`${base}/webhook`);
    assert.equal(methodNotAllowed.status, 405);
    assert.equal(methodNotAllowed.headers.get('allow'), 'POST');

    const login = await fetch(`${base}/auth/feishu/login`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    const location = new URL(login.headers.get('location') ?? '');
    assert.equal(location.origin, 'https://accounts.feishu.cn');
    assert.equal(location.pathname, '/open-apis/authen/v1/authorize');
    assert.equal(location.searchParams.get('client_id'), 'cli_test');
    assert.equal(
      location.searchParams.get('redirect_uri'),
      'https://bot.example.com/auth/feishu/callback',
    );
    assert.ok(location.searchParams.get('state'));
    const stateCookie = login.headers.get('set-cookie') ?? '';
    assert.match(stateCookie, /larkfaas_oauth_state=/);
    assert.match(stateCookie, /HttpOnly/i);
    assert.match(stateCookie, /Secure/i);

    const callback = await fetch(
      `${base}/auth/feishu/callback?code=x&state=wrong`,
      { redirect: 'manual' },
    );
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/?auth_error=state_mismatch');

    const me = await fetch(`${base}/api/auth/me`);
    assert.deepEqual(await me.json(), { authenticated: false });

    const crossSite = await fetch(`${base}/api/auth/feishu/jsapi`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ code: 'x' }),
    });
    assert.equal(crossSite.status, 403);

    const badBody = await fetch(`${base}/api/auth/feishu/jsapi`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    assert.equal(badBody.status, 400);

    const logout = await fetch(`${base}/api/auth/logout`, { method: 'POST' });
    assert.equal(logout.status, 200);
    assert.deepEqual(await logout.json(), { ok: true });

    const custom = await fetch(`${base}/api/custom`);
    assert.equal(custom.status, 200);
    assert.deepEqual(await custom.json(), { ok: true, authenticated: false });

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { code: 404, msg: 'not found' });
  } finally {
    await app.close();
  }
});
