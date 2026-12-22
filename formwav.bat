@echo off
cd /d "%~dp0"
if /i "%~1"=="mcp" goto mcp
if /i "%~1 %~2"=="run mcp" goto mcp
start "formwav engine" cmd /k backend\boot_backend.bat
start "formwav interface" cmd /k frontend\boot_frontend.bat
echo formwav interface http://localhost:3060 and engine http://127.0.0.1:8060
exit /b 0

:mcp
if not defined FORMWAV_PORT set "FORMWAV_PORT=8060"
if not defined FORMWAV_ENGINE set "FORMWAV_ENGINE=http://127.0.0.1:%FORMWAV_PORT%"
set "FORMWAV_PYTHON=backend\venv\Scripts\python.exe"
if not exist "%FORMWAV_PYTHON%" set "FORMWAV_PYTHON=python"
"%FORMWAV_PYTHON%" backend\desktop_entry.py %*
exit /b %errorlevel%
