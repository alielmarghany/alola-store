@echo off
rem Starts Alola Stock Sync as administrator whenever this Windows user logs in, with no prompt,
rem so it can always click E-Stock (also when E-Stock runs as administrator).
rem Right-click this file and choose "Run as administrator", once.
cd /d "%~dp0"
net session >nul 2>&1
if errorlevel 1 (
  echo.
  echo Please right-click start-with-windows.bat and choose "Run as administrator".
  echo.
  pause
  exit /b 1
)
taskkill /im AlolaStockSync.exe /f >nul 2>&1
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v AlolaStockSync /f >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "$a = New-ScheduledTaskAction -Execute '%~dp0AlolaStockSync.exe' -WorkingDirectory '%~dp0'; $t = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME; $s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew; $p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest; Register-ScheduledTask -TaskName 'Alola Stock Sync' -Action $a -Trigger $t -Settings $s -Principal $p -Force | Out-Null"
if errorlevel 1 (
  echo Could not set it up. Take a photo of this window and send it.
  pause
  exit /b 1
)
schtasks /run /tn "Alola Stock Sync" >nul
echo.
echo Done. Alola Stock Sync is starting now, as administrator, and will start by itself every time you log in.
echo.
pause
