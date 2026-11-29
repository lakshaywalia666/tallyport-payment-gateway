@echo off
setlocal
cd /d "%~dp0"
set "PORT=3001"
set "HOST=127.0.0.1"
set "PUBLIC_URL=http://127.0.0.1:3001"
set "DATA_DIR=%~dp0data\v2-local"
set "BACKUP_DIR=%~dp0backups\v2-local"
set "TALLYPORT_NODE=node.exe"
where node.exe >nul 2>&1
if errorlevel 1 if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" set "TALLYPORT_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
echo Tallyport sign-in: %PUBLIC_URL%/login
echo Keep this window open while using Tallyport. Press Ctrl+C to stop.
"%TALLYPORT_NODE%" server.mjs
if errorlevel 1 pause
