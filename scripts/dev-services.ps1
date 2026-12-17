param(
  [ValidateSet('start','stop','status')]
  [string]$Action = 'start'
)

$ErrorActionPreference = 'Stop'
$pgBin = 'D:\Tools\pgsql\bin'
$pgData = 'D:\DevData\pgsql'
$pgLog = 'D:\DevData\pgsql\postgres.log'
$redisExe = 'D:\Tools\redis\Redis-8.12.2-Windows-x64-cygwin-with-Service\redis-server.exe'
$redisData = 'D:\DevData\redis'

if ($Action -eq 'start') {
  & "$pgBin\pg_ctl.exe" -D $pgData status | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "Starting PostgreSQL on D:\DevData\pgsql..."
    & "$pgBin\pg_ctl.exe" -D $pgData -l $pgLog start
  } else {
    Write-Host "PostgreSQL already running."
  }

  # Ensure clouddisk role and database exist
  $env:PGPASSWORD = 'clouddisk_dev'
  $roleExists = & "$pgBin\psql.exe" -U postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname='clouddisk'"
  if ($roleExists -ne '1') {
    & "$pgBin\psql.exe" -U postgres -c "CREATE USER clouddisk WITH PASSWORD 'clouddisk_dev' SUPERUSER;"
  }
  $dbExists = & "$pgBin\psql.exe" -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='clouddisk'"
  if ($dbExists -ne '1') {
    & "$pgBin\psql.exe" -U postgres -c "CREATE DATABASE clouddisk OWNER clouddisk;"
  }

  $redisProc = Get-Process -Name 'redis-server' -ErrorAction SilentlyContinue
  if (-not $redisProc) {
    Write-Host "Starting Redis on port 6379..."
    Start-Process -FilePath $redisExe -ArgumentList "--port 6379 --dir $redisData --save 60 1" -WindowStyle Hidden
  } else {
    Write-Host "Redis already running."
  }
}
elseif ($Action -eq 'stop') {
  & "$pgBin\pg_ctl.exe" -D $pgData stop -m fast
  Get-Process -Name 'redis-server' -ErrorAction SilentlyContinue | Stop-Process -Force
}
else {
  & "$pgBin\pg_ctl.exe" -D $pgData status
  Get-Process -Name 'redis-server' -ErrorAction SilentlyContinue | Select-Object Name, Id
}
