#!/usr/bin/env bash
# macOS 双击启动入口：Finder 里双击本文件即可，会自动打开「终端」窗口运行。
# 关闭终端窗口或按 Ctrl+C 即停止服务。
DIR="$(cd "$(dirname "$0")" && pwd)"
exec bash "$DIR/start.sh"
