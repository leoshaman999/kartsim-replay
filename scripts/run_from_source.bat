@echo off
setlocal
cd /d "%~dp0.."
where uv >nul 2>&1
if errorlevel 1 (
    echo [ERROR] uv not found on PATH.
    echo Install uv first:
    echo   powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
    pause
    exit /b 1
)
if not exist "dist-kartsim\index.html" node studio\build-replay.mjs
uv run --locked --no-dev python app\standalone_app.py %*
set "EXIT_CODE=%ERRORLEVEL%"
pause
exit /b %EXIT_CODE%
