declare module '*.wasm' {
  const bytes: Uint8Array;
  export default bytes;
}

// tsconfig 的 lib 只有 ES2022，不含 WebAssembly 命名空间（运行期由 Node 提供）。
declare namespace WebAssembly {
  class Module {}
  function compile(bytes: ArrayBuffer | ArrayBufferView): Promise<Module>;
}
