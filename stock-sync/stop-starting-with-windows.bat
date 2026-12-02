@echo off
rem Stops Alola Stock Sync starting with Windows. Right-click and choose "Run as administrator".
schtasks /delete /tn "Alola Stock Sync" /f
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v AlolaStockSync /f >nul 2>&1
taskkill /im AlolaStockSync.exe /f >nul 2>&1
echo Alola Stock Sync will no longer start with Windows.
pause
