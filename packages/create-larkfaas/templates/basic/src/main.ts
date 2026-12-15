import { runLarkBot } from 'larkfaas';
import { SYSTEM_PROMPT } from './prompt.js';

/**
 * 最小入口：机器人 + 内置登录首页（GET /）。
 *
 * 加自定义工具：传入 extraTools: [你的 AgentTool]；
 * 或按会话创建工具：传入 sessionTools: ({ getMessages }) => [...];
 * 具体可参考 larkfaas 的 README 与 examples。
 */
runLarkBot({
  appName: '{{appName}}',
  systemPromptExtra: SYSTEM_PROMPT,
});
