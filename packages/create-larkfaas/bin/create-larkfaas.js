#!/usr/bin/env node
/**
 * create-larkfaas：生成一个依赖 larkfaas 的工程。
 *
 *   npm create larkfaas@latest my-bot
 *   npx create-larkfaas my-bot --template web
 */
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATES = ['basic', 'web'];
const DEFAULT_TEMPLATE = 'basic';

const USAGE = `create-larkfaas — 创建依赖 larkfaas 的飞书工程

用法：
  npm create larkfaas@latest <目录> [选项]
  npx create-larkfaas <目录> [选项]

选项：
  -t, --template <basic|web>  模板类型，默认 basic
                              basic：对话机器人 + 内置登录首页
                              web：在 basic 基础上增加自定义页面/API 示例
      --larkfaas <spec>       package.json 里的 larkfaas 依赖版本，默认 ^<当前脚手架版本>
      --force                 目标目录非空时也继续写入（覆盖同名文件）
  -h, --help                  显示帮助
  -v, --version               显示版本

示例：
  npm create larkfaas@latest my-bot
  npm create larkfaas@latest my-web-bot -- --template web
  npx create-larkfaas my-bot --larkfaas file:/path/to/larkfaas
`;

function parseArgs(argv) {
  let target;
  let template = DEFAULT_TEMPLATE;
  let larkfaasSpec;
  let force = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    if (arg === '--version' || arg === '-v') {
      process.stdout.write(`${readOwnVersion()}\n`);
      process.exit(0);
    }
    if (arg === '--template' || arg === '-t') {
      template = argv[++i];
      if (!template) throw new Error(`${arg} 需要 basic 或 web`);
    } else if (arg.startsWith('--template=')) {
      template = arg.slice('--template='.length);
    } else if (arg === '--larkfaas') {
      larkfaasSpec = argv[++i];
      if (!larkfaasSpec) throw new Error('--larkfaas 需要一个依赖版本/路径');
    } else if (arg.startsWith('--larkfaas=')) {
      larkfaasSpec = arg.slice('--larkfaas='.length);
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--') {
      continue;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项：${arg}`);
    } else if (target) {
      throw new Error(`多余的参数：${arg}`);
    } else {
      target = arg;
    }
  }

  if (!TEMPLATES.includes(template)) {
    throw new Error(`未知模板：${template}（可选：${TEMPLATES.join(' / ')}）`);
  }
  return { target, template, larkfaasSpec, force };
}

async function readOwnVersion() {
  try {
    const raw = await readFile(path.join(PACKAGE_ROOT, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed.version === 'string' ? parsed.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function packageNameFor(dirName) {
  const normalized = path
    .basename(path.resolve(dirName))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || 'larkfaas-app';
}

async function directoryHasEntries(dir) {
  try {
    const entries = await readdir(dir);
    return entries.length > 0;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function copyTemplate(sourceDir, targetDir, vars) {
  await mkdir(targetDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    // npm 发布时会忽略 .gitignore，所以模板里叫 gitignore，生成后还原成 .gitignore。
    const outputName = entry.name === 'gitignore' ? '.gitignore' : entry.name;
    const target = path.join(targetDir, outputName);
    if (entry.isDirectory()) {
      await copyTemplate(source, target, vars);
      continue;
    }
    let content = await readFile(source, 'utf8');
    content = content.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (match, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
    );
    await writeFile(target, content, 'utf8');
    if (entry.name.endsWith('.sh')) {
      await chmod(target, 0o755);
    }
  }
}

async function promptTarget() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return 'larkfaas-app';
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('项目目录名 (larkfaas-app): ')).trim();
    return answer || 'larkfaas-app';
  } finally {
    rl.close();
  }
}

async function placeholdersFor(args) {
  const version = await readOwnVersion();
  const targetAbs = path.resolve(process.cwd(), args.target);
  const name = packageNameFor(args.target);
  return {
    targetAbs,
    vars: {
      name,
      appName: name,
      larkfaasSpec: args.larkfaasSpec ?? `^${version}`,
      larkfaasVersion: version,
    },
  };
}

async function main() {
  let args = parseArgs(process.argv.slice(2));
  if (!args.target) {
    args = { ...args, target: await promptTarget() };
  }
  const { targetAbs, vars } = await placeholdersFor(args);

  if (!args.force && (await directoryHasEntries(targetAbs))) {
    throw new Error(`目标目录已存在且非空：${targetAbs}\n换一个目录，或加 --force 覆盖同名文件。`);
  }

  const sharedDir = path.join(PACKAGE_ROOT, 'templates', 'shared');
  const templateDir = path.join(PACKAGE_ROOT, 'templates', args.template);
  await copyTemplate(sharedDir, targetAbs, vars);
  await copyTemplate(templateDir, targetAbs, vars);

  const shownTarget = path.relative(process.cwd(), targetAbs) || '.';
  const cdTarget = shownTarget === '.' ? '' : `cd ${JSON.stringify(shownTarget)}\n`;
  process.stdout.write(
    `✓ 已创建 ${vars.name}（模板：${args.template}）\n\n` +
      `下一步：\n` +
      `  ${cdTarget}` +
      `  npm install\n` +
      `  cp .env.example .env   # 填写 LARK_APP_ID / LARK_APP_SECRET 和 PI_* 模型配置\n` +
      `  npm run dev\n\n` +
      `本地打开 http://127.0.0.1:3227/ 查看网页应用首页；\n` +
      `飞书事件订阅地址配置为 https://<域名>/webhook。\n`,
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`create-larkfaas: ${message}\n`);
  process.exit(1);
});
