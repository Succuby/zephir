@echo off
rem Run Zephir from source (for developers). Normal users: run Zephir-Setup.exe instead.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 22+ is required: https://nodejs.org & pause & exit /b 1)
if not exist node_modules (call npm ci --omit=dev || (pause & exit /b 1))
start "" http://127.0.0.1:18841/
node server/index.js
pause
