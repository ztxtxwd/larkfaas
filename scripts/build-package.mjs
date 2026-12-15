import { build } from 'esbuild';
import { chmod, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

/**
 * 构建 larkfaas npm 包产物：
 * - dist/index.js：ESM 单文件（依赖和 WASM 都已内联），供用户工程 import
 * - dist/index.d.ts 等：TypeScript 类型声明
 * - dist/cli.js：larkfaas build 命令（external: esbuild）
 *
 * 这与 scripts/build.mjs 不同：后者把某个应用入口打成可部署的 CJS 单文件。
 */
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const srcDir = path.join(root, 'src');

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

const inlineWasmPlugin = {
  name: 'inline-wasm-bytes',
  setup(b) {
    b.onResolve({ filter: /(^|\/)wasm-assets\.js$/ }, () => ({
      path: path.join(srcDir, 'utils/wasm-assets.bundle.ts'),
    }));
  },
};

async function cleanPackageArtifacts() {
  const distDir = path.join(root, 'dist');
  await mkdir(distDir, { recursive: true });
  await rm(path.join(distDir, 'index.js'), { force: true });
  await rm(path.join(distDir, 'index.js.map'), { force: true });
  await rm(path.join(distDir, 'cli.js'), { force: true });
  await rm(path.join(distDir, 'cli.js.map'), { force: true });
  async function removeDeclarations(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await removeDeclarations(full);
      } else if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.ts.map')) {
        await rm(full, { force: true });
      }
    }
  }
  await removeDeclarations(distDir);
}

await cleanPackageArtifacts();

// 1. 库入口：ESM 单文件，所有依赖和 WASM 内联。
await build({
  absWorkingDir: root,
  entryPoints: [path.join(srcDir, 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  plugins: [inlineWasmPlugin],
  loader: { '.wasm': 'binary' },
  outfile: path.join(root, 'dist/index.js'),
  sourcemap: false,
  legalComments: 'none',
  banner: { js: NODE20_SHIMS },
  logLevel: 'info',
  logOverride: { 'empty-import-meta': 'silent' },
});

// 2. CLI：作为独立命令，esbuild 作为运行时依赖保持 external。
await build({
  absWorkingDir: root,
  entryPoints: [path.join(srcDir, 'cli.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['esbuild'],
  outfile: path.join(root, 'dist/cli.js'),
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
});
await chmod(path.join(root, 'dist/cli.js'), 0o755);

// 3. 类型声明。
const tsc = path.join(root, 'node_modules/typescript/bin/tsc');
const result = spawnSync(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.build.json')], {
  cwd: root,
  stdio: 'inherit',
});
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

for (const file of ['dist/index.js', 'dist/cli.js']) {
  const { size } = await stat(path.join(root, file));
  console.log(`✓ ${file} ${(size / 1024 / 1024).toFixed(2)} MB`);
}
