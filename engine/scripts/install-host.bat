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
rem Usage: install-host.bat [extension-id] [-Browsers chrome,edge] [-ReplaceOrigins] [-InPlace]
rem With no ID, let PowerShell scan the profiles and handle any prompts.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%INSTALLER%" %*

if errorlevel 1 goto registration_failed
echo.
echo LinkSwift engine registered. Click Check again in the extension.
pause
exit /b 0

:missing_files
echo LinkSwift engine files are missing. Extract the complete Windows release bundle.
goto failed

:registration_failed
echo LinkSwift registration failed. Check the PowerShell error above.

:failed
pause
exit /b 1
