@echo off
rem Visible launcher: every setting lives in seppia-proxy.json.
rem This window is the proxy console - it shows startup, spawn/unload
rem events and one line per forwarded request. Closing it (or Ctrl+C)
rem stops the proxy and the engine it spawned.
rem A copy of the console output is appended to logs\proxy.log.
title seppia-proxy
cd /d "%~dp0"
node src\seppia-proxy.mjs --config seppia-proxy.json
echo.
echo [seppia-proxy stopped]
pause
