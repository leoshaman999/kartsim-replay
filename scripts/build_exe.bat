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
echo Building KartSimReplayStudio.exe from source...
uv run --locked --group dev python app\build_standalone.py %*
set "EXIT_CODE=%ERRORLEVEL%"
pause
exit /b %EXIT_CODE%
