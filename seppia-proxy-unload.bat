@echo off
setlocal EnableExtensions

rem ============================================================
rem  seppia-proxy-unload.bat - free VRAM by signalling the proxy.
rem
rem  POSTs the unload signal (POST /models/unload) to the proxy
rem  on port 8011. The proxy kills seppia.exe (child + name
rem  sweep), waits until the internal port stops answering, and
rem  answers once with {"status":"unloaded",...}. The grace
rem  window in seppia-proxy.json is 0 ms, so the next real
rem  request respawns the engine immediately.
rem
rem  Usage: double-click this file.
rem ============================================================

set "URL=http://127.0.0.1:8011/models/unload"

echo ================================================================
echo   seppia-proxy unload - POST %URL%
echo ================================================================

set "FAILED=0"
for /f "usebackq delims=" %%r in (`curl.exe -s -m 30 -X POST "%URL%"`) do (
    echo   proxy says: %%r
)
if errorlevel 1 set "FAILED=1"

echo.
if "%FAILED%"=="1" (
    echo   FAILED: proxy did not answer on 8011.
    echo   Is the proxy running? Start seppia-proxy-start.bat first.
) else (
    echo   UNLOADED - engine killed; next request respawns it.
)
echo ================================================================
pause
endlocal
if "%FAILED%"=="1" exit /b 1
exit /b 0
