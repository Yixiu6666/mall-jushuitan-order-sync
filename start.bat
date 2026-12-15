@echo off
REM 一键启动（Windows）。
REM
REM 设计要点：
REM - 可在任意 cwd 下双击执行：用脚本自身位置定位项目根
REM - 启动前自检 Node 版本与数据目录
REM - 自动打开浏览器，可用 SYNC_OPEN_BROWSER=0 禁用
REM
setlocal enabledelayedexpansion

cd /d "%~dp0"

REM 找 node
where node >nul 2>&1
if errorlevel 1 (
  echo 未找到 node 命令。
  echo 本工具需要 Node.js ^>= 22.5，请安装后重试：https://nodejs.org/zh-cn/download
  echo 安装后请重新打开命令行窗口再运行本脚本。
  pause
  exit /b 1
)

REM 启动前自检
node scripts\preflight.js
if errorlevel 1 (
  echo.
  echo 自检未通过，按任意键关闭。
  pause
  exit /b 1
)

if "%PORT%"=="" set PORT=8787
if "%SYNC_HOST%"=="" set SYNC_HOST=127.0.0.1
set URL=http://127.0.0.1:%PORT%/

echo.
echo 正在启动服务：%URL%
echo 关闭本窗口即停止服务。
echo.

REM 自动打开浏览器（默认开启；SYNC_OPEN_BROWSER=0 可禁用）
if "%SYNC_OPEN_BROWSER%"=="0" goto run
start "" "%URL%"

:run
node server\index.js
echo.
echo 服务已退出。按任意键关闭。
pause
