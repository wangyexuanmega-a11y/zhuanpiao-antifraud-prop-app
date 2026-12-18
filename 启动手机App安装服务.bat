@echo off
chcp 65001 >nul
title 《转票》反诈拍摄道具手机 App 安装服务
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [提示] 未检测到 Node.js 环境，请先安装 Node.js 或直接双击桌面单文件 HTML 预览。
  echo.
  pause
  exit /b 1
)

node "%~dp0serve.js"
if errorlevel 1 (
  echo.
  echo [提示] 服务异常退出，请查看上方日志信息。
  pause
)
