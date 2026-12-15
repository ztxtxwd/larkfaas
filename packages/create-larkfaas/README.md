# create-larkfaas

[larkfaas](../) 的官方脚手架：生成一个依赖 `larkfaas` 的飞书机器人 / 飞书网页应用工程，自带本地开发、构建和部署配置。

## 用法

```bash
npm create larkfaas@latest my-bot
```

或者不通过 `npm create`：

```bash
npx create-larkfaas my-bot
```

选择模板：

```bash
# 默认 basic：对话机器人 + 内置飞书网页登录首页
npm create larkfaas@latest my-bot

# web：额外提供 src/web.ts，演示自定义页面和 API
npm create larkfaas@latest my-bot -- --template web
```

可选参数：

| 参数 | 说明 |
| --- | --- |
| `-t, --template <basic\|web>` | 模板类型，默认 `basic` |
| `--larkfaas <spec>` | 写入 `package.json` 的 `larkfaas` 依赖版本；默认 `^<脚手架版本>`，本地开发可传 `file:/path/to/larkfaas` |
| `--force` | 目标目录非空时也继续覆盖同名文件 |

## 生成后的工程

```bash
cd my-bot
npm install
cp .env.example .env   # 填 LARK_APP_ID / LARK_APP_SECRET / PI_*
npm run dev
```

生成内容包含：

- `src/main.ts`：调用 `runLarkBot()` 的入口；
- `src/prompt.ts`：机器人角色设定；
- `src/web.ts`（`web` 模板）：`configureWeb` 自定义页面/API 示例；
- `package.json`：依赖 `larkfaas`，提供 `dev` / `build` / `start` / `typecheck`；
- `build.sh`、`run.sh`、`.faas/config`：构建、启动与函数配置；
- `.env.example`、`README.md`。

构建时使用 `larkfaas build`（由 `larkfaas` 包提供的 CLI），把入口与 `larkfaas` 打成可部署的 CJS 单文件。
