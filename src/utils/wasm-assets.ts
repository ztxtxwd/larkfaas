import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/**
 * WASM 编解码器的字节来源（Node / tsx / 测试环境）。
 *
 * 直接用 `import x from '...wasm'` 在 tsx 下无法运行，所以开发期从 node_modules
 * 按路径读取；`scripts/build.mjs` 打包时会把对 `./wasm-assets.js` 的引用替换成
 * `wasm-assets.bundle.ts`，由 esbuild 的 binary loader 把字节内联进单文件。
 */
const requireFromHere = createRequire(import.meta.url);

function readWasm(specifier: string): Uint8Array {
  return new Uint8Array(readFileSync(requireFromHere.resolve(specifier)));
}

export const jpegDecodeWasm = readWasm('@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm');
export const pngWasm = readWasm('@jsquash/png/codec/pkg/squoosh_png_bg.wasm');
