@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 goto missing
node.exe -e "process.exit(Number(process.versions.node.split('.')[0])>=24?0:1)"
if errorlevel 1 goto missing
node.exe scripts\setup.mjs uninstall choose
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" echo 操作未完成，请根据上方提示检查环境。
if not defined SKILL_CENTER_NO_PAUSE pause
exit /b %RESULT%
:missing
echo 需要 Node.js 24 或更高版本。请从 https://nodejs.org/ 安装后重新打开。
if not defined SKILL_CENTER_NO_PAUSE pause
exit /b 1
