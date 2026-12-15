# 示例

这里的两个目录都是**独立的 npm 工程**：各自有 `package.json`、`tsconfig.json`、`build.sh`、`run.sh`、`.faas/config`，通过 `"larkfaas": "file:../.."` 依赖根仓库的 `larkfaas` 包。它们不再引用 `src/` 源码，并已加入根目录 `.gitignore`，作为本地参考工程保留。

| 工程 | 说明 | 本地演示 |
| --- | --- | --- |
| [chatbot](chatbot/README.md) | 对话机器人：理解各种飞书消息类型 | `cd chatbot && npm install && npm run demo` |
| [imagebot](imagebot/README.md) | 生图/提示词编译器：配方检索、提示词编译、生图/改图、本地图片处理、ECharts→PNG/SVG | `cd imagebot && npm install && npm run demo` |

每个工程常用命令：

```bash
cd examples/chatbot     # 或 examples/imagebot
npm install
npm run dev             # 本地热重载
npm run build           # 打成 dist/server.cjs
npm run start           # 运行构建产物
npm run typecheck
```

`imagebot` 还带有自己的单元测试（`npm test`）；`chatbot` 有离线演示（`npm run demo` / `npm run demo:real`）。

新建自己的独立工程推荐使用脚手架：

```bash
npm create larkfaas@latest my-bot -- --larkfaas file:/path/to/larkfaas
```
