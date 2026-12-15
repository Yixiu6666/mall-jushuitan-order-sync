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

# 定位 Node：优先用项目内置的 runtime/<platform>/node，彻底摆脱对系统 PATH 的依赖。
# 一休的机器上 /usr/local/bin/node 是 v20、/opt/homebrew/bin/node 是 v22，
# PATH 顺序不同结果就不同——预置运行时就是为了让这件事不再依赖环境。
PLATFORM="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  arm64|aarch64) ARCH_KEY="arm64" ;;
  x86_64|amd64) ARCH_KEY="x64" ;;
  *) ARCH_KEY="$ARCH" ;;
esac
if [ "$PLATFORM" = "darwin" ]; then
  RUNTIME_KEY="darwin-$ARCH_KEY"
elif [ "$PLATFORM" = "linux" ]; then
  RUNTIME_KEY="linux-$ARCH_KEY"
else
  RUNTIME_KEY=""
fi

NODE_BIN="${NODE_BIN:-}"
if [ -z "$NODE_BIN" ] && [ -n "$RUNTIME_KEY" ] && [ -x "$SCRIPT_DIR/runtime/$RUNTIME_KEY/node" ]; then
  NODE_BIN="$SCRIPT_DIR/runtime/$RUNTIME_KEY/node"
  echo "使用预置 Node 运行时：runtime/$RUNTIME_KEY/node"
fi

if [ -z "$NODE_BIN" ]; then
  # 预置运行时缺失（如 Linux ARM 等未覆盖的平台），回退系统 PATH
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  elif [ -x "/opt/homebrew/bin/node" ]; then
    NODE_BIN="/opt/homebrew/bin/node"
  elif [ -x "/usr/local/bin/node" ]; then
    NODE_BIN="/usr/local/bin/node"
  else
    echo "未找到预置 Node 运行时，系统 PATH 里也没有 node。"
    echo "请重新解压部署包或重新克隆完整项目（预置运行时随项目一起分发）。"
    exit 1
  fi
  echo "未找到预置运行时，使用系统 Node $("$NODE_BIN" -v 2>/dev/null || echo '未知版本')"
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
