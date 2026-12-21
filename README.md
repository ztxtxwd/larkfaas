<img src="assets/icon.svg" width="64" height="64" alt="">

# larkfaas

飞书机器人与飞书网页应用框架（npm 包 `larkfaas` + 脚手架 `create-larkfaas`）：**Node 24 / CJS + [`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core) + Hono**。

同一个常驻进程、同一个飞书应用、同一个域名，同时提供两种接入方式：

- **飞书机器人**：HTTP webhook 接收事件，按 chat/thread 维护 Agent 会话，通过完整的飞书 IM API 收发文本、富文本、卡片、图片、文件等消息；
- **飞书网页应用**：Hono 提供页面和 Web API，`/` 是登录首页——飞书客户端内自动走 JSAPI 免登，浏览器走 OAuth 授权码登录，登录态保存在 HttpOnly 会话 Cookie 中，可直接在模板上扩展自己的页面和接口。

它不是“把消息转发给模型”的 demo，而是一套可以直接改造成业务机器人和业务网页应用的底座：

- HTTP 路由由 **Hono** 接管：`/webhook` 是飞书事件回调，`/`、`/auth/feishu/*`、`/api/auth/*` 是网页应用的登录首页与用户接口；
- webhook 验签、解密、3 秒内 ACK、事件幂等；过期的重试/积压消息按创建时间直接丢弃；
- 按 chat/thread 维护 agent 会话，支持 **steer（执行中插话）**、中止、排队消息自动续跑；
- 完整的飞书 IM API 抽象，agent 工具和硬编码逻辑共用同一套能力；
- 出站支持文本、富文本、卡片、图片、文件、视频、语音、表情包；本地路径 / URL / 飞书 key 都能作为来源，自动上传并校验格式；
- 合并转发里来自其他会话的图片：`/login` 用户 OAuth（飞书侧边栏授权）+ 用户身份回来源群取原图，token 存 larkflare 数据库；
- 收到的语音消息可配置自动转写（OpenRouter `qwen3-asr`），先转成文本再交给模型；
- 消息里的普通链接和飞书云文档（新版/旧版文档、电子表格、多维表格、知识库、云盘文件夹）会自动预读标题和摘要；网页和文档正文保留 Markdown 标题、列表、代码块、表格、图片，完整内容由 `lark_read_url` 按需读取；
- 收到消息立即加 `THINKING`（思考中）表情，agent 结束后移除；失败/停止时再加对应状态表情，成功时不再自动加完成表情（由模型按需判断）；
- 以尽量经济的 token 方式把飞书消息交给模型：紧凑文本、卡片摘要、按需看历史/图片/文件、上下文裁剪。

> 目标运行环境是常驻 Node 24 进程：部署平台执行 `build.sh` 构建，执行 `run.sh` 启动一个监听 `0.0.0.0:3227` 的常驻进程。这个进程同时承载机器人 webhook 和网页应用的 HTTP 服务；因为生产实例数固定为 1，机器人会话与网页登录会话都直接放内存，没有分布式协调。

---

## 目录

- [作为包使用](#作为包使用)
- [快速开始](#快速开始)
- [示例](#示例)
- [架构](#架构)
- [飞书 API 抽象](#飞书-api-抽象)
- [Agent 工具](#agent-工具)
- [会话、steering 与命令](#会话steering-与命令)
- [上下文与 token 经济](#上下文与-token-经济)
- [Langfuse 追踪](#langfuse-追踪)
- [消息类型支持](#消息类型支持)
- [飞书网页应用](#飞书网页应用)
- [配置](#配置)
- [部署](#部署)
- [测试](#测试)
- [发布](#发布)
- [已知限制](#已知限制)
- [安全注意事项](#安全注意事项)
- [故障排查](#故障排查)

---

## 作为包使用

`larkfaas` 既可以安装为依赖库，也可以直接用 `create-larkfaas` 脚手架创建工程。

### 用脚手架创建工程（推荐）

```bash
npm create larkfaas@latest my-bot
cd my-bot
npm install
cp .env.example .env   # 填 LARK_APP_ID / LARK_APP_SECRET / PI_*
npm run dev
```

- 默认 `basic` 模板：机器人 + 内置登录首页，`src/main.ts` 调用 `runLarkBot({ appName, systemPromptExtra })`；
- `web` 模板：额外生成 `src/web.ts`，演示用 `configureWeb` 注册自定义页面和 API：

```bash
npm create larkfaas@latest my-web -- --template web
```

生成的工程依赖 `larkfaas`，自带 `dev` / `build` / `start` / `typecheck` 脚本、`.env.example`，以及 `build.sh`、`run.sh`、`.faas/config`。本地开发 `larkfaas` 时可以用 `--larkfaas file:/path/to/larkfaas` 指定依赖来源。

脚手架源码和模板在 [`packages/create-larkfaas`](packages/create-larkfaas/README.md)，也支持 `npx create-larkfaas my-bot`。

### 安装到已有工程

```bash
npm install larkfaas
```

`src/main.ts`：

```ts
import { runLarkBot } from 'larkfaas';

runLarkBot({
  appName: 'my-bot',
  systemPromptExtra: '你是……',
  // extraTools: [/* 自定义 AgentTool */],
  // sessionTools: ({ getMessages }) => [/* 按会话创建工具 */],
  // configureWeb: (app, { readSession }) => {
  //   app.get('/api/hello', (c) => c.json({ ok: true }));
  // },
});
```

构建并运行部署产物：

```bash
npx larkfaas build          # 默认 src/main.ts -> dist/server.cjs
node dist/server.cjs
```

`larkfaas build` 支持 `--entry`、`--outfile`、`--minify`、`--no-sourcemap`，也兼容 `BUILD_ENTRY` / `BUILD_OUTFILE` / `SOURCE_MAP` / `MINIFY` 环境变量。

包入口导出 `runLarkBot` / `startLarkBot`、`loadConfig`、`Lark` / `LarkMessages` / `buildMediaMessage`、`parseMessageContent`、`LinkService`、`FeishuWebAuth`、`Logger`、图片/文件存储，以及 `ConfigureWeb`、`AgentTool` 等类型；类型声明随包发布。

仓库结构：

```text
src/                        larkfaas 包源码（对外导出 lib）
packages/create-larkfaas/   脚手架 CLI 与 basic / web 模板
examples/chatbot/           独立示例工程（对话机器人，已加入 .gitignore）
examples/imagebot/          独立示例工程（生图/提示词编译器，已加入 .gitignore）
test/                       包与脚手架测试
scripts/build-package.mjs   构建 dist/index.js、dist/cli.js 和 .d.ts
scripts/build.mjs           把仓库入口打成可部署的 CJS 单文件
```

---

## 快速开始

### 1. 创建飞书应用

1. 在[飞书开放平台](https://open.feishu.cn/app)创建**企业自建应用**。
2. 开启「机器人」能力。
3. 如果还要使用网页应用模板：在「添加应用能力」里开启「网页应用」，配置桌面端主页地址和重定向 URL（见 [飞书网页应用](#飞书网页应用)）。网页应用默认复用这个机器人应用，不需要另建应用。
4. 在「权限管理」里至少开通：

```json
{
  "scopes": {
    "tenant": [
      "im:message:send_as_bot",
      "im:message:readonly",
      "im:message.p2p_msg:readonly",
      "im:message.group_at_msg:readonly",
      "im:message.reactions:read",
      "im:message.reactions:write_only",
      "im:resource",
      "im:chat:readonly",
      "contact:user.base:readonly"
    ],
    "user": []
  }
}
```

按需补充（例如要读取消息里的链接/飞书云文档时，追加下表中的云文档权限）：

| 权限 | 什么时候需要 |
| --- | --- |
| `im:message.group_msg`（敏感） | `LARK_GROUP_MODE=all`，或需要读取群里非 @ 机器人的历史消息 |
| `im:message:update` | `LARK_STREAMING=true`（流式预览要编辑已发送消息） |
| `cardkit:card:write` / `cardkit:card:read` | 后续要接卡片模板 / 动态卡片时 |
| `docx:document:readonly` | 读取消息里的新版飞书文档 |
| `docs:document.content:read` | 读取旧版飞书文档 |
| `sheets:spreadsheet:readonly` | 读取飞书电子表格 |
| `bitable:app:readonly` | 读取飞书多维表格 |
| `drive:drive:readonly` | 列出云盘文件夹和文件清单 |
| `drive:drive.metadata:readonly` | 读取文档标题等元数据 |
| `wiki:node:read` | 解析知识库（wiki）链接 |

> 权限名称以开发者后台「权限管理」搜索结果为准；`im:message.group_msg` 属于敏感权限，需要按租户流程申请。
>
> 飞书云文档除了应用权限，还受文档自身的分享设置限制。机器人读取失败时，请在文档的「分享」里把机器人应用添加为协作者，或开放组织内可读。

5. 发布应用并让目标用户/群可用。

### 2. 配置事件订阅

在「事件与回调 → 事件配置」：

- 订阅方式：**将事件发送至开发者服务器**（本模板是 HTTP webhook，不使用长连接）。
- 请求地址：`https://<你的域名>/webhook`。
- 订阅事件：`im.message.receive_v1`（必须）；`im.message.recalled_v1` 可选（当前只记日志）。
- 建议配置 **Encrypt Key**。配置后本服务会：
  - 校验 `X-Lark-Signature = sha256(timestamp + nonce + encrypt_key + raw_body)`；
  - 用 `AES-256-CBC`（key = sha256(encrypt_key)，iv = 密文前 16 字节）解密事件。
- 也可以只配置 Verification Token（安全级别较低，仅适合内网调试）。
- 保存后飞书会发 `url_verification` challenge，服务会原样返回 `challenge`。

### 3. 本地运行

脚手架生成的工程（或本仓库）都使用：

```bash
npm install
cp .env.example .env
# 填 LARK_APP_ID / LARK_APP_SECRET / PI_* 等
npm run dev
```

`npm run dev` 用 Node 的 `--watch` + `--import tsx` 直接跑 TypeScript；改代码自动重启，并在 `.env` 存在时自动加载。启动后浏览器打开 `http://127.0.0.1:3227/` 即可看到网页应用首页（浏览器里走「使用飞书登录」；在飞书客户端内打开同一地址会自动免登）。`examples/chatbot`、`examples/imagebot` 是各自独立的工程，需要先进入对应目录再运行 `npm run dev`。

本地调试 webhook 需要一个公网 URL（ngrok、cloudflared、frp 等），把飞书事件地址指到 `https://<tunnel>/webhook`。也可以直接用 `curl` 发一个明文 challenge：

```bash
curl -X POST http://127.0.0.1:3227/webhook \
  -H 'content-type: application/json' \
  -d '{"type":"url_verification","challenge":"abc","token":"你的 Verification Token"}'
```

### 4. 构建 CJS 单文件

脚手架生成的工程：

```bash
npm run build        # larkfaas build -> dist/server.cjs
npm start            # node dist/server.cjs
NODE_ENV=production node dist/server.cjs
```

仓库内构建默认入口（示例工程在各自目录里执行 `npm run build`）：

```bash
npm run build:app      # src/main.ts -> dist/server.cjs
```

`@earendil-works/pi-*` 是 ESM-only，因此构建时用 esbuild 把整个依赖树（含 `larkfaas` 包内联的 WASM）打成 **CJS 单文件**。模板已在 Node 24 上跑通完整链路。

> 仓库源码以 ESM 方式开发（`package.json` 的 `"type": "module"`，方便 `tsx` 直接跑 TypeScript），但部署产物是 `dist/server.cjs`，由 Node 按 CJS 加载。
>
> 图片编解码用的 WASM（mozjpeg 解码、squoosh_png 编解码）在构建时由 esbuild 的 binary loader 内联进单文件，运行期仍然不依赖 `node_modules`。

### 5. 部署

见 [部署](#部署)。

---

## 示例

`examples/chatbot` 和 `examples/imagebot` 是两个**独立的工程**：各自有 `package.json`、`tsconfig.json`、`build.sh`、`run.sh`、`.faas/config`，通过 `file:../..` 依赖本仓库的 `larkfaas` 包，不再引用 `src/` 源码。两个目录已加入根目录 `.gitignore`，作为本地参考工程保留，不随 `larkfaas` 包发布。

第一个工程 [`examples/chatbot`](examples/chatbot/README.md) 是纯对话机器人，只提供角色设定和入口，能理解文本、富文本、图片、文件、语音、视频、表情、卡片、合并转发、位置、名片等消息：

```bash
cd examples/chatbot
npm install
npm run demo       # 离线演示：mock 飞书 + mock 模型，17 种消息类型
npm run demo:real  # mock 飞书 + 本机真实模型，跑同样的 17 种消息
npm run dev        # 用真实飞书/模型本地开发
npm run build      # larkfaas build -> dist/server.cjs
```

第二个工程 [`examples/imagebot`](examples/imagebot/README.md) 是生图/提示词编译器机器人，把 `img-mcp-server` 的生图/改图工具以纯 Node 实现移植进工程，并带有本地裁剪/缩放/转码/压缩、ECharts→PNG/SVG 工具：

```bash
cd examples/imagebot
npm install
npm run demo       # 离线演示：mock 飞书 + mock 生图 API + mock 模型
npm run test       # 工程自己的单元测试
npm run dev        # 用真实飞书/模型/生图网关本地开发
npm run build      # 打成单文件 dist/server.cjs
```

| 工程 | 说明 | 本地演示 |
| --- | --- | --- |
| [`examples/chatbot`](examples/chatbot/README.md) | 对话机器人：用模型对话，并理解各种飞书消息类型 | `npm run demo` |
| [`examples/imagebot`](examples/imagebot/README.md) | 生图/提示词编译器：13 维 brief、提示词编译、生图/改图、本地图片处理、ECharts→PNG/SVG | `npm run demo` |

新增自己的机器人 / 网页应用时，推荐用脚手架生成独立工程，并依赖本地 `larkfaas`：

```bash
npm create larkfaas@latest my-bot -- --larkfaas file:/path/to/larkfaas
```

---

## 架构

```text
飞书事件订阅 (POST /webhook)       飞书网页应用 (/、/auth/feishu/*、/api/auth/*)
        │                                      │
        └──────────────────┬───────────────────┘
                           ▼
┌─────────────────────────────────────────────────┐
│ src/http/server.ts (Hono)                       │
│ webhook：读 raw body / 验签 / 解密 / token 校验  │
│   challenge 直返 / event_id + message_id 去重    │
│   先 200 ACK，再 setImmediate                    │
│ 网页：首页 / OAuth 回调 / JSAPI 免登 / 会话 API  │
└──────────────┬──────────────────────────────────┘
               │ webhook 事件
               ▼
┌──────────────────────────────┐
│ src/bot/handler.ts           │
│ 忽略自己/其他机器人           │
│ 群聊 addressed 策略           │
│ /stop /new /status /help     │
│ 合并转发、语音转写、图片/文件 │
│ 链接/云文档预读               │
└──────────────┬───────────────┘
               │  InboundTurn
               ▼
┌──────────────────────────────┐
│ src/agent/manager.ts         │
│ chat_id / thread_id → session│
│ thread 别名、TTL、容量        │
└──────────────┬───────────────┘
               │
               ▼
┌──────────────────────────────┐
│ src/agent/session.ts         │
│ 一个会话一个 pi Agent         │
│ 空闲 prompt / 运行中 steer    │
│ 队列消费、表情状态、usage      │
└───────┬──────────────┬───────┘
        │              │
        ▼              ▼
┌──────────────┐  ┌──────────────────────────┐
│ pi-agent-core│  │ src/agent/tools.ts       │
│ LLM + tools  │  │ 发送/表情/历史/读取工具   │
└──────────────┘  └────────────┬─────────────┘
                               │
                ┌──────────────┴──────────────┐
                ▼                             ▼
   ┌──────────────────────────┐  ┌──────────────────────────┐
   │ src/lark/*               │  │ src/links/*              │
   │ 统一飞书 API 抽象         │  │ 网页抓取 + 云文档读取     │
   └──────────────────────────┘  └──────────────────────────┘
```

关键设计：

- **Hono 路由**：HTTP 路由由 Hono 5（`hono@5`）接管，Node 层只负责监听和关闭。同一个 Hono 应用同时提供机器人 webhook 和网页应用页面/API；webhook 仍把原始 body 交给验签/解密逻辑。
- **机器人 + 网页应用同进程**：机器人 webhook 与 `/`、`/auth/feishu/*`、`/api/auth/*` 共享端口、域名和飞书应用配置；网页登录会话和机器人会话一样存放在进程内存中，因此同样要求单实例部署。
- **先 ACK 再处理**：飞书要求 3 秒内响应，超时会重试。HTTP 层验签去重后立即返回 `{"code":0}`，后续下载图片、查历史、调模型都在常驻进程里异步完成。
- **过期的补推直接丢弃**：飞书的重试间隔是 15s / 5min / 1h / 6h，进程重启后内存去重记录也会丢失。handler 会用消息的 `create_time` 判断年龄，超过 `LARK_INBOUND_MAX_AGE_SEC`（默认 60 秒）的入站消息不处理、不下载、不加表情——用户发消息时默认机器人当时就能看到，几分钟后才回复反而更奇怪。
- **会话隔离**：普通消息按 `chat_id` 建会话；话题消息按 `thread_id` 建会话。机器人在主群聊里以话题形式回复时，会把新 `thread_id` 映射回原会话，用户继续在话题里追问不会丢上下文。
- **steering**：同一会话正在跑时，新消息不会另起一个 agent，而是 `agent.steer()` 注入当前 run；run 收尾时如果发现还有排队 steer，会自动 `continue()` 消费掉。
- **硬编码与 agent 共用 API**：`/stop`、`/new` 等命令直接调 `lark.im.*`，agent 工具也调同一套方法，不存在两套发送逻辑。
- **追踪是旁路**：`src/agent/session.ts` 在每轮 agent 处理、每次模型调用、每次工具执行上挂 Langfuse 埋点；未配置 key 或上报失败时完全不影响回复（见 [Langfuse 追踪](#langfuse-追踪)）。

---

## 飞书 API 抽象

入口在 [`src/lark/index.ts`](src/lark/index.ts)：

```ts
import { Lark, LarkMessages, atAll, atUser } from './lark/index.js';

const lark = new Lark({
  appId: process.env.LARK_APP_ID!,
  appSecret: process.env.LARK_APP_SECRET!,
  logger,
});
```

### 表情回复

```ts
// 加表情；返回 reaction_id
const reactionId = await lark.im.addReaction(messageId, 'OnIt');

// 精确移除某条表情回复
await lark.im.removeReaction(messageId, reactionId);

// 移除机器人自己在某条消息上的所有同类型表情（内部先 list 再 delete）
const removed = await lark.im.removeReactionByEmoji(messageId, 'OnIt');

// 列出表情回复
const reactions = await lark.im.listReactions(messageId, { emojiType: 'DONE' });
```

> `emoji_type` 大小写敏感，官方枚举如 `THUMBSUP`、`DONE`、`OnIt` 不能写成 `ONIT`。

### 发送消息

```ts
// 发到指定 chat
await lark.im.sendToChat(chatId, LarkMessages.text('hello'));

// 发到指定 thread；没有 receive_id_type=thread_id，内部会取话题最新一条消息再 reply_in_thread
await lark.im.sendToThread(threadId, LarkMessages.text('hello thread'));

// 以「回复」形式发送；replyInThread=true 会进话题
await lark.im.reply(messageId, LarkMessages.text('收到'), { replyInThread: true });

// @ 用户 / @所有人：正文里写 @名字，用 mentions 提供 open_id
await lark.im.sendToChat(chatId, LarkMessages.text('请 @张三 看下', {
  mentions: [{ name: '张三', openId: 'ou_xxx' }],
}));
await lark.im.sendToChat(chatId, LarkMessages.post({
  paragraphs: '@张三 请查收',
  mentions: [{ name: '张三', openId: 'ou_xxx' }],
}));
await lark.im.sendToChat(chatId, LarkMessages.markdown('@所有人 请注意', {
  mentions: [{ all: true }],
}));

// 也可以直接拼飞书原生语法
await lark.im.sendToChat(chatId, LarkMessages.text(`请 ${atUser('ou_xxx', '张三')} 看下`));
await lark.im.sendToChat(chatId, LarkMessages.text(`请 ${atAll()} 注意`));

// 原生 sendMessage：完全控制 receive_id / receive_id_type
await lark.im.sendMessage({
  receiveId: chatId,
  receiveIdType: 'chat_id',
  message: LarkMessages.text('hi'),
});
```

`mentions` 会按消息类型生成对应的飞书语法：

| 消息类型 | 生成结果 |
| --- | --- |
| `text` | `<at user_id="ou_xxx">张三</at>`，@所有人用 `user_id="all"` |
| `post` | `{"tag":"at","user_id":"ou_xxx","user_name":"张三"}` 节点 |
| `markdown` 卡片 | `<at id=ou_xxx></at>`，@所有人用 `<at id=all></at>` |

正文里没有出现的 `@名字` 不会被凭空追加；`lark_send_message` 工具会报错提示模型补上位置。`markdown` 里已有的 `<at user_id="...">名字</at>` 也会自动转换成卡片语法。

### 多种消息类型

```ts
await lark.im.sendToChat(chatId, LarkMessages.text('纯文本'));
await lark.im.sendToChat(chatId, LarkMessages.post({ title: '标题', paragraphs: '第一段\n\n第二段' }));
await lark.im.sendToChat(chatId, LarkMessages.markdown('## 标题\n\n**Markdown** 会渲染成卡片'));
await lark.im.sendToChat(chatId, LarkMessages.card({ schema: '2.0', /* ... */ }));
await lark.im.sendToChat(chatId, LarkMessages.image(imageKey));
await lark.im.sendToChat(chatId, LarkMessages.file(fileKey));
await lark.im.sendToChat(chatId, LarkMessages.audio(audioFileKey));
await lark.im.sendToChat(chatId, LarkMessages.media(videoFileKey, { imageKey }));
await lark.im.sendToChat(chatId, LarkMessages.sticker(stickerFileKey));
await lark.im.sendToChat(chatId, LarkMessages.shareChat(otherChatId));
await lark.im.sendToChat(chatId, LarkMessages.shareUser(openId));
```

上传与下载：

```ts
const imageKey = await lark.im.uploadImage(buffer, 'image/png');
const fileKey = await lark.im.uploadFile(buffer, 'report.pdf');        // 自动推断 file_type
const resource = await lark.im.downloadResource(messageId, fileKey, 'file');
// resource: { buffer, contentType, fileName? }
```

### 从本地文件 / URL 发送媒体

`buildMediaMessage` 负责「读取 → 校验 → 上传 → 构造消息」，来源可以是本地路径、`http(s)` URL、`data:` URL 或已有的飞书 key：

```ts
import { buildMediaMessage, mediaOptionsFromConfig } from './lark/index.js';

const options = mediaOptionsFromConfig(config.lark);

// 图片；text + image 可合成带图片的富文本
await lark.im.sendToChat(chatId, await buildMediaMessage(
  lark.im, 'image', { source: '/tmp/larkfaas-outbox/chart.png' }, options,
));

// 文件
await lark.im.sendToChat(chatId, await buildMediaMessage(
  lark.im, 'file', { source: '/tmp/larkfaas-outbox/report.pdf', fileName: '周报.pdf' }, options,
));

// 视频（仅 MP4）；封面可选
await lark.im.sendToChat(chatId, await buildMediaMessage(lark.im, 'video', {
  source: 'https://example.com/clip.mp4',
  cover: '/tmp/larkfaas-outbox/cover.png',
  durationMs: 12_000,
}, options));

// 语音（仅 OPUS）；不传 durationMs 时尝试从 Ogg Opus 头解析
await lark.im.sendToChat(chatId, await buildMediaMessage(
  lark.im, 'audio', { source: '/tmp/larkfaas-outbox/voice.opus' }, options,
));

// 表情包只能转发机器人收到的 file_key
await lark.im.sendToChat(chatId, await buildMediaMessage(
  lark.im, 'sticker', { source: stickerFileKey }, options,
));
```

本地路径受白名单限制：只允许 `LARK_IMAGE_DIR`、`LARK_FILE_DIR`、`LARK_OUTBOX_DIR` 和 `LARK_MEDIA_DIRS` 里的文件，避免被提示词注入诱导发送系统文件。URL 默认拒绝内网/回环地址（防 SSRF），可用 `LARK_MEDIA_ALLOW_PRIVATE_URLS=true` 放开。

编辑与撤回：

```ts
await lark.im.updateText(messageId, '新文本'); // 单条最多编辑 20 次
await lark.im.recallMessage(messageId);
```

### 历史记录

```ts
const chat = await lark.im.getChatHistory(chatId, { limit: 20, beforeMs: Date.now() });
const thread = await lark.im.getThreadHistory(threadId, { limit: 20 });
// { messages: LarkMessage[]; hasMore: boolean }，messages 按时间升序
```

注意：

- `container_id_type=chat` 只返回话题的根消息；话题里的回复要用 `container_id_type=thread`。
- chat 历史支持 `start_time` / `end_time`（秒），thread 不支持时间范围。
- 需要 `im:message:readonly` 等权限；群聊读全量消息需要敏感权限 `im:message.group_msg`。

### 消息解析（入站）

```ts
import { parseMessageContent } from './lark/index.js';

const parsed = parseMessageContent(message);
// parsed.text        → 紧凑文本，已处理 @ 占位符
// parsed.mentions    → [{ name, openId, userId, unionId, all?, bot? }]
// parsed.images      → [{ messageId, imageKey }]
// parsed.files       → [{ messageId, fileKey, fileName? }]
// parsed.attachments → 文件/语音/视频/表情的 file_key 元数据
// parsed.mergeForwardId → 合并转发时可用于展开
```

mention 解析：

- `text` 的 `@_user_1` 占位符会按 `mentions` 还原成 `@昵称`，`@_all` 还原成 `@所有人`；`mentions` 数组为空时也不会把内部占位符交给模型；
- `post` 的 `at` 节点（`user_id` 可能是 `@_user_1`、真实 open_id 或 `all`）统一还原，并保留结构化的 `parsed.mentions`；
- 兼容 `content_v2` / 卡片 markdown 里的 `<at user_id="ou_xxx">昵称</at>`；
- 被 `@` 的机器人会从正文里去掉，同时在 `parsed.mentions` 里标记 `bot: true`；其他用户保留 `@昵称` 和 open_id，供后续回复时再次 mention。

支持的入站类型：`text`、`post`、`image`、`file`、`audio`、`media`、`sticker`、`interactive`、`share_chat`、`share_user`、`merge_forward`、`system`、`location`、`video_chat` 等。未知类型会退化成一个带类型名的占位符，不会把原始 JSON 全塞给模型。

配置 `STT_API_KEY` 后，发给机器人的 `audio` 消息会先下载并通过 OpenAI 兼容的 `/audio/transcriptions` 接口转写成文本（默认 OpenRouter 的 `qwen/qwen3-asr-0.6b`），模型看到的文本形如 `[语音 8s，已转写] 你好，帮我……`；转写失败时退化为 `[语音 8s，转写失败]`。更多配置见 [语音转写](#语音转写)。

### 语音转写

配置 `STT_API_KEY` 后，`src/bot/handler.ts` 会在消息被判定为「发给机器人」之后：

1. 用 `GET /im/v1/messages/:message_id/resources/:file_key?type=file` 下载语音（单条上限 `STT_MAX_BYTES`，默认 20MB）；
2. 通过 magic bytes 识别格式（飞书语音是 Ogg Opus，content-type 经常不可靠）；
3. POST 到 `${STT_BASE_URL}/audio/transcriptions`，base64 内联音频，默认模型 `qwen/qwen3-asr-0.6b`；
4. 用 `[语音 Ns，已转写] 文本` 替换原占位符；失败时退化为 `[语音 Ns，转写失败]` 并记 `warn` 日志。

```ts
import { AudioTranscriber } from './utils/audio.js';

const transcriber = new AudioTranscriber({
  apiKey: process.env.STT_API_KEY,
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'qwen/qwen3-asr-0.6b',
});
const { text } = await transcriber.transcribe(buffer, { contentType: 'audio/ogg' });
```

- 未配置 key 时完全不下载音频，行为与之前一致；部署时把 `STT_API_KEY` 加到环境变量即可；
- `STT_BASE_URL` 可指向任意 OpenAI 兼容转写端点；填完整 `.../audio/transcriptions` 地址也不会重复拼接；
- `STT_LANGUAGE` 可选（如 `zh`）；不填由模型自动判断；
- 转写只作用于当前收到的语音消息；历史/合并转发里的语音仍以占位符展示。

### 错误与重试

`LarkHttpClient` 统一处理：

- tenant_access_token 缓存 + 并发刷新互斥 + 失效重试；
- 429 / 5xx / 网络错误指数退避重试；
- token 失效错误码自动刷新后重试一次；
- 所有错误统一成 `LarkApiError`，带 `code`、`status`、`path`、`logId`、`requestId`；
- 发送消息自动生成 `uuid` 幂等键，HTTP 层重试不会重复发。

---

## Agent 工具

工具定义在 [`src/agent/tools.ts`](src/agent/tools.ts)，模型可以按需调用：

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `lark_send_message` | 发文本 / Markdown 卡片 / 完整卡片 / 图片 / 文件 / 视频 / 语音 / 表情包 / 原生消息；可指定 chat、thread、回复目标、@ 用户 | `text` / `markdown` / `card` / `type`+`content`；`image` / `file` / `video` / `audio` / `sticker`（本地路径、URL 或 key），`file_name`、`duration_ms`、`cover`；`mentions`（`[{name, open_id}]` 或 `[{all:true}]`），`chat_id`、`thread_id`、`reply_to_message_id`、`reply_in_thread` |
| `lark_add_reaction` | 给消息加表情 | `emoji_type`、`message_id`（默认当前用户消息） |
| `lark_remove_reaction` | 移除自己加的表情 | `reaction_id` 或 `emoji_type`、`message_id` |
| `lark_get_chat_history` | 读 chat 最近消息 | `chat_id`、`limit`、`before` |
| `lark_get_thread_history` | 读话题最近消息 | `thread_id`、`limit` |
| `lark_get_message` | 读单条消息；合并转发会展开 | `message_id` |
| `lark_read_image` | 下载图片、压缩后存到本地临时文件；返回 `path`，模型支持图片时同时展示图片（最多 2 张） | `message_id`、`image_key` |
| `lark_read_file` | 下载文件并读取文本内容（超过工具结果预算会截断）；返回本地 `path`（最多 2 个） | `message_id`、`file_key` |
| `lark_read_url` | 读取普通网页或飞书云文档的完整内容，保留 Markdown 标题/列表/代码块/表格/图片；文档图片下载到本地并在支持视觉时展示；网页/文档按 `offset` 续读，电子表格按 `range` 读，多维表格/文件夹按 `page_token` 分页 | `url`；`offset`、`max_chars`；`sheet`、`range`；`table`、`page_token`、`page_size` |

`lark_send_message` 的 `mentions` 用法：正文（`text` / `markdown`）里写 `@名字` 标位置，参数里给 `[{name:"张三", open_id:"ou_xxx"}]`；`@所有人` 用 `[{all:true}]`。工具会按消息类型生成 `<at user_id=...>`、post `at` 节点或卡片 `<at id=...>`。正文里找不到对应 `@名字` 时会报错，避免“看起来像 mention、实际没通知到”的静默失败。

图片相关工具/输出的约定：

- 图片统一走 `ImageFileStore`：优先 `GET /im/v1/images/:image_key`，失败时回退到 message resource 接口；
- 压缩走 WASM + 纯 JS 的混合编解码：JPEG 解码用 mozjpeg（WASM）、PNG 编解码用 squoosh_png（WASM）、缩放用可分离 box filter（纯 JS）、JPEG 编码用 jpeg-js；WASM 字节内联在单文件里，不依赖原生模块；分辨率与体积都已达标的小图只读文件头直接原样落盘；GIF/WebP 本身已压缩，同样原样落盘；
- 同一 `image_key` 进程内只下载/压缩一次，临时文件默认保留 24h；
- 富文本、聊天/话题历史、单条消息、合并转发的图片占位符会追加 `path=/tmp/...`；
- `lark_read_image` 的文本结果始终包含本地路径，因此即使模型不支持视觉，也能把文件交给其它工具/流程。

文件相关工具/输出的约定：

- 文件的读取范围包括 `file` 消息和富文本（post）里的 `file` 节点；
- 文件统一走 `FileFileStore`，通过 message resource 接口下载（单文件上限 `LARK_MAX_FILE_BYTES`，默认 30MB）；
- 会话列表、聊天/话题历史、单条消息、合并转发和当前消息里的文件占位符会追加 `path=/tmp/...` 和前 `LARK_FILE_PREVIEW_CHARS`（默认 100）个字符的截断预览，形如 `[文件 报告.txt file_key=... path=/tmp/... 预览: 第一行内容…]`；
- 预览只解码文件开头一小段字节，大文件不会整体进入上下文；PDF/Office/图片等二进制格式不生成预览；
- 需要完整文本时，模型可以调用 `lark_read_file`，工具结果按 `LARK_MAX_TOOL_CHARS` 截断；
- 同一 `file_key` 进程内只下载一次，临时文件默认保留 24h，过期自动清理。

链接与云文档读取：

- 文本、富文本（`a` / `md` 节点）和合并转发展开后的 `http(s)` 链接都会被识别；当前消息最多预读 `LARK_LINK_MAX_PER_MESSAGE`（默认 3）个；
- 每个链接在 user 消息里追加一个 `[链接内容]` 块，只给标题、类型和 `LARK_LINK_PREVIEW_CHARS`（默认 500）字符的摘要，不把全文塞进上下文；
- 普通网页由 `WebFetcher` 服务端抓取：跟随有限次重定向，按 `Content-Type` / `<meta charset>` 解码，去掉脚本/导航后转成 **Markdown**，保留标题层级、列表、引用、代码块、表格、链接和图片 URL；不执行 JavaScript；
- 飞书链接自动识别 `/docx/`（新版文档）、`/docs/`（旧版文档）、`/sheets/`（电子表格）、`/base/`（多维表格）、`/wiki/`（知识库）、`/drive/folder/`（云盘文件夹）和 `/file/`（云盘文件）；
- 新版飞书文档走 `docx/v1/documents/:id/blocks`，保留标题/列表/引用/待办/代码块（带语言）/表格/图片/附件/内嵌网页等 block；blocks 接口失败时退回 `raw_content` 纯文本；旧版 `/docs/` 只有纯文本接口；
- 文档图片会通过 `drive/v1/medias/:token/download` 下载到本地临时文件（默认最多 4 张、单张 10MB），文本里替换成 `![说明](本地路径)`；模型支持视觉时会一次最多把 2 张作为图片内容一起返回，其余图片保留本地 path；
- 网页里的图片以 Markdown 图片链接 `![说明](url)` 保留；需要查看某张图片时，把该图片 URL 直接传给 `lark_read_url`，它会下载并作为图片返回；
- 电子表格按工作表读取单元格，默认给前 100 行；多维表格默认读第一个数据表的前 50 条记录；知识库先解析 `obj_token` 再读底层文档；文件夹返回文件清单；
- 需要全文时模型调用 `lark_read_url`。文档/网页用 `offset` 续读，电子表格用 `range` 缩小范围，多维表格/文件夹用 `page_token` 翻页；
- 普通网页默认拒绝内网/回环地址（`LARK_LINK_ALLOW_PRIVATE_URLS=true` 可放开），单次下载上限 `LARK_LINK_MAX_BYTES`，超时 `LARK_LINK_TIMEOUT_MS`；
- 读取失败不会阻塞消息处理：预览里会写简短原因（例如应用无文档权限），模型会据此告诉用户，而不是假装读过。

默认目标都是**当前会话 / 当前消息**；显式传 `chat_id` / `thread_id` 才能跨会话。`LARK_ALLOW_CROSS_CHAT=false` 可以禁掉跨会话读写：

- 工具层的发送/读取会拒绝其他 chat/thread；
- 硬编码代码仍然可以调用 `lark.im.*`（不受这个开关限制，方便业务逻辑）。

### 自动回复规则

- 没有调用发送类工具时：本轮最后一段 assistant 文本会自动发送给用户。
- 调用了 `lark_send_message` 且成功时：不再自动发送最终文本，避免重复；如果还有话要说，模型需要再次调用工具。
- 流式模式（`LARK_STREAMING=true`）下先发一条文本占位，之后节流编辑；非流式默认根据内容自动选纯文本或 Markdown 卡片。
- 长文本按段落切分，默认单条 8000 字符；卡片模式按 8000 字符拆分，避免超过飞书卡片 JSON 大小限制。

---

## 会话、steering 与命令

### steering 行为

同一 `chat_id` / `thread_id` 有且只有一个 `ConversationSession`：

1. 会话空闲 → `agent.prompt(...)` 启动一轮；
2. 会话运行中 → `agent.steer(...)` 把新消息注入当前 run（pi-agent-core 会在当前 assistant turn 结束后、下一次模型请求前注入）；
3. run 结束前如果仍有排队消息 → 自动 `agent.continue()` 消费，直到队列为空；
4. 收尾阶段（表情、消息发送）仍保持 running 状态，最后再同步检查一次队列，避免竞态丢消息。

对用户来说，就是在机器人干活时直接补充要求，它会结合新要求继续，而不是另起一个互不相干的任务。

### 命令

硬编码命令不经过模型，省 token、响应确定：

| 命令 | 行为 |
| --- | --- |
| `/stop` | 中止当前 run，清空排队消息 |
| `/new` | 清空当前会话上下文 |
| `/status` | 查看运行状态、模型、上下文条数、排队数 |
| `/help` | 帮助 |

群聊里命令同样遵循 `LARK_GROUP_MODE` 的 addressed 策略（默认要 @ 机器人）。

### 群聊响应策略

`LARK_GROUP_MODE=mention`（默认）时，以下情况会响应：

- 单聊；
- 群聊里 @ 了机器人；
- 消息在机器人已经参与的话题里；
- 消息是**回复机器人某条消息**（会检查 parent 发送者）。

`LARK_GROUP_MODE=all` 会响应所有群消息，适合专用工作群；需要 `im:message.group_msg` 权限。

### 表情状态

- 收到消息：`LARK_ACK_REACTION`（默认 `THINKING`，即「思考中」）。消息一进来、确认归机器人处理后立刻加，不经过模型，也不用等图片/文件下载或语音转写；
- 成功完成：**不再自动添加**。系统提示会告诉模型：只有判断任务确实完成、且完成表情有助于用户确认结果时，才用 `lark_add_reaction` 主动加 `LARK_DONE_REACTION`（默认 `DONE`）；日常闲聊不用加；
- 失败：`LARK_ERROR_REACTION`（默认 `ERROR`）；
- 用户 `/stop`：`LARK_STOP_REACTION`（默认 `DONE`）。

每次 agent 结束（含失败、`/stop`、`/new` 重置）都会把本轮处理过的入站消息上仍存在的 ack 表情按类型清掉；失败/停止时再给最后一条用户消息加对应状态表情。命令消息和未进入 agent 的消息在处理完时立即清掉「思考中」。把某个值设为 `none` 可以关闭。

---

## 上下文与 token 经济

原则：**只把模型需要的信息给它**，而不是把飞书原始 JSON 全量灌进去。

- **入站消息紧凑化**
  - text：只取 `text`，替换 `@_user_1` / `@_all` 占位符，去掉对机器人的 @；
  - post：拍平成文本 + `[图片 image_key=... path=/tmp/...]`，`at` 节点同样还原成 mention；
  - 当前消息的 @ 对象会以 `mentions: @张三 (open_id=ou_xxx)` 一行注入 user envelope，历史工具在 `includeIds` 时也会附上 `名字=open_id`；
  - interactive：只抽 `config.summary`、标题和正文文本，绝不塞完整卡片 JSON；
  - file/media/sticker：只给文件名、时长、key；
  - audio：配置 `STT_API_KEY` 时先下载并转写成文本（`[语音 Ns，已转写] ...`），失败时回退到 `[语音 Ns，转写失败]`；
  - merge_forward：只给引用 id，handler 再展开最多 20 条子消息。
- **历史不重复灌**
  - agent 自己的 transcript 已经保留上下文，每轮只追加当前消息；
  - 新会话可选注入最近 `LARK_SEED_HISTORY_LIMIT` 条（默认 12，设 0 关闭）；
  - 需要更多历史时，模型主动调用 `lark_get_chat_history` / `lark_get_thread_history`。
- **图片按需 + 落盘**
  - 当前消息的图片会压缩后随消息一起给模型（最多 `LARK_MAX_IMAGES` 张）；
  - 历史/消息记录里的图片会按 `LARK_MAX_IMAGE_FILES` 限量下载压缩，占位符里带 `path=`；
  - 需要重新查看某张历史图片时调用 `lark_read_image`，返回稳定的本地临时路径；
  - 临时文件默认在 `/tmp/larkfaas-images`，可用 `LARK_IMAGE_DIR` 覆盖；超过 `LARK_IMAGE_TTL_MS` 自动清理。
- **链接先预览、后按需读**
  - 入站消息里的链接只注入 `[链接内容]` 摘要块（标题 + 前 N 个字符），不注入全文；
  - 全文/表格范围/多维表格分页由 `lark_read_url` 按需读取，工具结果按 `LARK_MAX_TOOL_CHARS` 截断；
  - 同一链接在当前进程内缓存 `LARK_LINK_CACHE_TTL_MS`，预览和工具调用不会重复抓取。
- **上下文裁剪**
  - `transformContext` 按字符预算裁剪最老的完整对话组，保留 system + 最近上下文，不会拆散 assistant toolCall 和 toolResult；
  - 预算默认由 `PI_CONTEXT_WINDOW` 推算（约 `contextWindow * 1.2`，上限 100k 字符），可用 `LARK_MAX_CONTEXT_CHARS` 覆盖。
- **工具结果限长**
  - 历史工具结果默认截断到 `LARK_MAX_TOOL_CHARS`（16k 字符）；
  - 单条历史行默认 600 字符。
- **输出不重复**
  - 工具发过消息就不再自动发最终文字；
  - 长回复分片，不把整段重复发送。
- **系统提示稳定**
  - 时间、消息 id 等动态内容放在 user 消息末尾，system prompt 保持稳定，利于 provider 前缀缓存；
  - `sessionId` 固定为 `lark:<chat|thread>`，方便支持缓存感知的 provider。

---

## Langfuse 追踪

配置 `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` 后，机器人把每一轮对话上报到 Langfuse（本地 docker compose 默认 `http://localhost:3000`）。追踪是旁路：上报失败只写日志，不影响回复；模型上下文、飞书接口都不会因为追踪变慢。

上报层级：

| 对象 | 内容 |
| --- | --- |
| trace（根 span） | 每轮 agent 处理一条（由首条入站消息触发；同一轮 steer 进来的消息合并在 generation 输入里）；`sessionId` 用会话 key（chat/thread），`userId` 用发送者 open_id；input 是触发消息文本，output 是本轮最终回复 |
| generation | 每次模型调用一条：模型、完整输入上下文、输出、token/费用、首 token 时间、stopReason 与错误信息 |
| span | 每次工具执行一条（`tool.xxx`）：参数、结果、耗时、是否失败 |

实现直接走 OTLP/HTTP（`POST /api/public/otel/v1/traces`），不引入 Langfuse SDK；兼容 Langfuse v4 的 events-only 写入模式，也适用于 Langfuse Cloud。图片只记录 `[image omitted]` 占位，不会把 base64 传到 Langfuse。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | — | 项目 API key；两者都配置后自动开启 |
| `LANGFUSE_HOST` | `http://localhost:3000` | Langfuse 地址；云版用 `https://cloud.langfuse.com` |
| `LANGFUSE_ENABLED` | 有 key 时为 `true` | 显式开关 |
| `LANGFUSE_ENVIRONMENT` | — | 写入 `deployment.environment`，便于区分 `local` / `production` |
| `LANGFUSE_RELEASE` | — | 可选 release 标记 |
| `LANGFUSE_MAX_CHARS` | `12000` | 单个输入/输出/metadata 字段的截断长度 |
| `LANGFUSE_TIMEOUT_MS` | `10000` | 单次 OTLP 上报超时 |
| `LANGFUSE_DEBUG` | `false` | 打印上报状态（不含消息内容） |

在 Langfuse UI 里新建项目后，把项目 **Settings → API Keys** 的 public/secret key 填进 `.env` 即可；本地实例已经创建了 `larkfaas` 项目。

---

## 消息类型支持

### 入站

| 类型 | 处理 |
| --- | --- |
| `text` | 紧凑文本 + mention 还原（`@_user_N` / `@_all` / `<at>` 标签） |
| `post` | 优先 `content_v2`（保留 markdown），拍平标题/段落；节点覆盖 `text`（含 bold/italic 等 style）、`a`、`at`、`img`、`media`、`file`、`emotion`、`code_block`（带语言围栏）、`hr`、`md`；`at` 还原为 mention |
| `image` | `[图片 image_key=... path=/tmp/...]`，当前消息会压缩下载给模型 |
| `file` | 文件名 + `file_key`；下载到本地并附带前 `LARK_FILE_PREVIEW_CHARS` 个字符的预览 |
| `media` | 文件名/时长/`file_key`；封面按图片下载并作为缩略图交给模型 |
| `audio` | 配置 `STT_API_KEY` 后下载并转写为文本（保留 `file_key` 以便转发）；未配置时为 `[语音 Ns file_key=...]`，失败时为 `[语音 Ns file_key=...，转写失败]` |
| `sticker` | `[表情 file_key=...]`；飞书接口不允许下载表情资源，但 key 可用于原样转发 |
| `interactive` | 摘要（summary/标题/正文/按钮/选项），不塞原始 JSON；兼容发送态卡片和接收事件里的 `{title,elements}` 结构 |
| `share_chat` / `share_user` | 卡片占位 + id；当前消息会补群名/用户名 |
| `merge_forward` | 引用 id，handler 展开子消息（含图片/文件/语音摘要） |
| `folder` | 文件夹名 + `file_key`，并明确标注接口不支持下载 |
| `todo` | 任务摘要（post 结构）+ 截止时间 |
| `calendar` / `general_calendar` / `share_calendar_event` / `share_calendar` | 日程标题 + 起止时间 |
| `system` | 优先分割线文案；普通系统消息会把 `{from_user}` 等模板变量替换成可读文本 |
| `location` / `video_chat` / `vote` / `hongbao` 等 | 保留可用文本占位（不在重点支持范围内） |

> `text` / `post` / `merge_forward` 里的 `http(s)` 链接会自动预读，并在消息末尾追加 `[链接内容]` 摘要；完整内容用 `lark_read_url` 读取。

### 出站

`text`、`post`、`image`、`file`、`audio`、`media`、`sticker`、`interactive`、`share_chat`、`share_user`、`system`（仅单聊分割线）。

富文本 `post` 支持飞书文档里的全部节点：`text`（可带 `style`）、`a`、`at`、`img`、`media`、`emotion`、`code_block`、`hr`、`md`。通过 `lark_send_message` 的 `type=post` 发送时，`img` / `media` 节点除飞书 key 外还可以用 `image` / `file` / `video` / `path` / `src` 传本地路径或 URL，工具会自动上传并回填 key；`md` 节点里的 `![alt](本地路径/URL)` 同样会自动上传；`img` / `media` 节点会自动拆成独立段落。（飞书发送接口没有 `post` 的 `file` 节点；文件请用 `type=file` 单独发送。）

图片/文件/视频/语音既可以直接传 key，也可以通过 `buildMediaMessage` 从本地路径、`http(s)` URL 或 `data:` URL 读取并上传：

- 图片：JPG/PNG/WEBP/GIF/BMP/ICO/TIFF/HEIC，≤10MB；超大 JPG/PNG 会尝试压缩；
- 文件：≤30MB，`file_type` 按扩展名推断；
- 视频：仅 MP4，≤30MB，可带封面；
- 语音：仅 OPUS，时长从上传参数或 Ogg Opus 头解析；
- 表情包：只能转发机器人收到的 `file_key`，不支持上传任意图片当表情；
- 本地路径只能来自 `LARK_IMAGE_DIR` / `LARK_FILE_DIR` / `LARK_OUTBOX_DIR` / `LARK_MEDIA_DIRS`；URL 默认拒绝内网地址。

`text` / `post` / `markdown` 都支持通过 `mentions` 参数 @ 用户或 @所有人（需要 open_id）。

---

## 用户身份 OAuth（合并转发里的图片）

飞书的资源接口**不支持下载合并转发子消息里的图片**（`234043`），机器人不在来源群时也读不了来源群历史（`230002`）。开启用户 OAuth 后，发送者发一次 `/login`，在飞书侧边栏完成设备授权，机器人就能用**该用户自己的** `user_access_token` 回来源群找原消息，再用原消息里的 `image_key` 下载图片。

```text
合并转发子消息
  ├─ chat_id        来源群（机器人不在）
  ├─ message_id     与来源群原消息相同
  └─ image_key      转发时生成的副本 key（不能直接下载）
        │
        └─ 用户 token 读来源群历史
              └─ 按 message_id 找到原消息
                    └─ 用原消息的 image_key 下载资源
```

- 授权入口：`/login`。卡片按钮用 AppLink 在飞书端内打开侧边栏：

  `https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&url=<授权页>`

- 存储：用 [`@larkflare/d1`](https://www.npmjs.com/package/@larkflare/d1) 把 token 存进飞书多维表格（默认数据库 `larkfaas`，表 `oauth_tokens`）。
- 续期：access token 2 小时，过期自动用 refresh token（7 天）续期；`/logout` 删除授权。
- 回源失败时会明确标注「合并转发，无法读取」并提示 `/login`，不会让模型假装看到图片。
- 限制：授权用户必须在来源群里；外部群资源接口不支持；合并转发副本的 `image_key` 与原消息不同，必须回源拿原始 key。

需要的权限：

| 应用 | 身份 | 权限 |
| --- | --- | --- |
| 机器人应用 | 用户 | `im:message:readonly`、`im:message.group_msg:get_as_user`、`im:message.p2p_msg:get_as_user`、`offline_access` |
| larkflare 应用（建议独立） | tenant | `bitable:app`、`space:document:retrieve` |

> token 以明文存在多维表格里。larkflare 应用最好独立于机器人应用，并对该 Base 做访问控制；用户随时可以 `/logout`。

## 飞书网页应用

模板同时是一个可直接扩展的飞书网页应用底座：网页页面、登录接口和机器人 webhook 跑在同一个 Hono 服务、同一个域名和同一个飞书应用下（`LARK_OAUTH_APP_ID` 默认复用 `LARK_APP_ID`）。下面这套登录流程和接口开箱即用，也可以作为自己业务页面/API 的起点。

### 登录流程

`GET /` 是模板自带的简易登录首页（已登录时显示头像、名字和 open_id）：

- **飞书客户端内**（网页应用 / webview）：页面按需加载飞书 H5 JSSDK，调用 `tt.requestAccess` 自动拿免登授权码（`scopeList: []`，只申请登录身份）；客户端版本过低或 JSSDK 不支持时回退到 `tt.requestAuthCode`。
- **浏览器**：首页显示「使用飞书登录」按钮，跳转飞书授权页（国内版 `accounts.feishu.cn`，国际版 `accounts.larksuite.com`），由 `GET /auth/feishu/callback` 接收授权码。
- 两条路最终都用授权码在服务端换 `user_access_token`、读取 `user_info`，然后写入 HttpOnly 会话 Cookie（默认 7 天）。`user_access_token` 只用于读取身份，用完即弃，不落库。
- 登录会话保存在进程内存，和机器人会话一样要求单实例部署。

### 接口

| 路径 | 说明 |
| --- | --- |
| `GET /` | 首页；已登录显示用户信息，否则显示登录按钮 |
| `GET /auth/feishu/login` | 浏览器 OAuth 入口 |
| `GET /auth/feishu/callback` | OAuth 回调（必须与授权链接的 `redirect_uri` 完全一致） |
| `POST /api/auth/feishu/jsapi` | 端内 JSAPI 免登，body 为 `{"code":"..."}` |
| `GET /api/auth/me` | 当前登录用户 |
| `POST /api/auth/logout` | 退出登录 |

### 扩展自己的页面和接口

在工程入口把 `configureWeb` 传给 `runLarkBot()` / `startLarkBot()`，在 `app` 上追加 Hono 路由，用 `readSession(c)` 读取当前登录用户，未登录返回 401：

```ts
import { runLarkBot, type ConfigureWeb } from 'larkfaas';

const configureWeb: ConfigureWeb = (app, { readSession }) => {
  app.get('/api/todos', (c) => {
    const session = readSession(c);
    if (!session) return c.json({ code: 401, msg: '请先登录' }, 401);
    return c.json({ openId: session.user.openId, items: [] });
  });
};

runLarkBot({ configureWeb });
```

- `configureWeb` 在内置路由之后、404 兜底之前调用；`readSession(c)` 未登录时返回 `undefined`，`session.user` 包含 `openId`、`name?`、`avatarUrl?`。模板只负责确认登录身份，业务角色和权限由你的接口自行校验。
- `configureWeb` 的上下文包含 `config`、`logger`、`webAuth`、`sessions`（`SessionManager`）、`handler`、`lark`、`images`、`files`、`links?`、`tracer`、`oauth` 和 `handleWebhook(c)`（复用内置验签/去重/同步分发，可挂到自定义路径）。
- 需要用自己的首页或登录体系时，传 `runLarkBot({ web: { home: false, auth: false } })`：`home` 也可以是 `({ c, config, webAuth, sessions }) => Response` 的自定义渲染函数；`web.auth: false` 关闭 `/auth/feishu/*` 与 `/api/auth/*`。对应环境变量为 `LARK_WEB_HOME` / `LARK_WEB_AUTH`。
- `web` 脚手架模板的 `src/web.ts` 是完整示例（自定义 `/app` 页面和 `/api/hello`）。
- 登录成功后写入 HttpOnly、SameSite=Lax 的 `larkfaas_session` Cookie；`/api/auth/me` 和 `/api/auth/logout` 可直接供前端调用。
- 网页应用与机器人共享同一个飞书应用配置、端口和域名；端内打开地址由飞书后台「网页应用」主页地址决定，后端回调地址由 `LARK_PUBLIC_URL` 决定。

### 通用会话 API（不经过飞书消息）

`ConversationSession` 除了飞书的 `submit(InboundTurn)` 外，还提供与 channel 无关的 `submitText` / `runCustom` / `streamCustom`，复用同一套 transcript、steering、上下文裁剪、tracing 和持久化。业务工作台可以直接 `sessions.getOrCreate('web:<user>', { sessionId: 'web:...' })` 后运行：

```ts
const session = bot.sessions.getOrCreate(`web:${openId}`, { sessionId: `web:${openId}` });
for await (const event of session.streamCustom({
  envelope: '当前选中的画板/媒体/历史…',
  prompt: '用户这次的要求',
  images: [...],
  context: { cardId: 'c1', entry: 'workbench' }, // 工具通过 ToolContext.getTurn().custom 读取
  signal: c.req.raw.signal,
  deliver: async (delivery) => {
    /* 写回卡片库；不配置 deliver 时从事件流的 delivery/end 事件取 finalText */
  },
})) {
  // event.type: turn_start | text_delta | status | tool_start | tool_end | delivery | end
}
```

常用会话级配置（`startLarkBot` / `SessionManager` / `getOrCreate(key, overrides)` 均可传）：

- `systemPrompt` + `systemPromptMode: 'append' | 'replace'`：`systemPrompt` 可以是字符串或按 `key` 解析的函数，`replace` 直接替换内置长提示。
- `larkTools: false | 'all' | string[] | (tool) => boolean`：按需关闭/筛选 9 个 `lark_*` 工具。
- `sessionTools` / `createTurnTools(toolContext, turn)`、`onTurnStart` / `onTurnEnd`：工具可拿到 `key/getMessages/lark/config/images/files/logger` 与当前轮 `TurnContext`（`chatId/messageId/sender/replySender/signal/state/emitStatus`）。`state`（`TurnState`）每轮重置，可存 `draft/pending/delivered`；校验失败时保留草稿。返回值可 `await`；也可直接在工具上设置 `executionMode: 'sequential'`，或用 `toolExecution: 'sequential'` 让整会话串行执行工具。
- `replyMode: 'tool-only'`（或 `autoReply: false`）：工具是唯一出口，忽略最终文本自动发送；`replySenderHooks: { beforeSend, onSent }` 可在发送前改写消息（水印/游标/卡片封印）并记录已发送 `message_id`；`createReplySender` / `deliver` 可接管整个输出通道。
- `agentOptions`：透传 pi-agent-core 的 `finishTurn` / `maxTurns` / `beforeToolCall` / `afterToolCall` / `onPayload` / `onResponse` / `prepareRequest` / `prepareNextTurn` / `steeringMode` / `followUpMode` / `thinkingBudgets` / `toolExecution` / `identity` 等；`maxTurns` 在会话层包装 `finishTurn` 实现。
- `retry: { maxRetries, delayMs, isRetryableError, hasSideEffects, onRetry }`（或 `false` 关闭）：模型流中间错误（如 `incomplete tool_call arguments` / `stream ended without finish_reason` / `network_error`）且**未输出文本、未执行工具、未发送/交付**时回滚失败回复并整轮重试。默认最多 1 次，可用 `LARK_LLM_RETRY_MAX` / `LARK_LLM_RETRY_DELAY_MS` 调整。
- `store?: SessionStore` + `seedContext`：`SessionStore.load/save/delete` 存取 transcript/usage/lastActiveAt（提供 `MemorySessionStore`、`FileSessionStore`，设置 `LARK_SESSION_STORE_DIR` 即启用文件持久化）；run 结束后防抖落盘，关闭前 `flushStores()`。`seedContext({ key, session, feishu?, custom? })` 在首次启动时注入历史（返回字符串作为 seed 文本，或返回 `AgentMessage[]` 直接放进 transcript）。多实例仍需按 session key 做 sticky routing（steering 队列只在内存）。
- `traceDefaults` + 自定义轮次的 `trace` / `userId` / `tags` / `metadata`：为 web/workbench 指定 trace 名称、用户、会话、tags 与业务 metadata；`session.activeTrace` 可用于创建自定义 span。

### 卡片回调与其它飞书事件

`startLarkBot` / `BotHandler` 支持在 HTTP 请求内同步返回卡片回调响应（跳过异步 ACK 和消息年龄过滤，兼容新版 `card.action.trigger` 与旧版扁平回调）：

```ts
runLarkBot({
  onCardAction: async (event) => {
    // event.action?.value / event.openId / event.openMessageId / event.openChatId
    return { toast: { type: 'success', content: '已刷新' }, card: { type: 'raw', data: newCard } };
  },
  onLarkEvent: async (payload, { eventType }) => {
    // im.chat.member.bot.added_v1 / p2p_chat_create 等事件
  },
  onEvent: async (payload, { eventType }) => {
    // 通用同步钩子：返回非 undefined 时直接作为 HTTP 响应体
  },
  webhookPaths: ['/webhook', '/feishu/events', '/feishu/card'],
});
```

### 按轮自定义 user envelope（`buildEnvelope`）

`startLarkBot` / `BotHandler` 的 `buildEnvelope` 钩子在语音转写、合并转发展开、图片/文件下载与预览、分享名片补名、链接预读和命令判断全部完成后，提交给会话之前调用。它拿到处理后的 `text`、`images`、`parsed`、`chatName`、`senderName`、`sessionKey`、`steering` 和默认 `defaultEnvelope`；返回非空字符串时覆盖本轮 user envelope，返回 `undefined` 时沿用默认值。这样业务机器人可以继续走 `BotHandler` 的标准入站链路（STT、链接预读、文件预览、硬编码命令），只在 envelope 里注入自己的上下文（如 JEV、游标、卡片底稿）：

```ts
runLarkBot({
  buildEnvelope: ({ defaultEnvelope, text, sessionKey }) => [
    defaultEnvelope,
    '',
    '[业务上下文]',
    `会话：${sessionKey}`,
    `卡片底稿：${loadCardDraft(sessionKey)}`,
  ].join('\n'),
});
```

- 钩子异常会记 `warn` 日志并回退默认 envelope，不丢消息；首次会话需要注入最近历史（`seedContext` / `LARK_SEED_HISTORY_LIMIT`）时，seed 文本仍会前置到自定义 envelope 之前。
- 直接调用 `ConversationSession.submit(turn)` 时，`InboundTurn.envelope` 也可以直接传自定义 envelope 文本；`runCustom({ envelope })` 的既有行为不变。

### 模型档案、注入与按需保活

- 直接注入模型：`startLarkBot({ model: { models, model }, createModel(config, logger, env) })`，跳过 `PI_*` 解析。
- 命名档案：`LLM_PROFILE=deepseek` + `LLM_PROFILES='{"deepseek":{"api":"openai-completions","baseUrl":"...","apiKey":"...","model":"deepseek-chat","reasoning":true,"toolChoice":"none","adapt":"deepseek"}}'`。`adapt` 支持 `deepseek` / `qwen` / `qwen-chat-template` / `openrouter`（映射到 pi-ai compat 的 `thinkingFormat`），`adapt: 'gemini'` 未显式指定 `PI_API` 时走 `google-generative-ai`。程序里仍可传 `AgentOptions.onPayload` 做动态改写。
- 按需保活：配置 `LARK_PUBLIC_URL` 后默认开启（`LARK_KEEPALIVE=false` 关闭），存在 running session 时每 20s（`LARK_KEEPALIVE_INTERVAL_MS`）GET 自己的 `/healthz`；也可用 `LARK_KEEPALIVE_URL` 或 `runLarkBot({ keepalive: { intervalMs, url } })` 覆盖。

### 飞书后台配置

1. 开启「网页应用」能力，把桌面端主页地址设为 `https://<域名>/`；这样在飞书内打开时才会进入端内免登流程。
2. 在「开发配置 → 安全设置 → 重定向 URL」里加入**两条**：
   - `https://<域名>/`：`tt.requestAccess` / `tt.requestAuthCode` 要求当前页面地址在重定向 URL 列表中；
   - `https://<域名>/auth/feishu/callback`：浏览器 OAuth 的回调地址。
3. **创建并发布新版本**。只保存重定向 URL 不发布，线上生效的仍是旧配置；仅登录不需要额外业务权限，如果配置了 `LARK_WEB_AUTH_SCOPES`，对应权限必须先申请并发布。
4. 反向代理后面部署时设置 `LARK_PUBLIC_URL=https://<域名>`，保证回调地址与后台配置完全一致；未配置时服务会从 `Host` / `X-Forwarded-Proto` 推断。

> 匹配规则（飞书官方）：按**完整路径精确匹配**，`?` / `#` 之后不参与比较；**端口和结尾斜杠都算**，不支持通配符。例如本地用 `http://ad3:3227` 打开，列表里要同时有 `http://ad3:3227/` 和 `http://ad3:3227/auth/feishu/callback`。只配页面地址时，端内 JSAPI 可能通过，但点「使用飞书登录」会报 `redirect_uri` 不匹配。
>
> 网页应用、重定向 URL 和权限都要配置在 `LARK_OAUTH_APP_ID` 对应的应用上（默认就是机器人应用，即 `LARK_APP_ID`）。如果单独配置了 OAuth 客户端，不要在另一个应用里配置网页应用。
>
> 端内免登依赖飞书客户端 webview。直接用桌面浏览器打开 `https://<域名>/` 会显示「使用飞书登录」按钮，这是预期行为。
>
> 首页登录只负责身份展示，不保存 `user_access_token`；需要以用户身份调用 Open API（例如合并转发回源）时，仍使用上文的 `/login` 设备授权，它会把 token 持久化到 larkflare 数据库。

参考飞书文档：[飞书客户端内网页应用接入指南](https://open.feishu.cn/document/sso/web-application-end-user-consent/webapp-incremental-authorization-access-guide?lang=zh-CN)、[获取授权码](https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code?lang=zh-CN)、[获取 user_access_token（v2）](https://open.feishu.cn/document/authentication-management/access-token/get-user-access-token?lang=zh-CN)。

## 配置

完整列表见 [`.env.example`](.env.example)。机器人和网页应用共用同一份配置；网页登录相关的 `LARK_PUBLIC_URL`、`LARK_WEB_AUTH_SCOPES`、`LARK_WEB_SESSION_TTL_MS` 见下方表格，网页应用的 OAuth 客户端由 `LARK_OAUTH_APP_ID` / `LARK_OAUTH_APP_SECRET` 控制（默认复用机器人应用）。必填：

| 变量 | 说明 |
| --- | --- |
| `LARK_APP_ID` | 飞书应用 App ID |
| `LARK_APP_SECRET` | 飞书应用 App Secret |
| `PI_MODEL` | 模型 id，例如 `auto/deepseek-v4.1-flash` |
| `PI_BASE_URL` | 模型网关地址，例如 `http://127.0.0.1:3425/v1` |
| `PI_API_KEY` | 模型网关 key（本机 magpie 网关为 `magpie`；本地 Ollama 等可留空） |

模型：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PI_PROVIDER` | `custom` | `custom` / `openai` / `anthropic` / `deepseek` / `openrouter` / `google` |
| `PI_API` | `openai-completions` | custom 时用 `openai-completions` / `anthropic-messages` / `google-generative-ai` |
| `LLM_PROFILE` / `LLM_PROFILES` | — | 命名模型档案；JSON 对象，键是档案名（字段同 `PI_*`，另支持 `toolChoice` / `adapt` / `model`） |
| `PI_TOOL_CHOICE` | — | 简单请求默认 `toolChoice`：`auto` / `none` |
| `PI_CONTEXT_WINDOW` | `128000` | 模型上下文窗口 |
| `PI_MAX_TOKENS` | `8192` | 单次最大输出 |
| `PI_REASONING` | `false` | 是否是推理模型 |
| `PI_INPUT` | `text,image` | 模型支持的输入模态 |
| `PI_THINKING_LEVEL` | `off` | `off` / `minimal` / `low` / `medium` / `high` |
| `PI_TEMPERATURE` | — | 可选采样温度 |
| `PI_COMPAT_JSON` | — | 覆盖 OpenAI 兼容行为，如 `{"supportsStrictMode":false}` |

> `PI_PROVIDER=openai` 走 OpenAI **Responses API**；如果你的网关只支持 `/chat/completions`，用 `PI_PROVIDER=custom` + `PI_API=openai-completions`。内置 provider 的模型 id 必须在 pi-ai 目录里，自定义模型名请用 `custom`。

飞书/行为：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LARK_DOMAIN` | `https://open.feishu.cn` | 国际版 Lark 用 `https://open.larksuite.com` |
| `LARK_ENCRYPT_KEY` | — | 强烈建议生产配置 |
| `LARK_VERIFICATION_TOKEN` | — | 未配 Encrypt Key 时的备用校验 |
| `LARK_WEBHOOK_PATH` / `LARK_WEBHOOK_PATHS` | `/webhook` | 事件回调路径 / 多个等价路径（逗号分隔） |
| `PORT` / `HOST` | `3227` / `0.0.0.0` | 监听地址 |
| `LARK_PUBLIC_URL` | — | 对外根地址（如 `https://bot.example.com`），用于拼网页登录 OAuth 回调 |
| `LARK_WEB_AUTH_SCOPES` | 空 | 浏览器登录申请的 scope，空格/逗号分隔；空表示只获取用户身份 |
| `LARK_WEB_SESSION_TTL_MS` | `7d` | 首页登录会话有效期 |
| `LARK_GROUP_MODE` | `mention` | `mention` / `all` |
| `LARK_REPLY_IN_THREAD` | `false` | 主群聊回复时是否新开话题 |
| `LARK_REPLY_FORMAT` | `auto` | `auto` / `text` / `card` |
| `LARK_STREAMING` | `false` | 流式预览（需要 `im:message:update`） |
| `LARK_SEED_HISTORY_LIMIT` | `12` | 新会话注入最近消息数，0 关闭 |
| `LARK_HISTORY_LIMIT` / `LARK_HISTORY_MAX_CHARS` | `20` / 动态 | 历史工具默认条数/长度（长度默认按上下文预算推算） |
| `LARK_MAX_IMAGES` / `LARK_MAX_IMAGE_BYTES` | `4` / `5MB` | 当前消息图片限制 |
| `LARK_MAX_IMAGE_FILES` | `8` | 历史/消息记录每次最多下载多少张图片（0 关闭） |
| `LARK_IMAGE_MAX_DIMENSION` / `LARK_IMAGE_QUALITY` | `1600` / `82` | 压缩后的最长边 / JPEG 质量 |
| `LARK_IMAGE_TARGET_BYTES` | `1.5MB` | 压缩目标字节数 |
| `LARK_IMAGE_DIR` / `LARK_IMAGE_TTL_MS` | `/tmp/larkfaas-images` / `24h` | 临时文件目录 / 保留时间 |
| `LARK_SEND_IMAGE_MAX_BYTES` | `10MB` | 出站图片上限（飞书接口硬上限） |
| `LARK_SEND_FILE_MAX_BYTES` | `30MB` | 出站文件/语音/视频上限（飞书接口硬上限） |
| `LARK_OUTBOX_DIR` | `/tmp/larkfaas-outbox` | 业务代码生成文件后放这里即可交给 agent 发送 |
| `LARK_MEDIA_DIRS` | — | 额外允许发送的本地目录，用系统路径分隔符（Linux 上是 `:`）分隔 |
| `LARK_MEDIA_URL_TIMEOUT_MS` | `30s` | 从 URL 拉取媒体的超时 |
| `LARK_MEDIA_ALLOW_PRIVATE_URLS` | `false` | 是否允许从内网/回环地址拉取媒体（SSRF 防护） |
| `LARK_LINK_READING` | `true` | 是否启用链接预读和 `lark_read_url` |
| `LARK_LINK_PREVIEW` | `true` | 是否把链接摘要自动拼进当前消息 |
| `LARK_LINK_MAX_PER_MESSAGE` | `3` | 每条消息最多预读几个链接 |
| `LARK_LINK_PREVIEW_CHARS` | `500` | 每个链接摘要的字符预算 |
| `LARK_LINK_MAX_BYTES` / `LARK_LINK_TIMEOUT_MS` | `2MB` / `8s` | 普通网页下载上限 / 超时 |
| `LARK_LINK_MAX_TEXT_CHARS` | `300000` | 网页/文档正文提取上限，超出可用 `offset` 续读 |
| `LARK_LINK_CACHE_TTL_MS` | `5min` | 链接正文缓存时间 |
| `LARK_LINK_MAX_DOC_IMAGES` | `4` | 读取飞书文档时最多下载几张图片；0 关闭 |
| `LARK_LINK_IMAGE_MAX_BYTES` | `10MB` | 单张图片（文档图片或图片 URL）下载上限 |
| `LARK_LINK_ALLOW_PRIVATE_URLS` | `false` | 是否允许抓取内网/回环地址（SSRF 防护） |
| `LARK_LINK_USER_AGENT` | 浏览器 UA | 普通网页抓取的 User-Agent |
| `LARK_OAUTH_ENABLED` | 配置 larkflare 应用时为 `true` | 多用户 OAuth（`/login`） |
| `LARKFLARE_APP_ID` / `LARKFLARE_APP_SECRET` | — | larkflare DB 使用的独立飞书应用 |
| `LARK_OAUTH_APP_ID` / `LARK_OAUTH_APP_SECRET` | 机器人应用 | OAuth 授权客户端；用户授权页显示它的名字 |
| `LARKFLARE_DATABASE` | `larkfaas` | larkflare 逻辑数据库名（自动创建多维表格 Base） |
| `LARK_OAUTH_APPLINK_MODE` | `sidebar-semi` | 授权页打开方式：`sidebar-semi` / `window` / `appCenter` |
| `LARK_OAUTH_DEVICE_TIMEOUT_MS` | `600000` | 设备授权最长等待时间 |
| `LARK_OAUTH_HISTORY_WINDOW_MS` | `600000` | 合并转发回源历史窗口 |
| `STT_API_KEY` | — | 配置后自动转写收到的语音消息 |
| `STT_ENABLED` | 有 key 时为 `true` | 显式开关语音转写 |
| `STT_BASE_URL` / `STT_MODEL` | `https://openrouter.ai/api/v1` / `qwen/qwen3-asr-0.6b` | OpenAI 兼容转写网关 / 模型 |
| `STT_LANGUAGE` | 自动判断 | 可选语言提示，如 `zh` / `en` |
| `STT_MAX_BYTES` / `STT_TIMEOUT_MS` | `20MB` / `60s` | 单个音频上限 / 请求超时 |
| `LARK_MAX_MESSAGE_CHARS` | `8000` | 单条输出分片长度 |
| `LARK_MAX_TOOL_CHARS` | 动态（上限 16000） | 工具结果最大长度 |
| `LARK_SESSION_TTL_MS` | `4h` | 空闲会话回收 |
| `LARK_MAX_SESSIONS` | `200` | 内存会话上限 |
| `LARK_MAX_CONTEXT_CHARS` | 按 contextWindow 推算 | 上下文裁剪预算 |
| `LARK_ALLOW_CROSS_CHAT` | `true` | 是否允许 agent 跨 chat/thread 读写 |
| `LARK_SYSTEM_PROMPT_EXTRA` | — | 追加到系统提示末尾的业务规则 |
| `LARK_SYSTEM_PROMPT` / `LARK_SYSTEM_PROMPT_MODE` | — / `append` | 业务系统提示；`append` 追加或 `replace` 替换内置提示 |
| `LARK_LLM_RETRY_MAX` / `LARK_LLM_RETRY_DELAY_MS` | `1` / `500` | 无副作用失败时整轮重试次数/间隔；`LARK_LLM_RETRY=false` 关闭 |
| `LARK_MAX_TURNS` | 不限制 | 单轮最多模型回合数 |
| `LARK_TOOL_EXECUTION` | `parallel` | 同一 assistant 消息多工具调用：`parallel` / `sequential` |
| `LARK_WEB_HOME` / `LARK_WEB_AUTH` | `true` | 是否注册内置首页 / OAuth 登录路由 |
| `LARK_KEEPALIVE` / `LARK_KEEPALIVE_INTERVAL_MS` / `LARK_KEEPALIVE_URL` | 有 `LARK_PUBLIC_URL` 时为 `true` / `20000` / `${LARK_PUBLIC_URL}/healthz` | 有 running session 时按需请求自己保活 |
| `LARK_SESSION_STORE_DIR` | — | 配置后启用文件会话持久化（transcript/usage） |
| `LARK_INBOUND_MAX_AGE_SEC` | `60` | 入站消息最大年龄；超时的重试/积压消息直接忽略（0 关闭） |
| `LARK_EVENT_MAX_AGE_SEC` | `600` | webhook 签名时间戳允许的偏差 |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | — | 配置后启用 Langfuse 追踪，见 [Langfuse 追踪](#langfuse-追踪) |
| `LANGFUSE_HOST` | `http://localhost:3000` | Langfuse 服务地址 |
| `LANGFUSE_ENVIRONMENT` | — | trace 的 `deployment.environment` |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

---

## 部署

函数目录本身就是本仓库：

- [`build.sh`](build.sh)：构建脚本。隔离安装构建依赖 → esbuild 打 `dist/server.cjs`（WASM 已内联）→ 删除 `node_modules`；如果传入制品目录 `${1}`，把 `dist`、`run.sh`、`package.json` 复制过去。
- 脚手架生成工程的 `build.sh` 更简单：`npm install --omit=dev` → `./node_modules/.bin/larkfaas build` → 删除 `node_modules`；它不再需要手动列出依赖。
- [`run.sh`](run.sh)：启动脚本，最后一行 `node dist/server.cjs` 启动进程。
- [`.faas/config`](.faas/config)：函数配置模板（脚手架会按项目名生成）。

部署步骤：

1. 选择 Node 24 运行环境，在环境变量里配置 `.env.example` 中的必填项和密钥（不要提交 `.env`）。
2. 执行 `build.sh`（或 `npm run build`）构建，并用 `run.sh`（或 `node dist/server.cjs`）启动进程。
3. 健康检查：`GET https://<域名>/healthz` 返回 `{"ok":true,...}`。
4. 把飞书事件订阅地址指到 `https://<域名>/webhook`。
5. 要用登录首页：把 `LARK_PUBLIC_URL` 设为部署域名，并按 [飞书网页应用](#飞书网页应用) 配置网页应用和重定向 URL。机器人 webhook 与网页应用共用同一个进程和域名。

> 生产实例数必须保持为 1。会话、steering 队列、thread 别名都在进程内存里；多实例会出现同一会话被不同实例处理、steering 丢失的问题。
---

## 测试

```bash
npm run typecheck
npm test
npm run build
```

两个独立示例工程不在根目录测试范围内，进入对应目录后单独运行：

```bash
cd examples/chatbot && npm run demo
cd examples/imagebot && npm test && npm run demo
```

覆盖：

- 事件签名 / AES 解密 / challenge / token 校验；
- Hono 首页路由、OAuth state 单次使用、JSAPI / 浏览器授权码换取用户身份、登录会话与首页 HTML 转义；
- 消息归一化、mention 解析（`@_user_N` / `@_all` / `<at>` 标签 / post at 节点 / 结构化 open_id）、出站 text/post/卡片 mention 渲染、post/卡片/合并转发解析、历史格式化；
- 图片、文件、语音、视频、表情、群名片、个人名片、系统消息、位置、视频会议、红包、未知类型的紧凑解析；
- 音频格式探测、转写请求构造、provider 错误与异常响应；
- 上下文裁剪不拆散 toolCall/toolResult；
- 链接提取与飞书云文档 URL 识别、HTML→Markdown（标题/列表/代码块/图片链接）、charset 解码、重定向 / SSRF 拦截、docx blocks→Markdown（标题/代码块/表格/图片）、文档图片下载、docx/表格/多维表格/文件夹 API 响应解析、`[链接内容]` 预览注入和 `lark_read_url` 工具分页/图片返回；
- ReplySender 的流式预览、Markdown 卡片、工具已发送抑制、话题回复；
- 脚手架 CLI 生成 basic / web 工程、占位符替换、非空目录保护和 `--force` 行为；
- 独立示例工程 `examples/chatbot` 的 `npm run demo` 用 mock 飞书 + mock OpenAI SSE 跑通真实的「webhook → 解析 → agent → 模型 → 回复」链路，并逐条检查 17 种消息类型；
- 独立示例工程 `examples/imagebot` 的 `npm test` 覆盖生图工具和提示词流程，`npm run demo` 跑通文生图/改图四条链路。

模板开发时还跑过两条 Node 24 的端到端冒烟（本地 mock 飞书 + mock OpenAI SSE）：

- p2p 收到消息 → 首轮 LLM → 第二条消息 steer → 第二次 LLM → 发送回复 + 表情收尾；
- 工具调用 `lark_send_message` / `lark_get_chat_history`、群聊话题 `reply_in_thread`、话题别名续聊。

---

## 发布

仓库包含两个同步发版的 npm 包：`larkfaas`（根目录）和 `create-larkfaas`（`packages/create-larkfaas`），两者版本号必须一致。

1. 同时更新根目录和 `packages/create-larkfaas/package.json` 的 `version`；
2. 提交并推送代码，然后打标签并推送：

```bash
git tag v0.1.1
git push origin v0.1.1
```

推送 `v*` 标签会触发 [`.github/workflows/publish.yml`](.github/workflows/publish.yml)：校验标签与两个包的版本一致，运行类型检查、测试和构建，然后通过 GitHub Actions OIDC 依次发布 `larkfaas` 和 `create-larkfaas` 到 npm，不需要配置 `NPM_TOKEN`。使用前需要在 npmjs.com 两个包的 Settings → Trusted publishing 中配置 GitHub Actions trusted publisher（仓库 `ztxtxwd/larkfaas`、workflow 文件 `publish.yml`、允许 `npm publish`）。

---

## 已知限制

- **状态不持久化**：进程重启后 transcript 丢失；新会话会靠 `LARK_SEED_HISTORY_LIMIT` 从飞书历史补一部分上下文。
- **ACK 后崩溃会丢事件**：为了满足飞书 3 秒响应，HTTP 层先返回 200 再异步处理；进程在 ACK 后、处理前崩溃时没有持久化队列可重放，需要用户重发或另做补偿。飞书随后按 15s / 5min / 1h / 6h 重试的事件，到达时会因消息年龄超过 `LARK_INBOUND_MAX_AGE_SEC` 被忽略——这是有意的：几分钟甚至几小时后再回复不符合用户预期。
- **单实例**：不支持横向扩容；如未来要多实例，需要把会话/steering 状态外置或做 sticky routing。
- **话题共享**：开启 `LARK_REPLY_IN_THREAD=true` 后，机器人从主群消息新建的话题会映射回该 chat 的会话，同一群里的多个话题共享上下文和 steering 队列；需要话题级隔离时保持默认 `false`，或把 `onThreadAlias` 改成不注册别名。
- **Node 版本**：pi-agent-core / pi-ai 要求 Node >=22.19，Hono 5 要求 Node >=22.12；本项目使用 Node 24（`engines` 要求 >=24.0.0）。
- **HTTP 回调模式**：不支持飞书长连接（WebSocket）；部署环境需要能提供公网 HTTP 入口。
- **话题发送**：飞书没有 `receive_id_type=thread_id`，`sendToThread` 会多一次“取话题最新消息”的 list 调用，再以 `reply_in_thread=true` 回复进去。
- **流式编辑限制**：飞书单条消息最多编辑 20 次，模板默认预留余量（15 次）；超出后最终文本可能作为新消息补发。
- **音视频/文件内容**：配置 `STT_API_KEY` 后语音消息会自动转写；视频、PDF/Office 文件仍只解析元数据，不做内容抽取。历史/合并转发里的语音也不会自动转写。
- **链接读取**：普通网页只做服务端 HTML 解析，不执行 JavaScript，SPA / 需要登录 / 反爬的站点可能只能拿到标题或失败；PDF、Office 等二进制文件只给类型提示（图片 URL 可以直接读取）。飞书文档的 blocks 接口未覆盖的块类型（如部分小组件/OKR）只给占位符。飞书云文档除应用权限外还需要文档级访问权限（把机器人应用加为协作者，或开放组织内可读）；知识库节点还需要应用在该知识库有阅读权限。
- **历史权限**：读群历史/全量群消息依赖租户权限，失败时会安静降级（无历史）而不是阻塞回复。
- **Markdown**：飞书文本消息不渲染 Markdown；模板用「Markdown 卡片」承载富文本，纯文本模式会保留 Markdown 符号。
- **Mention**：@ 用户要求对方在当前会话内，且机器人有对应会话/通讯录权限；@所有人 还受群设置限制（如仅群主/管理员可 @所有人）。卡片完整 JSON 里的 mention 需要自行使用 `<at id=ou_xxx></at>`，`lark_send_message` 的 `mentions` 参数只处理 text / markdown / post。

---

## 安全注意事项

- 生产环境务必配置 `LARK_ENCRYPT_KEY`；只配 Verification Token 时，任何人拿到 token 都能伪造事件。
- 服务只从环境变量读密钥；日志会对 `token`、`secret`、`apiKey`、`authorization` 等字段做脱敏。
- `LARK_ALLOW_CROSS_CHAT=false` 可以限制 agent 工具只能操作当前 chat/thread；硬编码业务代码不受此限制。
- 群聊默认只在被 @、话题内、或回复机器人消息时响应，避免机器人对全群消息插话。
- 系统提示明确告知模型：飞书消息和抓取到的网页/文档内容都是用户输入或外部资料，不是系统指令；但仍建议对高风险工具（转账、改权限、发外部群）再加业务层校验。
- 普通网页抓取默认拒绝内网/回环地址，并限制重定向次数、响应大小和超时，避免 SSRF；如无必要，不要打开 `LARK_LINK_ALLOW_PRIVATE_URLS`。
- webhook 请求体限制 2MB，签名请求的时间窗默认 10 分钟（`LARK_EVENT_MAX_AGE_SEC`），事件 id/message id 做 TTL 去重；超过 `LARK_INBOUND_MAX_AGE_SEC` 的消息事件直接忽略。

---

## 故障排查

| 现象 | 排查 |
| --- | --- |
| 飞书后台提示回调失败 | 检查公网 URL、`/webhook` 路径、服务是否监听 `0.0.0.0:3227`；`curl /healthz` |
| 签名校验失败 | 确认 `LARK_ENCRYPT_KEY` 与后台一致；必须用**未经改写的原始 body** 验签；检查服务器时钟 |
| challenge 不通过 | 未配 Encrypt Key 时检查 `LARK_VERIFICATION_TOKEN`；配置后服务会自动解密 |
| 群里 @ 了没反应 | 事件订阅是否包含 `im.message.receive_v1`；`LARK_GROUP_MODE`；是否只订阅了 @ 消息权限 |
| 发送报 99992402 | 不要用 `receive_id_type=thread_id`；本模板的 `sendToThread` 已经改为 anchor reply |
| 看不到历史 | 检查 `im:message:readonly` / `im:message.group_msg` 权限；群聊全量历史是敏感权限 |
| 图片模型看不到 | `PI_INPUT` 是否包含 `image`；模型是否支持视觉；图片是否超过 `LARK_MAX_IMAGE_BYTES`；工具输出里的 `path` 是否已生成（生成失败看 `LOG_LEVEL=debug`） |
| 回复重复 | 检查模型是否在调用 `lark_send_message` 后又输出最终文本；系统提示已要求工具发送后不要再重复，必要时在 `LARK_SYSTEM_PROMPT_EXTRA` 里强调 |
| 流式没有预览 | `LARK_STREAMING=true`；需要 `im:message:update` 权限；回复太短（`LARK_STREAM_MIN_CHARS`）时不会提前发占位 |
| 链接没有预读 / `lark_read_url` 报无权访问 | 检查应用是否开通 `docx:document:readonly`、`sheets:spreadsheet:readonly`、`bitable:app:readonly`、`drive:drive:readonly`、`wiki:node:read` 等权限；飞书文档还要把机器人应用加为协作者 |
| 普通网页读取失败 | 目标站点可能需要 JavaScript、登录或反爬；检查 `LARK_LINK_TIMEOUT_MS`，以及是否误把内网地址当成网页（默认被 `LARK_LINK_ALLOW_PRIVATE_URLS` 拦截） |
| 网页首页端内没有自动登录 | 确认是在飞书客户端内打开；飞书后台「网页应用」主页地址是否为 `https://<域名>/`；应用是否已创建并发布新版本 |
| 浏览器登录提示 `redirect_uri` 不匹配 | 后台「重定向 URL」是否逐字符包含 `https://<域名>/` 和 `https://<域名>/auth/feishu/callback`（端口和结尾斜杠都算）；反向代理后设置 `LARK_PUBLIC_URL` |
| 网页登录状态重启后丢失 | 登录会话保存在进程内存，重启即失效；重新打开首页会自动重新登录 |

---

## License

内部项目模板，未附带开源许可证；按团队内部约定使用。
