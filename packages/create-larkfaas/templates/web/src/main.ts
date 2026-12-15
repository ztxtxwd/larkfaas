import { runLarkBot } from 'larkfaas';
import { SYSTEM_PROMPT } from './prompt.js';
import { configureWeb } from './web.js';

/**
 * 网页应用模板：在机器人之外，通过 configureWeb 注册自己的页面和 API。
 * 打开 /app 可以看到登录用户；/api/hello 是需要登录的示例接口。
 */
runLarkBot({
  appName: '{{appName}}',
  systemPromptExtra: SYSTEM_PROMPT,
  configureWeb,
});
