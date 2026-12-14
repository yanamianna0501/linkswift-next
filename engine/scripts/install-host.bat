@echo off
setlocal DisableDelayedExpansion
set "INSTALLER=%~dp0engine\scripts\install-host.ps1"
set "HOST_BINARY=%~dp0engine\bin\linkswift-host.exe"
if exist "%INSTALLER%" goto check_files
set "INSTALLER=%~dp0install-host.ps1"
set "HOST_BINARY=%~dp0..\bin\linkswift-host.exe"

:check_files
if not exist "%INSTALLER%" goto missing_files
if not exist "%HOST_BINARY%" goto missing_files
if not "%~1"=="" goto command_line
set "LINKSWIFT_EXTENSION_ID="
set /p "LINKSWIFT_EXTENSION_ID=Paste your 32-letter LinkSwift extension ID: "
if not defined LINKSWIFT_EXTENSION_ID goto missing_id

setlocal EnableDelayedExpansion
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "!INSTALLER!" -ExtensionId "!LINKSWIFT_EXTENSION_ID!"
goto check_result

:command_line
rem Usage: install-host.bat extension-id [-Browsers chrome,edge] [-ReplaceOrigins]
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%INSTALLER%" %*

:check_result
if errorlevel 1 goto registration_failed
echo.
echo LinkSwift engine registered. Click Recheck connection in the extension.
pause
exit /b 0

:missing_files
echo LinkSwift engine files are missing. Extract the complete Windows release bundle.
goto failed

:missing_id
echo An extension ID is required. Copy it from the browser's extensions page.
goto failed

:registration_failed
echo LinkSwift registration failed. Check the PowerShell error above.

:failed
pause
exit /b 1
