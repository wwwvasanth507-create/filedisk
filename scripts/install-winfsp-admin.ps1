# Run this script in an elevated (Administrator) PowerShell to install the WinFsp kernel driver onto D:\Tools\WinFsp
$ErrorActionPreference = 'Stop'
$msi = 'D:\DevCache\downloads\winfsp.msi'
New-Item -ItemType Directory -Force -Path 'D:\DevCache\downloads','D:\Tools\WinFsp' | Out-Null
if (-not (Test-Path $msi)) {
  & curl.exe -fL -o $msi 'https://github.com/winfsp/winfsp/releases/download/v2.2/winfsp-2.2.26323.msi'
}
Start-Process msiexec.exe -Verb RunAs -Wait -ArgumentList "/i `"$msi`" INSTALLDIR=D:\Tools\WinFsp ADDLOCAL=ALL /qb"
Write-Host "WinFsp installation finished. Verify D:\Tools\WinFsp."
