import { build } from 'esbuild';
import { rm, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 运行环境是 Node 24 + 单文件：
 * - @earendil-works/pi-* 是 ESM-only，所以这里用 esbuild 把整个依赖树打成 CJS 单文件。
 * - 运行期不需要 node_modules，构建完可以整个删掉。
 */
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
// 默认构建仓库内入口（src/main.ts）；可用 BUILD_ENTRY 覆盖。
const entry = process.env.BUILD_ENTRY?.trim() || 'src/main.ts';
const outfile = path.resolve(
  root,
  process.env.BUILD_OUTFILE?.trim() || 'dist/server.cjs',
);
const sourcemap = process.env.SOURCE_MAP !== '0';

// 只清理本次要产出的文件，避免 template 和 example 的产物互相覆盖。
await rm(outfile, { force: true });
await rm(`${outfile}.map`, { force: true });
await mkdir(path.dirname(outfile), { recursive: true });

// 开发/测试用 fs 读取 WASM；打包时替换成内联字节的版本，dist 保持单文件。
const inlineWasmPlugin = {
  name: 'inline-wasm-bytes',
  setup(build) {
    build.onResolve({ filter: /(^|\/)wasm-assets\.js$/ }, () => ({
      path: path.resolve(root, 'src/utils/wasm-assets.bundle.ts'),
    }));
  },
};

await build({
  absWorkingDir: root,
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  plugins: [inlineWasmPlugin],
  loader: { '.wasm': 'binary' },
  outfile,
  sourcemap,
  minify: process.env.MINIFY === '1',
  legalComments: 'none',
  logLevel: 'info',
  // pi-ai 只在没用到的 OAuth / Bedrock 懒加载模块里读 import.meta.url。
  logOverride: { 'empty-import-meta': 'silent' },
});

const { size } = await stat(outfile);
console.log(`✓ ${path.relative(root, outfile)} ${(size / 1024 / 1024).toFixed(2)} MB`);
