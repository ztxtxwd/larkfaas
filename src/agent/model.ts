import {
  createModels,
  createProvider,
  type Api,
  type Model,
  type Models,
  type Provider,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import type { ModelConfig } from '../config.js';
import { Logger } from '../utils/log.js';

export interface ResolvedModel {
  models: Models;
  model: Model<Api>;
  providerId: string;
  display: string;
}

/** 直接注入已构造好的模型/模型集合（跳过 env 模型配置）。 */
export interface InjectedModel {
  models: Models;
  model: Model<Api>;
  providerId?: string;
  display?: string;
}

/**
 * 模型层：
 * - 默认用 custom：任意 OpenAI / Anthropic 兼容网关，配置最少；
 * - 也支持 pi-ai 内置 provider 目录（openai / anthropic / deepseek / openrouter），
 *   这样能拿到准确的 contextWindow / 价格 / 能力元数据。
 *
 * 单实例部署，配置在进程启动时解析一次即可。
 */
export function createAgentModel(config: ModelConfig, logger: Logger): ResolvedModel {
  const models = createModels({
    identity: { userAgent: { custom: 'larkfaas/0.1' }, attribution: null },
  });

  if (config.preset === 'custom') {
    const provider = createProvider({
      id: 'custom',
      name: 'Custom OpenAI/Anthropic compatible',
      baseUrl: config.baseUrl,
      auth: {
        apiKey: {
          name: 'PI_API_KEY',
          resolve: async () =>
            config.apiKey
              ? { auth: { apiKey: config.apiKey }, source: 'PI_API_KEY' }
              : { auth: {}, source: 'keyless' },
        },
      },
      models: [buildCustomModel(config)],
      api:
        config.api === 'anthropic-messages'
          ? anthropicMessagesApi()
          : config.api === 'google-generative-ai'
            ? googleGenerativeAIApi()
            : openAICompletionsApi(),
    });
    models.setProvider(provider);
    const model = models.getModel('custom', config.modelId);
    if (!model) throw new Error(`注册自定义模型失败: ${config.modelId}`);
    logger.info('model ready', {
      provider: 'custom',
      api: config.api,
      model: config.modelId,
      baseUrl: config.baseUrl,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      input: config.input,
      reasoning: config.reasoning,
    });
    return { models, model, providerId: 'custom', display: `custom/${config.modelId}` };
  }

  const provider = createPresetProvider(config);
  models.setProvider(provider.provider);
  const baseModel = models.getModel(provider.id, config.modelId);
  if (!baseModel) {
    const available = models
      .getModels(provider.id)
      .slice(0, 30)
      .map((m) => m.id)
      .join(', ');
    throw new Error(
      `内置 provider ${provider.id} 里没有模型 ${config.modelId}。` +
        `可用模型（前 30 个）: ${available || '(空)'}。` +
        '如果是网关自定义模型名，请改用 PI_PROVIDER=custom。',
    );
  }

  // 内置目录的元数据（contextWindow / maxTokens / 视觉能力等）通常更准确；
  // 只有用户显式设置 PI_* 时才覆盖。
  const model: Model<Api> = {
    ...baseModel,
    ...(config.explicit.baseUrl && config.baseUrl !== baseModel.baseUrl
      ? { baseUrl: config.baseUrl }
      : {}),
    ...(config.explicit.contextWindow !== undefined
      ? { contextWindow: config.explicit.contextWindow }
      : {}),
    ...(config.explicit.maxTokens !== undefined ? { maxTokens: config.explicit.maxTokens } : {}),
    ...(config.explicit.input !== undefined ? { input: config.explicit.input } : {}),
    ...(config.explicit.reasoning !== undefined ? { reasoning: config.explicit.reasoning } : {}),
    ...(config.compat ? { compat: config.compat as never } : {}),
  };
  logger.info('model ready', {
    provider: provider.id,
    api: model.api,
    model: model.id,
    baseUrl: model.baseUrl,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: model.input,
    reasoning: model.reasoning,
  });
  return {
    models,
    model,
    providerId: provider.id,
    display: `${provider.id}/${config.modelId}`,
  };
}

function buildCustomModel(config: ModelConfig): Model<Api> {
  const base = {
    id: config.modelId,
    name: config.modelId,
    provider: 'custom',
    baseUrl: config.baseUrl,
    reasoning: config.reasoning,
    input: config.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
  };
  if (config.api === 'anthropic-messages' || config.api === 'google-generative-ai') {
    return {
      ...base,
      api: config.api,
      ...(config.compat ? { compat: config.compat as never } : {}),
    };
  }
  return {
    ...base,
    api: 'openai-completions',
    compat: {
      // 大多数兼容网关不认 strict 工具 schema / developer role；
      // 需要时用 PI_COMPAT_JSON 覆盖。
      supportsStrictMode: false,
      supportsDeveloperRole: false,
      ...config.compat,
    } as never,
  };
}

function createPresetProvider(config: ModelConfig): {
  id: string;
  provider: Provider<Api>;
} {
  switch (config.preset) {
    case 'openai': {
      const provider = openaiProvider();
      return { id: 'openai', provider: withApiKeyOverride(provider, config.apiKey) as Provider<Api> };
    }
    case 'anthropic': {
      const provider = anthropicProvider();
      return {
        id: 'anthropic',
        provider: withApiKeyOverride(provider, config.apiKey) as Provider<Api>,
      };
    }
    case 'deepseek': {
      const provider = deepseekProvider();
      return {
        id: 'deepseek',
        provider: withApiKeyOverride(provider, config.apiKey) as Provider<Api>,
      };
    }
    case 'openrouter': {
      const provider = openrouterProvider();
      return {
        id: 'openrouter',
        provider: withApiKeyOverride(provider, config.apiKey) as Provider<Api>,
      };
    }
    case 'google': {
      const provider = googleProvider();
      return {
        id: 'google',
        provider: withApiKeyOverride(provider, config.apiKey) as Provider<Api>,
      };
    }
    default:
      throw new Error(`未知 provider preset: ${config.preset}`);
  }
}

/** PI_API_KEY 显式给出时覆盖内置 provider 的环境变量解析。 */
function withApiKeyOverride<T extends { auth: unknown }>(provider: T, apiKey?: string): T {
  if (!apiKey) return provider;
  return {
    ...provider,
    auth: {
      apiKey: {
        name: 'PI_API_KEY',
        resolve: async () => ({ auth: { apiKey }, source: 'PI_API_KEY' }),
      },
    },
  };
}
