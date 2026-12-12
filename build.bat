@echo off
setlocal

cd /d "%~dp0"

set "PAUSE_ON_EXIT=1"
if /i "%~1"=="--no-pause" set "PAUSE_ON_EXIT=0"

echo ============================================
echo   Web Full Page Screenshot - Build
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js was not found.
    echo         Please install Node.js 20 or newer: https://nodejs.org/
    goto :fail
)

where npm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] npm was not found. Please check your Node.js installation.
    goto :fail
)

for /f "delims=" %%v in ('node -v') do echo Node.js %%v
for /f "delims=" %%v in ('npm -v') do echo npm     %%v
echo.

if not exist "node_modules" (
    echo [1/2] Installing dependencies ^(npm install^) ...
    call npm install
    if errorlevel 1 (
        echo [ERROR] Failed to install dependencies.
        goto :fail
    )
) else (
    echo [1/2] node_modules found, skipping install.
)
echo.

echo [2/2] Type checking and building ^(npm run build^) ...
call npm run build
if errorlevel 1 (
    echo [ERROR] Build failed. See the output above.
    goto :fail
)
echo.

echo ============================================
echo   Build succeeded!
echo   Output: %CD%\dist
echo ============================================
echo.
echo Load in Chrome:
echo   1. Open chrome://extensions
echo   2. Turn on Developer mode
echo   3. Click Load unpacked and select the dist folder
echo.

if "%PAUSE_ON_EXIT%"=="1" pause
exit /b 0

:fail
echo.
echo Build aborted.
if "%PAUSE_ON_EXIT%"=="1" pause
exit /b 1
