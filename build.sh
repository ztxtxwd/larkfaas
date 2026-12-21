#!/bin/sh
# 构建脚本。
# 平台默认的 `npm install --production` 不会装 esbuild，而 @earendil-works/pi-*
# 是 ESM-only，必须用 esbuild 打成 CJS 单文件。这里在隔离目录安装构建依赖，
# 构建完成后删掉 node_modules，运行期只依赖 dist/server.cjs。
set -e
echo "Running user defined build script"
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR"

DEPS_DIR="$SCRIPT_DIR/.build-deps"
rm -rf "$DEPS_DIR" && mkdir -p "$DEPS_DIR"
echo '{"private":true}' > "$DEPS_DIR/package.json"
(
  cd "$DEPS_DIR"
  npm install --no-package-lock --no-audit --no-fund \
    @earendil-works/pi-agent-core@1.10.0 \
    @earendil-works/pi-ai@1.10.0 \
    hono@5.0.4 \
    @hono/node-server@2.1.13 \
    @jsquash/jpeg@1.6.0 \
    @jsquash/png@3.1.1 \
    jpeg-js@0.4.4 \
    echarts@6.1.0 \
    @resvg/resvg-wasm@2.6.2 \
    esbuild@0.28.2
)
rm -rf node_modules
mv "$DEPS_DIR/node_modules" node_modules
rm -rf "$DEPS_DIR"

node scripts/build.mjs
rm -rf node_modules

# 平台若传入制品输出目录，把运行所需文件复制过去；否则原地保留。
if [ -n "${1}" ]; then
  mkdir -p "${1}"
  cp -r dist run.sh package.json "${1}/"
fi
