@echo off
setlocal
set "ROOT=%~dp0.."
set "PY=%LOCALAPPDATA%\Programs\Python\Python314\python.exe"
if not exist "%PY%" set "PY=python"
cd /d "%ROOT%"
if not exist "data\config.json" "%PY%" -m doubao_gw.cli init
if not exist ".env" "%PY%" -m doubao_gw.identity --from-replay --save
"%PY%" -m doubao_gw.gateway %*
endlocal
