@echo off
chcp 65001 >nul
node "%~dp0td.mjs" %*
exit /b %errorlevel%

