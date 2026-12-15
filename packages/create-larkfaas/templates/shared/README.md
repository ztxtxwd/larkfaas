# {{name}}

基于 [larkfaas](https://www.npmjs.com/package/larkfaas) 的飞书机器人 + 飞书网页应用工程。

## 快速开始

```bash
npm install
cp .env.example .env
# 填写 .env 里的 LARK_APP_ID / LARK_APP_SECRET 和 PI_* 模型配置
npm run dev
```

- 浏览器打开 `http://127.0.0.1:3227/` 查看网页应用首页；
- 飞书事件订阅地址填 `https://<域名>/webhook`；
- 需要本地接收飞书事件时，用 ngrok / cloudflared / frp 暴露 `3227` 端口。

```bash
npm run typecheck   # TypeScript 检查
npm run build       # 打成 dist/server.cjs（部署产物）
npm start           # 运行 dist/server.cjs
```

## 目录

```text
src/
  main.ts     # 入口：runLarkBot({...})
  prompt.ts   # 机器人角色设定
  web.ts      # （web 模板）自定义页面和 API 示例
.env.example  # 环境变量模板
build.sh      # 构建脚本
run.sh        # 启动脚本
.faas/config  # 函数配置模板
```

## 扩展

- 改角色设定：编辑 `src/prompt.ts`；
- 加自定义工具：在 `runLarkBot` 里传 `extraTools` / `sessionTools`，类型从 `larkfaas` 导入；
- 加网页页面 / API：使用 `configureWeb`（`web` 模板的 `src/web.ts` 是示例），通过 `readSession(c)` 读取登录用户；
- 更多配置项和飞书权限说明见 larkfaas 包内 `.env.example` 与 README。

## 飞书后台配置

1. 开启「机器人」能力，事件订阅选择「将事件发送至开发者服务器」，地址填 `https://<域名>/webhook`；
2. 如需网页应用，开启「网页应用」能力，主页地址填 `https://<域名>/`；
3. 「安全设置 → 重定向 URL」加入：
   - `https://<域名>/`
   - `https://<域名>/auth/feishu/callback`
4. 创建并发布应用版本。

## 部署

1. 执行 `npm run build`（或 `build.sh`）生成 `dist/server.cjs`；
2. 配置 `.env.example` 中的必填项，网页登录还需设置 `LARK_PUBLIC_URL=https://<域名>`；
3. 执行 `run.sh`（或 `node dist/server.cjs`）启动服务；
4. 健康检查：`GET https://<域名>/healthz`。

> 生产实例数保持为 1：机器人会话和网页登录会话都保存在进程内存中。
