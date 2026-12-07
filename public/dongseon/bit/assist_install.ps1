# assist_install.ps1 - clinic room ASSISTANT PC: Bit watcher + capture bar, without a USB stick (2026-12-07)
#
# Same as the USB file tools\(clinic-room-assistant-PC install).bat, but the four scripts come from the site and are checked
# against the published sha256 (setup.json / watcher.json / capture.json) before anything runs.
#   PC name  = clinic room N + '-assistant' (Korean)  -> its Bit status does not overwrite the doctor PC's
#   bar room = clinic room N                           -> if Bit's outpatient window is empty, the room's in-progress card is used
#
# Run ONCE on that PC, as the Windows user the assistant uses, in a NORMAL PowerShell (not "Run as administrator"):
#   [Net.ServicePointManager]::SecurityProtocol='Tls12'; irm https://bonafide-portal.seoulgijibae.workers.dev/dongseon/bit/assist-setup.txt | iex
#
# The dongseon 'bitbot' password is asked by the installers only if this PC does not have it yet; it is saved on this PC only.
# Re-running is safe (the installers replace the scripts and re-register the tasks).
# ASCII only on purpose (PowerShell 5.1 reads BOM-less downloads as ANSI).
param([string]$Base = 'https://bonafide-portal.seoulgijibae.workers.dev/dongseon/bit/')
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
$BASE = $Base.TrimEnd('/') + '/'
function OK($m)  { Write-Host "  [OK]   $m" -ForegroundColor Green }
function BAD($m) { Write-Host "  [FAIL] $m" -ForegroundColor Red }
function INFO($m){ Write-Host "  $m" }
$K = [string][char]0xC9C4 + [char]0xB8CC + [char]0xC2E4      # clinic room (Korean)
$A = [string][char]0xC5B4 + [char]0xC2DC                     # assistant (Korean)

Write-Host ""
Write-Host "Clinic room ASSISTANT PC setup - PC: $env:COMPUTERNAME  user: $env:USERNAME" -ForegroundColor Cyan
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) { INFO "note: this PowerShell runs as administrator. The USB install is done WITHOUT it; it still works, continuing." }

# ---- 1. questions ----
$n = ''
while ($n -notmatch '^[1-4]$') { $n = (Read-Host '  Clinic room number (1-4)').Trim() }
Write-Host "  Does someone write prescriptions in Bit on THIS PC and send slips from here?"
Write-Host "    N = no, the doctor PC sends slips (recommended - avoids double slips)"
Write-Host "    Y = yes"
$rx = ''
while ($rx -notmatch '^[NnYy]$') { $rx = (Read-Host '  N or Y').Trim() }
$pc = "$K$n-$A"; $room = "$K$n"
OK "PC name: $pc   capture bar room: $room   send slips: $(if ($rx -match '^[Yy]$') { 'yes' } else { 'no' })"

# ---- 2. download the four scripts and check them ----
$d = Join-Path $env:TEMP 'dsassist'
if (Test-Path $d) { Remove-Item $d -Recurse -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Force -Path $d | Out-Null
try {
  $t = [DateTime]::Now.Ticks
  $setup = Invoke-RestMethod -TimeoutSec 20 -Uri ($BASE + "setup.json?t=$t")
  $wj = Invoke-RestMethod -TimeoutSec 20 -Uri ($BASE + "watcher.json?t=$t")
  $cj = Invoke-RestMethod -TimeoutSec 20 -Uri ($BASE + "capture.json?t=$t")
  $want = [ordered]@{
    'bitplus_install.ps1'      = [string]$setup.files.'bitplus_install.ps1'
    'slip_capture_install.ps1' = [string]$setup.files.'slip_capture_install.ps1'
    'bitplus_watcher.ps1'      = [string]$wj.sha256
    'slip_capture.ps1'         = [string]$cj.sha256
  }
  foreach ($f in $want.Keys) {
    $out = Join-Path $d $f
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri ($BASE + "$f`?t=$t") -OutFile $out
    $h = (Get-FileHash $out -Algorithm SHA256).Hash
    if (-not $want[$f] -or $h -ne $want[$f].ToUpper()) { throw "$f does not match its published checksum - wait a minute and run again" }
    $pe = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($out, [ref]$null, [ref]$pe)
    if ($pe.Count) { throw "$f has a syntax error" }
  }
  OK "downloaded and checked: $($want.Keys -join ', ')  (watcher $($wj.ver), capture bar $($cj.ver))"
} catch { BAD $_.Exception.Message; return }

# ---- 3. run the same installers the USB .bat runs ----
Write-Host ""
Write-Host "---- Bit watcher ----" -ForegroundColor Cyan
try {
  if ($rx -match '^[Yy]$') { & (Join-Path $d 'bitplus_install.ps1') -Pc $pc } else { & (Join-Path $d 'bitplus_install.ps1') -Pc $pc -NoNote }
} catch { BAD ("watcher install: " + $_.Exception.Message); return }
Write-Host ""
Write-Host "---- capture bar ----" -ForegroundColor Cyan
try { & (Join-Path $d 'slip_capture_install.ps1') -Pc $pc -Room $room }
catch { BAD ("capture bar install: " + $_.Exception.Message); return }

Remove-Item $d -Recurse -Force -ErrorAction SilentlyContinue
Write-Host ""
Write-Host "DONE - the capture bar is at the top centre of the screen. Test once: open a patient in Bit, press the injection capture button," -ForegroundColor Green
Write-Host "       and check the photo on the dongseon slip screen. If anything above says FAIL or !!, take a photo of this window and send it." -ForegroundColor Green
