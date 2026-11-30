@echo off
chcp 65001 >nul
title 歌词校对台
cd /d "%~dp0"

if not exist "workenv\python.exe" (
  echo [错误] 找不到 workenv\python.exe，压缩包可能没解压完整。
  pause
  exit /b 1
)

set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

workenv\python.exe launch.py

if errorlevel 1 (
  echo.
  echo 程序异常退出了，把上面的报错截图发给维护的人。
  pause
)
