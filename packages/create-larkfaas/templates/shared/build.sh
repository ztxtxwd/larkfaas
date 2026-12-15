#!/bin/sh
# 构建脚本：安装依赖，用 larkfaas build 打成 CJS 单文件，再删掉 node_modules。
set -e
echo "Running user defined build script"
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR"

rm -rf node_modules
npm install --no-package-lock --no-audit --no-fund --engine-strict=false --omit=dev

./node_modules/.bin/larkfaas build
rm -rf node_modules

# 平台若传入制品输出目录，把运行所需文件复制过去；否则原地保留。
if [ -n "${1}" ]; then
  mkdir -p "${1}"
  cp -r dist run.sh package.json "${1}/"
fi
