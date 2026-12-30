@echo off
chcp 65001 >nul
node "%~dp0td.mjs" connect %*
pause

