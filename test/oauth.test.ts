import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionManager } from '../src/agent/manager.js';
import { handleCommand, type CommandDeps } from '../src/bot/commands.js';
import { loadConfig, type OAuthConfig } from '../src/config.js';
import { LarkMessages, type OutboundMessage } from '../src/lark/index.js';
import type { Lark, LarkMessage } from '../src/lark/index.js';
import { buildAppLink } from '../src/oauth/device.js';
import { loadForwardedImage } from '../src/oauth/forwarded.js';
import { UserOAuthService, type AuthorizationSuccess } from '../src/oauth/service.js';
import type { StoredUserToken, UserTokenStore } from '../src/oauth/store.js';
import type { ImageFileStore } from '../src/utils/image-store.js';
import { Logger } from '../src/utils/log.js';

const oauthConfig: OAuthConfig = {
  enabled: true,
  appId: 'cli_bot',
  appSecret: 'bot-secret',
  larkflareAppId: 'cli_larkflare',
  larkflareAppSecret: 'larkflare-secret',
  larkflareDomain: 'https://open.feishu.cn',
  database: 'larkfaas',
  scopes: [
    'im:message:readonly',
    'im:message.group_msg:get_as_user',
    'im:message.p2p_msg:get_as_user',
    'offline_access',
  ],
  webScopes: [],
  webSessionTtlMs: 7 * 24 * 60 * 60 * 1000,
  accountsDomain: 'https://accounts.feishu.cn',
  applinkMode: 'sidebar-semi',
  deviceTimeoutMs: 600_000,
  expirySkewMs: 60_000,
  historyWindowMs: 600_000,
};

class FakeStore implements UserTokenStore {
  readonly tokens = new Map<string, StoredUserToken>();

  async get(openId: string): Promise<StoredUserToken | undefined> {
    return this.tokens.get(openId);
  }

  async put(token: StoredUserToken): Promise<void> {
    this.tokens.set(token.openId, token);
  }

  async delete(openId: string): Promise<void> {
    this.tokens.delete(openId);
  }

  async close(): Promise<void> {
    // no-op
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function headerValue(init: RequestInit | undefined, name: string): string | undefined {
  const headers = init?.headers;
  if (!headers || headers instanceof Headers || Array.isArray(headers)) return undefined;
  return (headers as Record<string, string>)[name];
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 让出一个宏任务，确保所有已排队的微任务（轮询/刷新推进）都跑完。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('device authorization stores the authorized user token', async () => {
  const store = new FakeStore();
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/oauth/v1/device_authorization')) {
      assert.match(headerValue(init, 'authorization') ?? '', /^Basic /);
      return jsonResponse({
        device_code: 'device-code',
        user_code: 'USER-1',
        verification_uri: 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow',
        verification_uri_complete:
          'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow&user_code=USER-1',
        expires_in: 600,
        interval: 5,
      });
    }
    if (url.includes('/open-apis/authen/v2/oauth/token')) {
      return jsonResponse({
        access_token: 'user-access',
        refresh_token: 'user-refresh',
        expires_in: 7200,
        refresh_token_expires_in: 604800,
        scope: oauthConfig.scopes.join(' '),
        token_type: 'Bearer',
      });
    }
    if (url.includes('/open-apis/authen/v1/user_info')) {
      return jsonResponse({ code: 0, data: { open_id: 'ou_author', name: '授权用户' } });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const service = new UserOAuthService(
    oauthConfig,
    store,
    new Logger('error'),
    fetchImpl,
    async () => undefined,
  );
  const success = new Promise<AuthorizationSuccess>((resolve) => {
    void service.startAuthorization('ou_initiator', { onSuccess: resolve }).then((start) => {
      const appLink = new URL(start.appLink);
      assert.equal(appLink.origin + appLink.pathname, 'https://applink.feishu.cn/client/web_url/open');
      assert.equal(appLink.searchParams.get('mode'), 'sidebar-semi');
      assert.equal(
        appLink.searchParams.get('url'),
        'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow&user_code=USER-1',
      );
      assert.equal(start.userCode, 'USER-1');
    });
  });

  const result = await success;
  assert.deepEqual(result, {
    openId: 'ou_author',
    initiatorOpenId: 'ou_initiator',
    matched: false,
    name: '授权用户',
    persisted: true,
  });
  assert.equal(store.tokens.get('ou_author')?.accessToken, 'user-access');
  assert.equal(await service.getAccessToken('ou_author'), 'user-access');
  assert.ok(calls.some((url) => url.includes('/open-apis/authen/v1/user_info')));
  await service.close();
});

test('expired access token refreshes and updates the store', async () => {
  const store = new FakeStore();
  store.tokens.set('ou_user', {
    openId: 'ou_user',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: Date.now() - 1000,
    refreshExpiresAt: Date.now() + 86_400_000,
    updatedAt: Date.now() - 10_000,
  });
  let tokenBody = '';
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/open-apis/authen/v2/oauth/token')) {
      tokenBody = String(init?.body ?? '');
      return jsonResponse({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 7200,
        refresh_token_expires_in: 604800,
        scope: oauthConfig.scopes.join(' '),
      });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const service = new UserOAuthService(
    oauthConfig,
    store,
    new Logger('error'),
    fetchImpl,
    async () => undefined,
  );
  assert.equal(await service.getAccessToken('ou_user'), 'new-access');
  assert.match(tokenBody, /grant_type=refresh_token/);
  assert.equal(store.tokens.get('ou_user')?.accessToken, 'new-access');
  assert.equal(store.tokens.get('ou_user')?.refreshToken, 'new-refresh');
  await service.close();
});

test('concurrent refresh shares a single request and keeps the rotated token', async () => {
  const store = new FakeStore();
  store.tokens.set('ou_user', {
    openId: 'ou_user',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: Date.now() - 1000,
    refreshExpiresAt: Date.now() + 86_400_000,
    updatedAt: Date.now() - 10_000,
  });
  const gate = deferred();
  let refreshCalls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/open-apis/authen/v2/oauth/token')) {
      refreshCalls += 1;
      await gate.promise;
      return jsonResponse({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 7200,
        refresh_token_expires_in: 604800,
        scope: oauthConfig.scopes.join(' '),
      });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const service = new UserOAuthService(
    oauthConfig,
    store,
    new Logger('error'),
    fetchImpl,
    async () => undefined,
  );
  const first = service.getAccessToken('ou_user');
  const second = service.getAccessToken('ou_user');
  await tick();
  assert.equal(refreshCalls, 1);

  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), ['new-access', 'new-access']);
  assert.equal(refreshCalls, 1);
  assert.equal(store.tokens.get('ou_user')?.accessToken, 'new-access');
  assert.equal(store.tokens.get('ou_user')?.refreshToken, 'new-refresh');
  assert.equal(await service.getAccessToken('ou_user'), 'new-access');
  assert.equal(refreshCalls, 1);
  await service.close();
});

test('logout during an in-flight refresh is not undone when the refresh lands', async () => {
  const store = new FakeStore();
  store.tokens.set('ou_user', {
    openId: 'ou_user',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: Date.now() - 1000,
    refreshExpiresAt: Date.now() + 86_400_000,
    updatedAt: Date.now() - 10_000,
  });
  const gate = deferred();
  let refreshCalls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/open-apis/authen/v2/oauth/token')) {
      refreshCalls += 1;
      await gate.promise;
      return jsonResponse({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 7200,
        refresh_token_expires_in: 604800,
        scope: oauthConfig.scopes.join(' '),
      });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const service = new UserOAuthService(
    oauthConfig,
    store,
    new Logger('error'),
    fetchImpl,
    async () => undefined,
  );
  const pending = service.getAccessToken('ou_user');
  await tick();
  assert.equal(refreshCalls, 1);
  assert.equal(await service.logout('ou_user'), true);
  assert.equal(store.tokens.has('ou_user'), false);

  gate.resolve();
  assert.equal(await pending, undefined);
  assert.equal(store.tokens.has('ou_user'), false);
  assert.equal(await service.getAccessToken('ou_user'), undefined);
  await service.close();
});

test('stale poller does not cancel a newer authorization for the same user', async () => {
  const store = new FakeStore();
  const delayGate1 = deferred();
  const delayGate2 = deferred();
  const pollGate1 = deferred();
  let deviceSeq = 0;
  let delayCalls = 0;
  const tokenCalls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/oauth/v1/device_authorization')) {
      deviceSeq += 1;
      return jsonResponse({
        device_code: `device-code-${deviceSeq}`,
        user_code: `USER-${deviceSeq}`,
        verification_uri: 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow',
        verification_uri_complete:
          `https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow&user_code=USER-${deviceSeq}`,
        expires_in: 600,
        interval: 5,
      });
    }
    if (url.includes('/open-apis/authen/v2/oauth/token')) {
      const body = String(init?.body ?? '');
      tokenCalls.push(body);
      if (body.includes('device_code=device-code-1')) {
        await pollGate1.promise;
        return jsonResponse({ error: 'access_denied', error_description: 'denied' });
      }
      return jsonResponse({ error: 'authorization_pending' });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
  const delayFn = async () => {
    delayCalls += 1;
    await (delayCalls === 1 ? delayGate1.promise : delayGate2.promise);
  };

  const service = new UserOAuthService(
    oauthConfig,
    store,
    new Logger('error'),
    fetchImpl,
    delayFn,
  );
  const successes1: unknown[] = [];
  const successes2: unknown[] = [];
  const failures1: string[] = [];
  const failures2: string[] = [];

  const start1 = await service.startAuthorization('ou_initiator', {
    onSuccess: (result) => {
      successes1.push(result);
    },
    onFailure: (reason) => {
      failures1.push(reason);
    },
  });
  assert.equal(start1.userCode, 'USER-1');
  assert.equal(delayCalls, 1);

  // P1 的轮询卡在 token 网络请求里时，用户 logout 并重新发起 P2。
  delayGate1.resolve();
  await tick();
  assert.equal(tokenCalls.length, 1);
  assert.match(tokenCalls[0] ?? '', /device-code-1/);

  await service.logout('ou_initiator');
  const start2 = await service.startAuthorization('ou_initiator', {
    onSuccess: (result) => {
      successes2.push(result);
    },
    onFailure: (reason) => {
      failures2.push(reason);
    },
  });
  assert.equal(start2.userCode, 'USER-2');
  assert.equal(start2.reused, false);

  // P1 的轮询这才返回「已拒绝」：旧轮询必须静默退出，不删 P2、不触发任何回调。
  pollGate1.resolve();
  await tick();
  await tick();

  assert.deepEqual(successes1, []);
  assert.deepEqual(failures1, []);
  assert.deepEqual(successes2, []);
  assert.deepEqual(failures2, []);
  assert.equal(store.tokens.size, 0);
  assert.equal(tokenCalls.filter((body) => body.includes('device-code-2')).length, 0);

  // P2 仍是当前 pending：再次发起会复用它（若被 P1 删除则会新建 device-code-3）。
  const again = await service.startAuthorization('ou_initiator', {});
  assert.equal(again.reused, true);
  assert.equal(again.userCode, 'USER-2');
  await service.close();
});

test('device flow completing for another user reports matched=false and stores under the author', async () => {
  const store = new FakeStore();
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/oauth/v1/device_authorization')) {
      return jsonResponse({
        device_code: 'device-code',
        user_code: 'USER-1',
        verification_uri: 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow',
        verification_uri_complete:
          'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow&user_code=USER-1',
        expires_in: 600,
        interval: 5,
      });
    }
    if (url.includes('/open-apis/authen/v2/oauth/token')) {
      return jsonResponse({
        access_token: 'other-access',
        refresh_token: 'other-refresh',
        expires_in: 7200,
        refresh_token_expires_in: 604800,
        scope: oauthConfig.scopes.join(' '),
        token_type: 'Bearer',
      });
    }
    if (url.includes('/open-apis/authen/v1/user_info')) {
      return jsonResponse({ code: 0, data: { open_id: 'ou_other', name: '其他用户' } });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const service = new UserOAuthService(
    oauthConfig,
    store,
    new Logger('error'),
    fetchImpl,
    async () => undefined,
  );
  const result = await new Promise<AuthorizationSuccess>((resolve) => {
    void service.startAuthorization('ou_initiator', { onSuccess: resolve });
  });

  assert.equal(result.openId, 'ou_other');
  assert.equal(result.initiatorOpenId, 'ou_initiator');
  assert.equal(result.matched, false);
  assert.equal(result.persisted, true);
  assert.equal(store.tokens.get('ou_other')?.accessToken, 'other-access');
  assert.equal(store.tokens.has('ou_initiator'), false);
  await service.close();
});

test('sidebar app link supports feishu and lark applink hosts', () => {
  const app = {
    appId: 'cli_test',
    appSecret: 'test-secret',
    domain: 'https://open.feishu.cn',
    accountsDomain: 'https://accounts.feishu.cn',
  };
  const verificationUrl =
    'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow&user_code=USER-1';
  const feishuLink = new URL(
    buildAppLink(verificationUrl, { mode: 'sidebar-semi', app }),
  );
  assert.equal(feishuLink.origin, 'https://applink.feishu.cn');
  assert.equal(feishuLink.pathname, '/client/web_url/open');
  assert.equal(feishuLink.searchParams.get('mode'), 'sidebar-semi');
  assert.equal(feishuLink.searchParams.get('url'), verificationUrl);

  const larkLink = new URL(
    buildAppLink('https://example.com/oauth', {
      app: { ...app, accountsDomain: 'https://accounts.larksuite.com' },
    }),
  );
  assert.equal(larkLink.origin, 'https://applink.larksuite.com');
});

test('forwarded image resolves through the source chat and original image_key', async () => {
  const original: LarkMessage = {
    messageId: 'om_original',
    chatId: 'oc_source',
    msgType: 'image',
    content: JSON.stringify({ image_key: 'img_original' }),
    createTime: 1796958544869,
    sender: { id: 'cli_app', idType: 'app_id', senderType: 'app' },
    mentions: [],
  };
  const child: LarkMessage = {
    ...original,
    messageId: 'om_original',
    parentId: 'om_merge_parent',
    content: JSON.stringify({ image_key: 'img_merged_copy' }),
  };
  const downloads: Array<{ messageId: string; imageKey: string }> = [];
  const lark = {
    im: {
      getChatHistoryAsUser: async (token: string, chatId: string) => {
        assert.equal(token, 'user-token');
        assert.equal(chatId, 'oc_source');
        return { messages: [original], hasMore: false };
      },
      downloadResourceAsUser: async (
        token: string,
        messageId: string,
        imageKey: string,
      ) => {
        assert.equal(token, 'user-token');
        downloads.push({ messageId, imageKey });
        return {
          buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          contentType: 'image/png',
        };
      },
    },
  } as unknown as Lark;
  const images = {
    maxDownloadBytes: 1024 * 1024,
    fromBuffer: async (imageKey: string, buffer: Buffer, contentType: string) => ({
      imageKey,
      path: '/tmp/forwarded.png',
      mimeType: contentType,
      bytes: buffer.length,
      originalBytes: buffer.length,
      compressed: false,
    }),
  } as unknown as ImageFileStore;

  const file = await loadForwardedImage(
    { lark, images, logger: new Logger('error') },
    'user-token',
    child,
    'img_merged_copy',
  );
  assert.equal(file.imageKey, 'img_original');
  assert.deepEqual(downloads, [
    { messageId: 'om_original', imageKey: 'img_original' },
  ]);
});

test('/login sends a sidebar card and reports authorization success', async () => {
  const sent: OutboundMessage[] = [];
  let callbacks: Parameters<UserOAuthService['startAuthorization']>[1];
  let logoutOpenId: string | undefined;
  const oauth = {
    enabled: true,
    startAuthorization: async (
      openId: string,
      options?: Parameters<UserOAuthService['startAuthorization']>[1],
    ) => {
      assert.equal(openId, 'ou_user');
      callbacks = options;
      return {
        userCode: 'USER-1',
        verificationUri: 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow',
        verificationUriComplete:
          'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=flow&user_code=USER-1',
        appLink:
          'https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&url=https%3A%2F%2Faccounts.feishu.cn',
        expiresIn: 600,
      };
    },
    logout: async (openId: string) => {
      logoutOpenId = openId;
      return true;
    },
  } as unknown as UserOAuthService;

  const config = loadConfig({
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'secret',
    PI_MODEL: 'test-model',
    PI_BASE_URL: 'http://127.0.0.1:1/v1',
    PI_API_KEY: 'key',
  });
  const lark = {
    im: {
      sendToChat: async (chatId: string, message: OutboundMessage) => {
        sent.push(message);
        return { messageId: 'om_sent', chatId };
      },
      replyMessage: async (
        messageId: string,
        input: { message: OutboundMessage },
      ) => {
        sent.push(input.message);
        return { messageId: 'om_sent', chatId: 'oc_1' };
      },
    },
  } as unknown as Lark;
  const sessions = {
    resolveKey: () => 'oc_1',
    get: () => undefined,
  } as unknown as SessionManager;
  const deps: CommandDeps = {
    lark,
    config,
    sessions,
    logger: new Logger('error'),
    botName: 'test-bot',
    modelDisplay: 'test-model',
    oauth,
  };
  const message: LarkMessage = {
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'p2p',
    msgType: 'text',
    content: '{}',
    createTime: Date.now(),
    sender: { id: 'ou_user', idType: 'open_id', senderType: 'user' },
    mentions: [],
  };

  assert.equal(await handleCommand('/login', message, deps), true);
  assert.equal(sent[0]?.msgType, 'interactive');
  const card = sent[0]?.content as {
    elements: Array<{ tag: string; actions?: Array<{ url?: string }> }>;
  };
  const button = card.elements.find((element) => element.tag === 'action')?.actions?.[0];
  assert.match(button?.url ?? '', /^https:\/\/applink\.feishu\.cn\/client\/web_url\/open\?/);
  assert.match(button?.url ?? '', /mode=sidebar-semi/);

  await callbacks?.onSuccess?.({
    openId: 'ou_user',
    initiatorOpenId: 'ou_user',
    matched: true,
    name: '测试用户',
    persisted: true,
  });
  assert.equal(sent[1]?.msgType, 'text');
  assert.match(JSON.stringify(sent[1]?.content), /授权成功/);

  assert.equal(await handleCommand('/logout', message, deps), true);
  assert.equal(logoutOpenId, 'ou_user');
  assert.match(JSON.stringify(sent[2]?.content), /已删除你的飞书授权/);

  // 群里别人点了卡片完成授权：只说已保存到授权账号，不谎称发起人已能读图片。
  await callbacks?.onSuccess?.({
    openId: 'ou_other',
    initiatorOpenId: 'ou_user',
    matched: false,
    persisted: true,
  });
  assert.match(JSON.stringify(sent[3]?.content), /实际授权的账号/);
  assert.doesNotMatch(JSON.stringify(sent[3]?.content), /现在可以读取合并转发/);
});
