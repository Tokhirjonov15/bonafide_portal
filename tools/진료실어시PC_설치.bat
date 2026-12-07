@echo off
REM 2026-12-07: second PC in a clinic room (assistant seat). Same as the clinic room PC install, but
REM   PC name = clinic room N + "-assistant" in Korean (so its Bit status does not overwrite the doctor PC's),
REM   capture bar room = clinic room N (patient comes from Bit, else the room's in-progress card).
REM guard: the scripts must be next to this file (run it from the USB bitplus folder, do not copy only the .bat)
if not exist "%~dp0bitplus_install.ps1" (echo. & echo  [STOP] bitplus_install.ps1 is not in this folder: %~dp0 & echo  Open the USB drive - bitplus folder and double-click this file there. & echo. & pause & exit /b 1)
if not exist "%~dp0slip_capture_install.ps1" (echo. & echo  [STOP] slip_capture_install.ps1 is not in this folder: %~dp0 & echo  Open the USB drive - bitplus folder and double-click this file there. & echo. & pause & exit /b 1)
if not exist "%~dp0bitplus_watcher.ps1" (echo. & echo  [STOP] bitplus_watcher.ps1 is not in this folder: %~dp0 & echo  Open the USB drive - bitplus folder and double-click this file there. & echo. & pause & exit /b 1)
if not exist "%~dp0slip_capture.ps1" (echo. & echo  [STOP] slip_capture.ps1 is not in this folder: %~dp0 & echo  Open the USB drive - bitplus folder and double-click this file there. & echo. & pause & exit /b 1)
cd /d "%~dp0"
echo.
echo  Clinic room ASSISTANT PC install (watcher + capture bar)
echo  Run with the Windows account the assistant uses on this PC. Do NOT use Run as administrator.
echo.
set /p N=Clinic room number (1-4):
echo.
echo  Does someone write prescriptions in Bit on THIS PC and send slips from here?
echo    N = no, the doctor PC sends slips (recommended - avoids double slips)
echo    Y = yes
set NN=-NoNote
set /p RX=N or Y:
if /i "%RX%"=="Y" set NN=
REM Korean letters as char codes (cmd would break them): clinic room = C9C4 B8CC C2E4, assistant = C5B4 C2DC
powershell -NoProfile -ExecutionPolicy Bypass -Command "& '%~dp0bitplus_install.ps1' -Pc ([string][char]0xC9C4+[char]0xB8CC+[char]0xC2E4+'%N%-'+[char]0xC5B4+[char]0xC2DC) %NN%"
echo.
echo  ---- capture bar ----
powershell -NoProfile -ExecutionPolicy Bypass -Command "& '%~dp0slip_capture_install.ps1' -Pc ([string][char]0xC9C4+[char]0xB8CC+[char]0xC2E4+'%N%-'+[char]0xC5B4+[char]0xC2DC) -Room ([string][char]0xC9C4+[char]0xB8CC+[char]0xC2E4+'%N%')"
echo.
pause
