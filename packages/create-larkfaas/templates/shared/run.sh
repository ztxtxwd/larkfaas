#!/bin/sh
# 启动脚本：最后一行必须是启动进程的命令，平台据此做进程检测。
# 服务监听 0.0.0.0:3227（PORT 可覆盖）。
# 飞书应用密钥、Encrypt Key、模型 API Key 都在平台环境变量中配置，不要写进仓库。
export NODE_ENV=production
node dist/server.cjs
