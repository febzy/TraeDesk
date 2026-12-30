@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo TRAE CLI - Real integration check, up to 2 model tasks in a temporary Git project.
node live-check.mjs --open
if errorlevel 1 pause

