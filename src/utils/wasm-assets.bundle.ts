/**
 * 打包专用：esbuild 的 `.wasm` binary loader 把 WASM 字节内联进单文件。
 * `scripts/build.mjs` 在构建时把对 `./wasm-assets.js` 的引用替换成本模块。
 */
import jpegDecodeWasmBytes from '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm';
// 同名目录下的 `squoosh_png_bg.wasm.d.ts` 描述的是 wasm-bindgen 导出，不是字节加载，
// 与 esbuild binary loader 的默认导出不一致；这里显式忽略类型。
// @ts-expect-error -- esbuild 的 .wasm binary loader 提供默认导出 Uint8Array
import pngWasmBytes from '@jsquash/png/codec/pkg/squoosh_png_bg.wasm';

export const jpegDecodeWasm = jpegDecodeWasmBytes;
export const pngWasm = pngWasmBytes;
