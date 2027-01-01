# ZerOS Windows launcher. The default is a trusted local session.
[CmdletBinding(PositionalBinding = $false)]
param(
  [switch]$CheckOnly,
  [switch]$TrustedLocal,
  [switch]$PublicPreview
)
$ErrorActionPreference = "Stop"
if ($TrustedLocal -and $PublicPreview) { throw "Choose -TrustedLocal or -PublicPreview." }

function Find-Root([string]$Start) {
  $dir = $Start
  for ($i = 0; $i -lt 6; $i++) {
    $marker = Join-Path $dir "RELEASE-MANIFEST.json"
    if (Test-Path -LiteralPath $marker -PathType Leaf) {
      return $dir
    }
    $parent = Split-Path -Parent $dir
    if (-not $parent -or $parent -eq $dir) {
      break
    }
    $dir = $parent
  }
  throw "ZerOS release not found. Run this script from the extracted release."
}

function Reserve-NasPort {
  # A bound, non-listening socket blocks the legacy fixed-port NAS from
  # starting alongside the kiosk. No requests are accepted on this socket.
  $socket = New-Object System.Net.Sockets.Socket -ArgumentList @(
    [System.Net.Sockets.AddressFamily]::InterNetwork,
    [System.Net.Sockets.SocketType]::Stream,
    [System.Net.Sockets.ProtocolType]::Tcp
  )
  try {
    $socket.ExclusiveAddressUse = $true
    $endpoint = New-Object System.Net.IPEndPoint -ArgumentList @([System.Net.IPAddress]::Loopback, 8765)
    $socket.Bind($endpoint)
    return $socket
  } catch {
    $socket.Dispose()
    throw "NAS port 8765 is occupied or unavailable. The launcher will not use or stop an existing service."
  }
}

$Root = Find-Root (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location -LiteralPath $Root
$Node = Join-Path $Root "Tools\node\node.exe"
if (-not (Test-Path -LiteralPath $Node -PathType Leaf)) { throw "Missing Tools\node\node.exe" }
$Volume = Join-Path $Root "ZerOS-PRO\Hardware\Nas\Root"
$Toolchain = Join-Path $Root "Toolchain"
$Dist = Join-Path $Toolchain "Dist"
$Kiosk = Join-Path $Toolchain "nas-kiosk.mjs"
$Checker = Join-Path $Toolchain "release-check.mjs"
foreach ($file in @($Kiosk, $Checker, (Join-Path $Volume "kernel\start"), (Join-Path $Dist "index.html"))) {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing release input: $file" }
}

if ($CheckOnly) {
  & $Node $Checker verify $Root
  if ($LASTEXITCODE -ne 0) { throw "Release verification failed ($LASTEXITCODE)." }
  & $Node $Checker launcher $Root
  if ($LASTEXITCODE -ne 0) { throw "Trusted launcher dependency check failed ($LASTEXITCODE)." }
  Write-Host "check ok root=$Root"
  exit 0
}

$guard = Reserve-NasPort
try {
  if ($PublicPreview) {
    $Vite = Join-Path $Toolchain "node_modules\vite\bin\vite.js"
    if (-not (Test-Path -LiteralPath $Vite -PathType Leaf)) { throw "Missing Vite preview entry." }
    Set-Location -LiteralPath $Toolchain
    Write-Host "Public preview only: private NAS storage is unavailable and no NAS is started."
    Write-Host "Open http://127.0.0.1:5173/ only after Vite confirms it is listening."
    & $Node $Vite preview --host 127.0.0.1 --port 5173 --strictPort --outDir $Dist
  } else {
    Write-Host "Trusted local launch: opens a fresh Chromium window with private NAS access."
    Write-Host "Keep this window open until the trusted session closes. The NIC service is started separately."
    & $Node $Kiosk $Volume $Dist
  }
  if ($LASTEXITCODE -ne 0) { throw "ZerOS launch failed ($LASTEXITCODE)." }
} finally {
  $guard.Dispose()
}
