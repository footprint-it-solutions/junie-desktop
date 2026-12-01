@echo off
setlocal
set "SOURCE=%~dp0win-unpacked"
set "TARGET=%LOCALAPPDATA%\Programs\Junie Desktop User"
set "SCRIPT=%~dp0install-windows.vbs"
if not exist "%SOURCE%\Junie Desktop.exe" (
  echo Application files are missing. Extract the entire Junie Desktop archive first.
  exit /b 1
)
if not exist "%TARGET%" mkdir "%TARGET%"
robocopy "%SOURCE%" "%TARGET%" /MIR /COPY:DAT /DCOPY:DAT /R:1 /W:1 >nul
if errorlevel 8 (
  echo Junie Desktop files could not be copied into your user profile.
  exit /b 1
)
if not exist "%TARGET%\resources\app.asar" (
  echo The app bundle is incomplete after copying.
  exit /b 1
)
cscript.exe //nologo "%SCRIPT%"
if errorlevel 1 (
  echo Junie Desktop could not be installed. Check that the archive is fully extracted.
  exit /b 1
)
if /I not "%JUNIE_DESKTOP_NO_LAUNCH%"=="1" start "" "%TARGET%\Junie Desktop.exe"
echo Junie Desktop was installed for this Windows user. No Administrator access was used.
