@echo off
chcp 65001 >nul
title 打包 LyricsAlignTool
cd /d "%~dp0"

if not exist "workenv\python.exe" (
  echo [错误] 找不到 workenv\python.exe，先运行 scripts\setup_env.ps1 还原环境。
  pause
  exit /b 1
)

set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

workenv\python.exe scripts\package.py %*
if errorlevel 1 (
  echo.
  echo 打包失败，看上面的提示。
  pause
  exit /b 1
)

echo.
pause
