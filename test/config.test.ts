import assert from 'node:assert/strict';
import test from 'node:test';
import { applyResolvedModelContext, loadConfig } from '../src/config.js';

const base = {
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
};

test('loads defaults', () => {
  const config = loadConfig({ ...base });
  assert.equal(config.lark.port, 3227);
  assert.equal(config.lark.webhookPath, '/webhook');
  assert.equal(config.lark.groupMode, 'mention');
  assert.equal(config.lark.ackReaction, 'THINKING');
  assert.equal(config.lark.maxImageFiles, 8);
  assert.equal(config.lark.imageMaxDimension, 1600);
  assert.ok(config.lark.imageDir.endsWith('larkfaas-images'));
  assert.equal(config.lark.maxFiles, 8);
  assert.equal(config.lark.filePreviewChars, 100);
  assert.equal(config.lark.maxFileBytes, 30 * 1024 * 1024);
  assert.ok(config.lark.fileDir.endsWith('larkfaas-files'));
  assert.equal(config.model.preset, 'custom');
  assert.equal(config.model.api, 'openai-completions');
  assert.equal(config.lark.publicUrl, undefined);
  assert.deepEqual(config.oauth.webScopes, []);
  assert.equal(config.oauth.webSessionTtlMs, 7 * 24 * 60 * 60 * 1000);
});

test('web login config can be overridden', () => {
  const config = loadConfig({
    ...base,
    LARK_PUBLIC_URL: 'https://bot.example.com/',
    LARK_WEB_AUTH_SCOPES: 'contact:user.base:readonly, calendar:calendar',
    LARK_WEB_SESSION_TTL_MS: '3600000',
  });
  assert.equal(config.lark.publicUrl, 'https://bot.example.com');
  assert.deepEqual(config.oauth.webScopes, [
    'contact:user.base:readonly',
    'calendar:calendar',
  ]);
  assert.equal(config.oauth.webSessionTtlMs, 3_600_000);

  assert.throws(
    () => loadConfig({ ...base, LARK_PUBLIC_URL: 'https://bot.example.com/app' }),
    /LARK_PUBLIC_URL/,
  );
  assert.throws(
    () => loadConfig({ ...base, LARK_PUBLIC_URL: 'not a url' }),
    /LARK_PUBLIC_URL/,
  );
});

test('image materialization config can be overridden', () => {
  const config = loadConfig({
    ...base,
    LARK_IMAGE_DIR: '/var/tmp/lark-images',
    LARK_MAX_IMAGE_FILES: '3',
    LARK_IMAGE_MAX_DIMENSION: '800',
    LARK_IMAGE_QUALITY: '70',
    LARK_IMAGE_TARGET_BYTES: '262144',
    LARK_IMAGE_TTL_MS: '60000',
  });
  assert.equal(config.lark.imageDir, '/var/tmp/lark-images');
  assert.equal(config.lark.maxImageFiles, 3);
  assert.equal(config.lark.imageMaxDimension, 800);
  assert.equal(config.lark.imageJpegQuality, 70);
  assert.equal(config.lark.imageTargetBytes, 262_144);
  assert.equal(config.lark.imageTtlMs, 60_000);
});

test('file materialization config can be overridden', () => {
  const config = loadConfig({
    ...base,
    LARK_FILE_DIR: '/var/tmp/lark-files',
    LARK_MAX_FILES: '3',
    LARK_MAX_FILE_BYTES: '1048576',
    LARK_FILE_PREVIEW_CHARS: '200',
    LARK_FILE_TTL_MS: '60000',
  });
  assert.equal(config.lark.fileDir, '/var/tmp/lark-files');
  assert.equal(config.lark.maxFiles, 3);
  assert.equal(config.lark.maxFileBytes, 1_048_576);
  assert.equal(config.lark.filePreviewChars, 200);
  assert.equal(config.lark.fileTtlMs, 60_000);
});

test('outbound media config has safe defaults and can be overridden', () => {
  const defaults = loadConfig({ ...base });
  assert.equal(defaults.lark.sendImageMaxBytes, 10 * 1024 * 1024);
  assert.equal(defaults.lark.sendFileMaxBytes, 30 * 1024 * 1024);
  assert.equal(defaults.lark.mediaAllowPrivateUrls, false);
  assert.ok(defaults.lark.outboxDir.endsWith('larkfaas-outbox'));
  assert.ok(defaults.lark.mediaDirs.includes(defaults.lark.imageDir));
  assert.ok(defaults.lark.mediaDirs.includes(defaults.lark.fileDir));
  assert.ok(defaults.lark.mediaDirs.includes(defaults.lark.outboxDir));

  const config = loadConfig({
    ...base,
    LARK_OUTBOX_DIR: '/srv/outbox',
    LARK_MEDIA_DIRS: '/srv/a:/srv/b',
    LARK_SEND_IMAGE_MAX_BYTES: '8388608',
    LARK_SEND_FILE_MAX_BYTES: '20971520',
    LARK_MEDIA_URL_TIMEOUT_MS: '5000',
    LARK_MEDIA_ALLOW_PRIVATE_URLS: 'true',
  });
  assert.equal(config.lark.outboxDir, '/srv/outbox');
  assert.equal(config.lark.sendImageMaxBytes, 8 * 1024 * 1024);
  assert.equal(config.lark.sendFileMaxBytes, 20 * 1024 * 1024);
  assert.equal(config.lark.mediaUrlTimeoutMs, 5000);
  assert.equal(config.lark.mediaAllowPrivateUrls, true);
  assert.ok(config.lark.mediaDirs.includes('/srv/outbox'));
  assert.ok(config.lark.mediaDirs.includes('/srv/a'));
  assert.ok(config.lark.mediaDirs.includes('/srv/b'));
});

test('inbound message age limit defaults and can be overridden', () => {
  const defaults = loadConfig({ ...base });
  assert.equal(defaults.lark.inboundMaxAgeSec, 60);

  const config = loadConfig({ ...base, LARK_INBOUND_MAX_AGE_SEC: '0' });
  assert.equal(config.lark.inboundMaxAgeSec, 0);
});

test('reaction none disables it', () => {
  const config = loadConfig({ ...base, LARK_ACK_REACTION: 'none', LARK_DONE_REACTION: 'off' });
  assert.equal(config.lark.ackReaction, '');
  assert.equal(config.lark.doneReaction, '');
});

test('langfuse tracing defaults off and can be enabled with keys', () => {
  const defaults = loadConfig({ ...base });
  assert.equal(defaults.langfuse.enabled, false);
  assert.equal(defaults.langfuse.host, 'http://localhost:3000');
  assert.equal(defaults.langfuse.maxChars, 12_000);

  const enabled = loadConfig({
    ...base,
    LANGFUSE_PUBLIC_KEY: 'pk-lf-unit',
    LANGFUSE_SECRET_KEY: 'sk-lf-unit',
    LANGFUSE_HOST: 'http://127.0.0.1:3000/',
    LANGFUSE_ENVIRONMENT: 'test',
    LANGFUSE_MAX_CHARS: '5000',
  });
  assert.equal(enabled.langfuse.enabled, true);
  assert.equal(enabled.langfuse.publicKey, 'pk-lf-unit');
  assert.equal(enabled.langfuse.secretKey, 'sk-lf-unit');
  assert.equal(enabled.langfuse.host, 'http://127.0.0.1:3000');
  assert.equal(enabled.langfuse.environment, 'test');
  assert.equal(enabled.langfuse.maxChars, 5000);

  assert.throws(
    () =>
      loadConfig({
        ...base,
        LANGFUSE_PUBLIC_KEY: 'pk-lf-unit',
        LANGFUSE_ENABLED: 'true',
      }),
    /LANGFUSE_SECRET_KEY/,
  );
  assert.throws(
    () => loadConfig({ ...base, LANGFUSE_HOST: 'not a url' }),
    /LANGFUSE_HOST/,
  );
});

test('missing required env fails clearly', () => {
  assert.throws(() => loadConfig({ LARK_APP_ID: 'a' }), /LARK_APP_SECRET|PI_MODEL/);
});

test('invalid enum values fail', () => {
  assert.throws(() => loadConfig({ ...base, LARK_GROUP_MODE: 'whatever' }), /LARK_GROUP_MODE/);
  assert.throws(() => loadConfig({ ...base, PI_PROVIDER: 'unknown' }), /PI_PROVIDER/);
  assert.throws(() => loadConfig({ ...base, PI_API: 'unknown' }), /PI_API/);
});

test('local keyless custom provider is allowed', () => {
  const config = loadConfig({
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'secret',
    PI_MODEL: 'llama',
    PI_BASE_URL: 'http://127.0.0.1:11434/v1',
  });
  assert.equal(config.model.apiKey, undefined);
});

test('speech transcription is off without STT_API_KEY', () => {
  const config = loadConfig({ ...base });
  assert.equal(config.speech.enabled, false);
  assert.equal(config.speech.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(config.speech.model, 'qwen/qwen3-asr-0.6b');
  assert.equal(config.speech.maxBytes, 20 * 1024 * 1024);
  assert.equal(config.speech.timeoutMs, 60_000);
});

test('speech transcription enables with a key and accepts overrides', () => {
  const config = loadConfig({
    ...base,
    STT_API_KEY: 'stt-key',
    STT_BASE_URL: 'https://example.com/v1/',
    STT_MODEL: 'custom-asr',
    STT_LANGUAGE: 'zh',
    STT_MAX_BYTES: '1048576',
    STT_TIMEOUT_MS: '15000',
  });
  assert.equal(config.speech.enabled, true);
  assert.equal(config.speech.apiKey, 'stt-key');
  assert.equal(config.speech.baseUrl, 'https://example.com/v1');
  assert.equal(config.speech.model, 'custom-asr');
  assert.equal(config.speech.language, 'zh');
  assert.equal(config.speech.maxBytes, 1_048_576);
  assert.equal(config.speech.timeoutMs, 15_000);
});

test('STT_ENABLED can disable a configured key or require one', () => {
  const disabled = loadConfig({ ...base, STT_API_KEY: 'stt-key', STT_ENABLED: 'false' });
  assert.equal(disabled.speech.enabled, false);
  assert.throws(
    () => loadConfig({ ...base, STT_ENABLED: 'true' }),
    /STT_ENABLED=true 需要配置 STT_API_KEY/,
  );
  assert.throws(
    () => loadConfig({ ...base, STT_BASE_URL: 'not-a-url' }),
    /STT_BASE_URL/,
  );
});

test('resolved model context adjusts budgets, explicit values win', () => {
  const config = loadConfig({ ...base });
  applyResolvedModelContext(config, 32_000, { ...base });
  assert.equal(config.lark.maxContextChars, 25_600);
  assert.equal(config.lark.maxToolChars, 6_400);
  assert.equal(config.lark.historyMaxChars, 8_533);

  const explicit = loadConfig({ ...base, LARK_MAX_CONTEXT_CHARS: '50000' });
  applyResolvedModelContext(explicit, 32_000, { ...base, LARK_MAX_CONTEXT_CHARS: '50000' });
  assert.equal(explicit.lark.maxContextChars, 50_000);
});

test('startLarkBot resolves context budgets from the passed env, not process.env', { timeout: 30_000 }, async () => {
  const { startLarkBot } = await import('../src/app.js');
  const keys = ['LARK_MAX_CONTEXT_CHARS', 'LARK_MAX_TOOL_CHARS', 'LARK_HISTORY_MAX_CHARS'];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  let bot: Awaited<ReturnType<typeof startLarkBot>> | undefined;
  try {
    bot = await startLarkBot({
      env: {
        ...base,
        LOG_LEVEL: 'error',
        // 指向不可达的本地地址，让启动时的 bot 信息探测快速失败走降级路径。
        LARK_DOMAIN: 'http://127.0.0.1:1',
        LARK_MAX_CONTEXT_CHARS: '8000',
      },
      port: 0,
      host: '127.0.0.1',
    });
    // 调用点此前未把 env 传给 applyResolvedModelContext，会用 process.env
    // （已删空）判定未显式设置，把 8000 覆盖成按模型窗口算出的默认值。
    assert.equal(bot.config.lark.maxContextChars, 8000);
  } finally {
    await bot?.close();
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('LLM_PROFILE selects a named profile with api/baseUrl/model/reasoning/adapt', () => {
  const config = loadConfig({
    ...base,
    PI_MODEL: 'env-model',
    LLM_PROFILE: 'deepseek',
    LLM_PROFILES: JSON.stringify({
      deepseek: {
        api: 'openai-completions',
        baseUrl: 'https://gateway.example.com/v1',
        apiKey: 'profile-key',
        model: 'deepseek-chat',
        reasoning: true,
        toolChoice: 'none',
        adapt: 'deepseek',
      },
      gemini: {
        api: 'google-generative-ai',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-flash',
        reasoning: true,
      },
    }),
  });
  assert.equal(config.model.profile, 'deepseek');
  assert.equal(config.model.adapt, 'deepseek');
  assert.equal(config.model.modelId, 'deepseek-chat');
  assert.equal(config.model.baseUrl, 'https://gateway.example.com/v1');
  assert.equal(config.model.apiKey, 'profile-key');
  assert.equal(config.model.reasoning, true);
  assert.equal(config.model.toolChoice, 'none');
  assert.equal(config.model.compat?.thinkingFormat, 'deepseek');

  const gemini = loadConfig({
    ...base,
    LLM_PROFILE: 'gemini',
    LLM_PROFILES: JSON.stringify({
      gemini: {
        api: 'google-generative-ai',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'g-key',
        model: 'gemini-2.5-flash',
        reasoning: true,
      },
    }),
  });
  assert.equal(gemini.model.api, 'google-generative-ai');
  assert.equal(gemini.model.modelId, 'gemini-2.5-flash');

  assert.throws(
    () => loadConfig({ ...base, LLM_PROFILE: 'missing', LLM_PROFILES: '{"a":{"model":"x"}}' }),
    /LLM_PROFILES/,
  );
  assert.throws(
    () => loadConfig({ ...base, LLM_PROFILE: 'x' }),
    /LLM_PROFILES/,
  );
});

test('system prompt, webhook paths, agent retry and web/keepalive config parse', () => {
  const config = loadConfig({
    ...base,
    LARK_SYSTEM_PROMPT: 'CUSTOM PROMPT',
    LARK_SYSTEM_PROMPT_MODE: 'replace',
    LARK_WEBHOOK_PATHS: '/webhook, /feishu/events , /feishu/card',
    LARK_LLM_RETRY_MAX: '3',
    LARK_LLM_RETRY_DELAY_MS: '10',
    LARK_MAX_TURNS: '8',
    LARK_TOOL_EXECUTION: 'sequential',
    LARK_WEB_HOME: 'false',
    LARK_WEB_AUTH: 'false',
    LARK_PUBLIC_URL: 'https://bot.example.com',
    LARK_KEEPALIVE_INTERVAL_MS: '15000',
  });
  assert.equal(config.lark.systemPrompt, 'CUSTOM PROMPT');
  assert.equal(config.lark.systemPromptMode, 'replace');
  assert.deepEqual(config.lark.webhookPaths, ['/webhook', '/feishu/events', '/feishu/card']);
  assert.equal(config.lark.webhookPath, '/webhook');
  assert.equal(config.agent.retry.maxRetries, 3);
  assert.equal(config.agent.retry.delayMs, 10);
  assert.equal(config.agent.maxTurns, 8);
  assert.equal(config.agent.toolExecution, 'sequential');
  assert.equal(config.web.home, false);
  assert.equal(config.web.auth, false);
  assert.equal(config.keepalive.enabled, true);
  assert.equal(config.keepalive.intervalMs, 15_000);
  assert.equal(config.keepalive.url, 'https://bot.example.com/healthz');

  const disabled = loadConfig({ ...base, LARK_PUBLIC_URL: 'https://bot.example.com', LARK_KEEPALIVE: 'false' });
  assert.equal(disabled.keepalive.enabled, false);
  const defaultNoPublicUrl = loadConfig({ ...base });
  assert.equal(defaultNoPublicUrl.keepalive.enabled, false);

  assert.throws(
    () => loadConfig({ ...base, LARK_SYSTEM_PROMPT_MODE: 'weird' }),
    /LARK_SYSTEM_PROMPT_MODE/,
  );
});
