@echo off
setlocal
cscript.exe //nologo "%~dp0uninstall-windows.vbs"
if errorlevel 1 (
  echo Junie Desktop could not be removed.
  pause
  exit /b 1
)
echo Junie Desktop was removed for this Windows user. Session history and preferences were kept.
pause
