#!/usr/bin/env bash
#
# 一键启动（macOS / Linux）。
#
# 设计要点：
# - 可在任意 cwd 下执行：用脚本自身位置定位项目根
# - 启动前自检 Node 版本与数据目录，不满足给明确提示
# - 自动打开浏览器，可用 SYNC_OPEN_BROWSER=0 禁用（CI/测试用）
#
set -euo pipefail

# 定位项目根（本脚本所在目录）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# 找 node：优先 PATH，其次常见安装位置（同事可能用 nvm/fnm 装的）
NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  elif [ -x "/usr/local/bin/node" ]; then
    NODE_BIN="/usr/local/bin/node"
  elif [ -x "/opt/homebrew/bin/node" ]; then
    NODE_BIN="/opt/homebrew/bin/node"
  else
    echo "未找到 node 命令。"
    echo "本工具需要 Node.js >= 22.5，请安装后重试：https://nodejs.org/zh-cn/download"
    exit 1
  fi
fi

# 启动前自检（版本、数据目录可写）
if ! "$NODE_BIN" scripts/preflight.js; then
  exit 1
fi

PORT="${PORT:-8787}"
HOST="${SYNC_HOST:-127.0.0.1}"
URL="http://${HOST}:${PORT}/"
# 0.0.0.0 只是监听地址，浏览器要打开本机回环地址
if [ "$HOST" = "0.0.0.0" ]; then
  URL="http://127.0.0.1:${PORT}/"
fi

echo ""
echo "正在启动服务：${URL}"
echo "按 Ctrl+C 停止。"
echo ""

# 自动打开浏览器（默认开启；SYNC_OPEN_BROWSER=0 可禁用）
OPEN_BROWSER="${SYNC_OPEN_BROWSER:-1}"
if [ "$OPEN_BROWSER" != "0" ]; then
  (
    sleep 2
    if command -v open >/dev/null 2>&1; then
      open "$URL" >/dev/null 2>&1 || true
    elif command -v xdg-open >/dev/null 2>&1; then
      xdg-open "$URL" >/dev/null 2>&1 || true
    fi
  ) &
fi

exec "$NODE_BIN" server/index.js
