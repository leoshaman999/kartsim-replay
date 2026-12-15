@echo off
setlocal
cd /d "%~dp0.."
echo Building KartSimReplayStudio.exe from source...
python app\build_standalone.py %*
pause
