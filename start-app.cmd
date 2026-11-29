@echo off
rem Almostafa System launcher - double-click to start (no PowerShell script policy involved).
cd /d "%~dp0"

if not exist "node_modules\electron\dist\electron.exe" (
  echo Installing dependencies, please wait...
  call npm.cmd install || goto :error
  call node node_modules\electron\install.js || goto :error
)

if not exist "out\main\index.js" (
  echo Building the application...
  call npm.cmd run build || goto :error
)

start "" "node_modules\electron\dist\electron.exe" .
exit /b 0

:error
echo.
echo Something went wrong. See the messages above.
pause
exit /b 1
