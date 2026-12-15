/**
 * Node 20.19 兼容垫片：部分依赖在源码里使用了 Node 22 才有的小工具。
 * 在模块求值时安装；后续用户工程用 esbuild 打包时也会再次注入同名 banner。
 */
const promiseWithResolvers = Promise as unknown as {
  withResolvers?: <T>() => {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
};
if (typeof promiseWithResolvers.withResolvers !== 'function') {
  promiseWithResolvers.withResolvers = function withResolvers<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

const arrayProto = Array.prototype as unknown as {
  toSorted?: (compareFn?: (a: unknown, b: unknown) => number) => unknown[];
  toReversed?: () => unknown[];
};
if (typeof arrayProto.toSorted !== 'function') {
  Object.defineProperty(arrayProto, 'toSorted', {
    configurable: true,
    writable: true,
    value: function toSorted(compareFn?: (a: unknown, b: unknown) => number) {
      return this.slice().sort(compareFn);
    },
  });
}
if (typeof arrayProto.toReversed !== 'function') {
  Object.defineProperty(arrayProto, 'toReversed', {
    configurable: true,
    writable: true,
    value: function toReversed() {
      return this.slice().reverse();
    },
  });
}

const objectCtor = Object as unknown as {
  groupBy?: <T>(items: Iterable<T>, keyFn: (item: T) => PropertyKey) => Record<PropertyKey, T[]>;
};
if (typeof objectCtor.groupBy !== 'function') {
  objectCtor.groupBy = function groupBy<T>(
    items: Iterable<T>,
    keyFn: (item: T) => PropertyKey,
  ): Record<PropertyKey, T[]> {
    const out: Record<PropertyKey, T[]> = Object.create(null);
    for (const item of items) {
      const key = keyFn(item);
      (out[key] || (out[key] = [])).push(item);
    }
    return out;
  };
}
