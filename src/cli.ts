#!/usr/bin/env node
/**
 * larkfaas 命令行：把「依赖 larkfaas 的用户工程」打成可直接运行的 CJS 单文件。
 *
 * 用法：
 *   larkfaas build [entry] [--outfile dist/server.cjs] [--minify] [--no-sourcemap]
 *
 * 也读取旧的构建环境变量：BUILD_ENTRY / BUILD_OUTFILE / SOURCE_MAP / MINIFY。
 */
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

// 依赖里可能用到 Node 22 才有的小工具；补一层无副作用的 shim，
// 保证在 Node 20.19 上也能跑。
const NODE20_SHIMS = `
if (typeof Promise.withResolvers !== 'function') {
  Promise.withResolvers = function () {
    var resolve, reject;
    var promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
    return { promise: promise, resolve: resolve, reject: reject };
  };
}
if (typeof Array.prototype.toSorted !== 'function') {
  Object.defineProperty(Array.prototype, 'toSorted', {
    configurable: true, writable: true,
    value: function (compareFn) { return this.slice().sort(compareFn); }
  });
}
if (typeof Array.prototype.toReversed !== 'function') {
  Object.defineProperty(Array.prototype, 'toReversed', {
    configurable: true, writable: true,
    value: function () { return this.slice().reverse(); }
  });
}
if (typeof Object.groupBy !== 'function') {
  Object.groupBy = function (items, keyFn) {
    var out = Object.create(null);
    for (var item of items) {
      var key = keyFn(item);
      (out[key] || (out[key] = [])).push(item);
    }
    return out;
  };
}
`;

const USAGE = `larkfaas — 飞书机器人 / 网页应用框架

用法：
  larkfaas build [entry] [--outfile <file>] [--minify] [--no-sourcemap]

说明：
  build  把入口文件（默认 src/main.ts）连同 larkfaas 依赖打成 CJS 单文件，
         默认输出 dist/server.cjs，供 Node 20 运行时直接执行。

环境变量（可选，优先级低于命令行参数）：
  BUILD_ENTRY       入口文件，默认 src/main.ts
  BUILD_OUTFILE     输出文件，默认 dist/server.cjs
  SOURCE_MAP=0      关闭 source map
  MINIFY=1          压缩输出
`;

interface BuildOptions {
  entry: string;
  outfile: string;
  sourcemap: boolean;
  minify: boolean;
}

function parseBuildArgs(args: string[], env: NodeJS.ProcessEnv): BuildOptions {
  let positionalEntry: string | undefined;
  let entryFlag: string | undefined;
  let outfileFlag: string | undefined;
  let sourcemapFlag: boolean | undefined;
  let minifyFlag: boolean | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    if (arg === '--entry' || arg === '-e') {
      entryFlag = args[++i];
      if (!entryFlag) throw new Error(`${arg} 需要一个文件路径`);
    } else if (arg.startsWith('--entry=')) {
      entryFlag = arg.slice('--entry='.length);
    } else if (arg === '--outfile' || arg === '-o') {
      outfileFlag = args[++i];
      if (!outfileFlag) throw new Error(`${arg} 需要一个文件路径`);
    } else if (arg.startsWith('--outfile=')) {
      outfileFlag = arg.slice('--outfile='.length);
    } else if (arg === '--minify') {
      minifyFlag = true;
    } else if (arg === '--no-sourcemap') {
      sourcemapFlag = false;
    } else if (arg === '--sourcemap') {
      sourcemapFlag = true;
    } else if (arg === '--') {
      positionalEntry = args[++i];
      if (!positionalEntry) throw new Error('-- 后面需要入口文件路径');
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}`);
    } else if (positionalEntry) {
      throw new Error(`多余的参数：${arg}`);
    } else {
      positionalEntry = arg;
    }
  }

  const entry = entryFlag ?? positionalEntry ?? env.BUILD_ENTRY?.trim() ?? 'src/main.ts';
  const outfile = outfileFlag ?? env.BUILD_OUTFILE?.trim() ?? 'dist/server.cjs';
  return {
    entry,
    outfile,
    sourcemap: sourcemapFlag ?? env.SOURCE_MAP !== '0',
    minify: minifyFlag ?? env.MINIFY === '1',
  };
}

function packageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function main(argv: string[]): Promise<void> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(USAGE);
    return;
  }
  if (argv[0] === '--version' || argv[0] === '-v') {
    process.stdout.write(`${packageVersion()}\n`);
    return;
  }
  if (argv[0] !== 'build') {
    throw new Error(`未知命令：${argv[0]}\n\n${USAGE}`);
  }

  const cwd = process.cwd();
  const options = parseBuildArgs(argv.slice(1), process.env);
  const entry = path.resolve(cwd, options.entry);
  const outfile = path.resolve(cwd, options.outfile);

  try {
    const info = await stat(entry);
    if (!info.isFile()) throw new Error('not a file');
  } catch {
    throw new Error(`找不到入口文件：${options.entry}（当前目录：${cwd}）`);
  }

  await build({
    absWorkingDir: cwd,
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    loader: { '.wasm': 'binary' },
    outfile,
    sourcemap: options.sourcemap,
    minify: options.minify,
    legalComments: 'none',
    banner: { js: NODE20_SHIMS },
    logLevel: 'info',
    // pi-ai 只在没用到的 OAuth / Bedrock 懒加载模块里读 import.meta.url。
    logOverride: { 'empty-import-meta': 'silent' },
  });

  const { size } = await stat(outfile);
  const relative = path.relative(cwd, outfile) || outfile;
  console.log(`✓ ${relative} ${(size / 1024 / 1024).toFixed(2)} MB`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`larkfaas: ${message}\n`);
  process.exit(1);
});
