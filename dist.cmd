@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dist.ps1" %*
exit /b %errorlevel%
