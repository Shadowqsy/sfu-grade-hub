@echo off
rem Double-click on Windows to start SFU Grade Hub.
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"

if not exist "run.py" (
  echo run.py is missing. Unzip the whole download first: right-click the zip, then "Extract All".
  pause
  exit /b 1
)

set "PY="
set "PY_IS_BATCH="
call :probe_path ".venv\Scripts\python.exe"
rem .uv holds the Python this script may have downloaded on an earlier run.
for /d %%D in (".uv\python\cpython-*") do call :probe_path "%%~D\python.exe"
call :probe py -3
call :probe python
call :probe python3
if defined PY goto run

set "ANSWER=Y"
set /p "ANSWER=Python 3.10+ was not found. Download a self-contained Python 3.12 into this folder automatically via uv? [Y/n] "
if /i "%ANSWER:~0,1%"=="N" goto manual

rem Puts uv and Python 3.12 inside this folder. No admin rights, nothing else on the system changes.
set "UV_UNMANAGED_INSTALL=%CD%\.uv"
set "UV_PYTHON_INSTALL_DIR=%CD%\.uv\python"
set "UV_CACHE_DIR=%CD%\.uv\cache"
set "UV_PYTHON_PREFERENCE=only-managed"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; irm https://astral.sh/uv/0.14.0/install.ps1 | iex"
if not exist ".uv\uv.exe" goto failed
if exist ".venv" rmdir /s /q ".venv"
".uv\uv.exe" venv --seed --python 3.12 ".venv"
call :probe_path ".venv\Scripts\python.exe"
if not defined PY goto failed

:run
rem Only use "call" for .bat/.cmd shims (e.g. pyenv-win); invoking .exe directly avoids double-expanding %*.
if defined PY_IS_BATCH goto run_batch
%PY% "run.py" %*
goto run_done
:run_batch
call %PY% "run.py" %*
:run_done
set "STATUS=%ERRORLEVEL%"
if not "%STATUS%"=="0" if not "%STATUS%"=="130" pause
exit /b %STATUS%

:failed
echo.
echo The download did not finish. Check your internet connection and try again, or:
:manual
echo.
echo Install Python, then open this file again:
echo   winget install Python.Python.3.12
echo   or https://www.python.org/downloads/
pause
exit /b 1

rem Each probe runs the candidate, so the fake Microsoft Store "python" and old versions are rejected.
rem "call" is needed in :probe because some tools (pyenv-win) install python as a .bat file.
:probe_path
if defined PY exit /b 0
if not exist "%~1" exit /b 0
"%~1" -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>nul || exit /b 0
set PY="%~1"
set "PY_IS_BATCH="
exit /b 0

:probe
if defined PY exit /b 0
call %* -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>nul || exit /b 0
set PY=%*
set "PY_IS_BATCH="
for /f "delims=" %%P in ('where "%~1" 2^>nul') do (
  if /i "%%~xP"==".bat" (set "PY_IS_BATCH=1" & exit /b 0)
  if /i "%%~xP"==".cmd" (set "PY_IS_BATCH=1" & exit /b 0)
  if /i "%%~xP"==".exe" exit /b 0
  if /i "%%~xP"==".com" exit /b 0
)
exit /b 0
