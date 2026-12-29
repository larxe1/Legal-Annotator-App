@echo off
setlocal
cd /d "%~dp0"
title Legal Annotator - Update This Computer
echo.
echo  Legal Annotator - download the latest version onto THIS computer
echo  ---------------------------------------------------------------
echo  (Normally you don't need this: the app updates itself from
echo   Settings ^> App Version ^& Updates ^> Install ^& restart.)
echo.
if exist "Legal Annotator.download" del /f /q "Legal Annotator.download" >nul 2>&1

echo [1/3] Downloading latest Legal Annotator from Google Drive (GitHub fallback)...
"%SystemRoot%\System32\curl.exe" -L --fail --show-error --ssl-no-revoke --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 600 -H "Cache-Control: no-cache" -H "Pragma: no-cache" -A "LegalAnnotatorDesktop-Updater" -o "Legal Annotator.download" "https://drive.usercontent.google.com/download?id=1IKtthfdq_s2-I3-6PR60msAre1oVko70&export=download&confirm=t"
if errorlevel 1 goto :try_github
call :verify_exe
if errorlevel 1 goto :try_github
echo  Downloaded verified executable from Google Drive.
goto :close_app

:try_github
echo  Google Drive download failed or returned an invalid file. Falling back to GitHub Releases...
if exist "Legal Annotator.download" del /f /q "Legal Annotator.download" >nul 2>&1
"%SystemRoot%\System32\curl.exe" -L --fail --show-error --ssl-no-revoke --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 600 -H "Cache-Control: no-cache" -H "Pragma: no-cache" -A "LegalAnnotatorDesktop-Updater" -o "Legal Annotator.download" "https://github.com/larxe1/Legal-Annotator-App/releases/latest/download/Legal-Annotator.exe"
if errorlevel 1 goto :fail
call :verify_exe
if errorlevel 1 goto :fail
echo  Downloaded verified executable from GitHub Releases.

:close_app
echo [2/3] Closing Legal Annotator (your notes are saved automatically)...
taskkill /IM "Legal Annotator.exe" >nul 2>&1
timeout /t 3 /nobreak >nul
taskkill /IM "Legal Annotator.exe" /F >nul 2>&1
timeout /t 1 /nobreak >nul

echo [3/3] Installing...
set "MOVE_TRIES=0"
:retry_move
move /Y "Legal Annotator.download" "Legal Annotator.exe" >nul 2>&1
if not errorlevel 1 goto :move_ok
set /a MOVE_TRIES+=1
if %MOVE_TRIES% GEQ 15 goto :fail
timeout /t 1 /nobreak >nul
goto :retry_move

:move_ok
echo.
echo  Done! Starting the updated Legal Annotator...
start "" "Legal Annotator.exe"
timeout /t 3 >nul
exit /b 0

:verify_exe
if not exist "Legal Annotator.download" exit /b 1
powershell -NoProfile -Command "$p='Legal Annotator.download'; $f=Get-Item -LiteralPath $p -ErrorAction Stop; if($f.Length -lt 10000000){exit 1}; $b=New-Object byte[] 2; $s=$f.OpenRead(); try{$n=$s.Read($b,0,2)}finally{$s.Dispose()}; if($n -ne 2 -or $b[0] -ne 0x4D -or $b[1] -ne 0x5A){exit 1}"
exit /b %errorlevel%

:fail
echo.
echo  The update could not be downloaded or installed from Google Drive or GitHub.
echo  Please check your internet connection, close Legal Annotator, and try again.
echo  You can also download the latest version manually from:
echo  Google Drive: https://drive.google.com/drive/folders/17OED0x8a5nmOBfgkW7gQklIR8xoZno6J
echo  GitHub:       https://github.com/larxe1/Legal-Annotator-App/releases/latest
if exist "Legal Annotator.download" del /f /q "Legal Annotator.download" >nul 2>&1
pause
exit /b 1
