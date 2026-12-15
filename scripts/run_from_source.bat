@echo off
setlocal
cd /d "%~dp0.."
if not exist "dist-kartsim\index.html" node studio\build-replay.mjs
python app\standalone_app.py %*
pause
