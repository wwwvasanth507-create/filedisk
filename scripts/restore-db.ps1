param(
  [Parameter(Mandatory=$true)]
  [string]$BackupFile,
  [string]$Database = 'clouddisk'
)
$ErrorActionPreference = 'Stop'
$env:PGPASSWORD = 'clouddisk_dev'
& 'D:\Tools\pgsql\bin\psql.exe' -U clouddisk -h 127.0.0.1 -d $Database -f $BackupFile
Write-Host "Database restored from $BackupFile into $Database"
