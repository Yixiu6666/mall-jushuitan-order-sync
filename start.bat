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

REM 定位 Node：优先用项目内置的 runtime\win-x64\node.exe
set "NODE_BIN="
if exist "%~dp0runtime\win-x64\node.exe" set "NODE_BIN=%~dp0runtime\win-x64\node.exe"

if defined NODE_BIN (
  echo 使用预置 Node 运行时：runtime\win-x64\node.exe
) else (
  where node >nul 2>&1
  if errorlevel 1 (
    echo 未找到预置 Node 运行时，系统 PATH 里也没有 node。
    echo 请重新解压部署包或重新克隆完整项目。
    echo 技术说明：本工具需要 Node.js ^>= 22.5，使用了内置 node:sqlite。
    pause
    exit /b 1
  )
  for /f "delims=" %%i in ('where node') do if not defined NODE_BIN set "NODE_BIN=%%i"
  echo 未找到预置运行时，使用系统 Node：
  "%NODE_BIN%" -v
)

REM 启动前自检
"%NODE_BIN%" scripts\preflight.js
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
"%NODE_BIN%" server\index.js
echo.
echo 服务已退出。按任意键关闭。
pause
