@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"
title 英语词汇积累本 - 本地学习助手

echo ========================================================
echo   英语词汇积累本 · 本地学习助手 正在启动...
echo ========================================================
echo.

REM 1. 检测可用的 Python 3 环境（避免误判微软商店占位命令）
set "PYTHON_CMD="
python -c "import sys; assert sys.version_info >= (3, 9)" >nul 2>&1
if not errorlevel 1 (
    set "PYTHON_CMD=python"
) else (
    py -3 -c "import sys; assert sys.version_info >= (3, 9)" >nul 2>&1
    if not errorlevel 1 (
        set "PYTHON_CMD=py -3"
    )
)

if "!PYTHON_CMD!"=="" (
    echo [错误] 未检测到可用的 Python 3 环境（需要 Python 3.9 及以上）。
    echo.
    echo 请先前往官网下载并安装 Python：https://www.python.org/downloads/
    echo 安装时请务必勾选底部选项：Add python.exe to PATH
    echo 安装完成后，重新双击本文件即可启动。
    echo.
    pause
    exit /b 1
)

REM 2. 首次运行时自动创建独立虚拟环境 .venv
if not exist ".venv\Scripts\python.exe" (
    echo [首次启动] 正在创建独立运行环境（.venv），请稍候...
    !PYTHON_CMD! -m venv .venv
    if errorlevel 1 (
        echo [错误] 创建虚拟环境失败，请检查磁盘空间或杀毒软件拦截情况。
        pause
        exit /b 1
    )
    echo [完成] 虚拟环境创建成功。
    echo.
)

REM 3. 检查并自动安装依赖包
".venv\Scripts\python.exe" -c "import flask, edge_tts" >nul 2>&1
if errorlevel 1 (
    echo [首次启动] 正在安装依赖（Flask、edge-tts），请稍候...
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt
    if errorlevel 1 (
        echo.
        echo [提示] 默认源安装失败，正在自动切换国内镜像源重试...
        ".venv\Scripts\python.exe" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
        if errorlevel 1 (
            echo.
            echo [错误] 依赖安装失败，请检查网络连接后重试。
            pause
            exit /b 1
        )
    )
    echo [完成] 依赖安装成功！
    echo.
)

REM 4. 启动本地服务并自动打开浏览器（关闭此窗口即退出程序）
echo 正在启动本地服务，稍后将自动打开默认浏览器...
echo.
".venv\Scripts\python.exe" app.py

if errorlevel 1 (
    echo.
    echo [提示] 程序异常退出，请查看上方报错信息。
    pause
)
endlocal
