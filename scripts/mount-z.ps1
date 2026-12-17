param(
  [string]$ApiUrl = 'http://127.0.0.1:3001/v1',
  [string]$Mount = 'Z:',
  [string]$Email = '',
  [string]$Password = '',
  [string]$Token = ''
)

$ErrorActionPreference = 'Stop'

# Locate WinFsp runtime DLL (D:\Tools\WinFsp\bin or default Program Files)
$winfspBins = @('D:\Tools\WinFsp\bin', 'C:\Program Files (x86)\WinFsp\bin', 'C:\Program Files\WinFsp\bin')
$foundBin = $winfspBins | Where-Object { Test-Path (Join-Path $_ 'winfsp-x64.dll') } | Select-Object -First 1
if (-not $foundBin) {
  Write-Error "WinFsp is not installed yet. Run scripts\install-winfsp-admin.ps1 as Administrator first."
}
$env:PATH = "$foundBin;$env:PATH"

$exeRelease = 'd:\gitthurepos\filedisk\apps\desktop\clouddisk-vfs\target\release\clouddisk-vfs.exe'
$exeDebug = 'd:\gitthurepos\filedisk\apps\desktop\clouddisk-vfs\target\debug\clouddisk-vfs.exe'
$candidates = @($exeRelease, $exeDebug) | Where-Object { Test-Path $_ } | ForEach-Object { Get-Item $_ } | Sort-Object LastWriteTime -Descending
$exe = if ($candidates) { $candidates[0].FullName } else { '' }

if (-not $exe) {
  Write-Error "clouddisk-vfs.exe not found. Build it with: cargo build --release --features winfsp-mount"
}

$argsList = @('--api-url', $ApiUrl, '--mount', $Mount, '--cache-dir', 'D:\DevCache\clouddisk-cache')
if ($Token) {
  $argsList += @('--token', $Token)
} else {
  if (-not $Email) { $Email = Read-Host 'CloudDisk Email' }
  if (-not $Password) {
    $sec = Read-Host 'CloudDisk Password' -AsSecureString
    $Password = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  }
  $argsList += @('--email', $Email, '--password', $Password)
}

Write-Host "Mounting CloudDisk on $Mount (Press Ctrl+C to unmount)..."
& $exe @argsList
