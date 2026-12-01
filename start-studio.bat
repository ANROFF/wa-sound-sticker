@echo off
cd /d "%~dp0"
echo ===================================================
echo  WA Sound Sticker Studio (Lokal - Non-Bot)
echo  URL: http://127.0.0.1:3456
echo ===================================================
start "" http://127.0.0.1:3456
node server.js
pause
