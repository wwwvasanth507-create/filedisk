param(
  [string]$OutFile = "D:\DevData\backups\clouddisk_$(Get-Date -Format 'yyyyMMdd_HHmmss').sql"
)
$ErrorActionPreference = 'Stop'
$dir = Split-Path $OutFile -Parent
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$env:PGPASSWORD = 'clouddisk_dev'
& 'D:\Tools\pgsql\bin\pg_dump.exe' -U clouddisk -h 127.0.0.1 -d clouddisk --clean --if-exists -f $OutFile
Write-Host "Database backup written to $OutFile"
