# 把当前仓库里已经编好的 Windows 产物、SDK、语言服务和工具链收成发行包。
# 不包含 Debian ISO，不包含编译中间文件。输出目录可由 -OutputDir 指定。
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$GuestRoot,
  [string]$Version = "1.0.0",
  [string]$OutputDir = "",
  [string]$VsixFile = "",
  [string]$FirmwareDir = "",
  [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Repo = (Resolve-Path (Join-Path $Here "..\..")).Path
$Version = $Version.Trim()
if ($Version -notmatch '^[0-9A-Za-z][0-9A-Za-z._-]*$') { throw "无效发行版本：$Version" }
$GuestRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($GuestRoot)
$localRoot = Join-Path $Repo "ZerOS-PRO\Hardware\Nas\Root"
$configuredRoot = if ($env:ZEROS_GUEST_ROOT) { [IO.Path]::GetFullPath($env:ZEROS_GUEST_ROOT) } else { $null }
function Test-Within([string]$Child, [string]$Parent) {
  return $Child -eq $Parent -or $Child.StartsWith($Parent.TrimEnd('\') + "\", [StringComparison]::OrdinalIgnoreCase)
}
if ((Test-Within $GuestRoot $localRoot) -or ($configuredRoot -and (Test-Within $GuestRoot $configuredRoot))) {
  throw "必须传入从空目录构建的隔离客根，不能使用工作客根 $GuestRoot"
}
$node = (Get-Command node).Source
$FirmwareDir = if ([string]::IsNullOrWhiteSpace($FirmwareDir)) { Join-Path $Repo "Toolchain\Zap" } else { (Resolve-Path -LiteralPath $FirmwareDir).Path }
& $node (Join-Path $Repo "Toolchain\release-check.mjs") guest $GuestRoot $FirmwareDir --isolated
if ($LASTEXITCODE -ne 0) { throw "客根或固件未通过 ZBIN 校验，退出 $LASTEXITCODE" }
if ($CheckOnly) { exit 0 }
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
  $OutRoot = Join-Path $Repo "dev\Release"
} else {
  $OutRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDir)
}
$Stage = Join-Path $OutRoot "ZerOS-$Version-windows"
$Zip = Join-Path $OutRoot "ZerOS-$Version-windows.zip"
if ((Test-Within $GuestRoot $Stage) -or (Test-Within $Stage $GuestRoot)) {
  throw "发行输出与隔离客根不能重叠"
}
New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null

$FinalStage = $Stage
$FinalZip = $Zip
$Pending = Join-Path $OutRoot (".zeros-pack-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Pending | Out-Null
$Stage = Join-Path $Pending (Split-Path -Leaf $FinalStage)
$Zip = Join-Path $Pending (Split-Path -Leaf $FinalZip)
$manifestTool = Join-Path $Repo "Toolchain\release-check.mjs"
$preservePending = $false
try {
  & $node $manifestTool stage-sources $Stage $GuestRoot
  if ($LASTEXITCODE -ne 0) { throw "Release source or guest staging failed" }

  function Copy-RegularFile([string]$From, [string]$To) {
    $item = Get-Item -LiteralPath $From -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Expected a regular file for release staging"
    }
    Copy-Item -LiteralPath $From -Destination $To
  }

  $stageTools = Join-Path $Stage "Compiler\ObrLanguageTools"
  $toolsPkg = Get-Content -LiteralPath (Join-Path $stageTools "package.json") -Encoding UTF8 | ConvertFrom-Json
  $vsixName = "{0}-{1}.vsix" -f $toolsPkg.name, $toolsPkg.version
  $stageVsix = Join-Path $stageTools $vsixName
  if ([string]::IsNullOrWhiteSpace($VsixFile)) {
    & $node (Join-Path $stageTools "pack.mjs") $stageTools
    if ($LASTEXITCODE -ne 0) { throw "语言服务 VSIX 生成失败，退出 $LASTEXITCODE" }
  } else {
    Copy-RegularFile $VsixFile $stageVsix
  }

  $compiler = Join-Path $Stage "Compiler\ObrCompiler"
  foreach ($name in @("obrc.exe", "obrld.exe", "obrar.exe", "zbin-tool.exe", "zcp3-tool.exe", "libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll")) {
    if (-not (Test-Path -LiteralPath (Join-Path $compiler $name))) {
      throw "编译器产物不齐：$name"
    }
  }
  $stageZap = Join-Path $Stage "Toolchain\Zap"
  New-Item -ItemType Directory -Force -Path $stageZap | Out-Null
  foreach ($name in @("Logo", "Bios", "Load")) {
    Copy-RegularFile (Join-Path $FirmwareDir $name) $stageZap
  }

  $nodeDir = Join-Path $Stage "Tools\node"
  New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
  Copy-Item -LiteralPath $node -Destination (Join-Path $nodeDir "node.exe")

  $nicDir = Join-Path $Stage "Tools\nic"
  New-Item -ItemType Directory -Force -Path $nicDir | Out-Null
  $nic = Join-Path $Repo "ZerOS-PRO\Hardware\Nic\Server\target\x86_64-pc-windows-gnu\release\zeros-nic.exe"
  if (-not (Test-Path -LiteralPath $nic -PathType Leaf)) {
    throw "没有 $nic"
  }
  Copy-RegularFile $nic (Join-Path $nicDir "zeros-nic.exe")
  Get-ChildItem -LiteralPath (Split-Path -Parent $nic) -Filter "*.dll" -File | ForEach-Object {
    Copy-RegularFile $_.FullName (Join-Path $nicDir $_.Name)
  }

  Copy-RegularFile (Join-Path $Here "Start-ZerOS.ps1") (Join-Path $Stage "Start-ZerOS.ps1")
  Copy-RegularFile (Join-Path $Here "Start-ZerOS.bat") (Join-Path $Stage "Start-ZerOS.bat")
  Copy-RegularFile (Join-Path $Here "README.md") (Join-Path $Stage "WINDOWS-README.md")
  Set-Content -LiteralPath (Join-Path $Stage "VERSION") -Value "$Version`n" -Encoding ASCII -NoNewline

  & $node (Join-Path $Repo "Toolchain\build-sdk.mjs") (Join-Path $Stage "SDK") --repo $Stage --version $Version --vsix $stageVsix
  if ($LASTEXITCODE -ne 0) {
    throw "SDK 生成失败，退出 $LASTEXITCODE"
  }

  if (-not (Test-Path -LiteralPath (Join-Path $Stage "ZerOS-PRO\Hardware\Nas\Root\kernel\start"))) {
    throw "客根里没有 kernel\start"
  }
  if (-not (Test-Path -LiteralPath (Join-Path $Stage "Toolchain\node_modules\vite\bin\vite.js"))) {
    throw "工具链里没有 Vite"
  }

  $previousForbidden = $env:ZEROS_RELEASE_FORBIDDEN_PATHS
  $env:ZEROS_RELEASE_FORBIDDEN_PATHS = $Repo
  try {
    & $node $manifestTool manifest $Stage --version $Version
    if ($LASTEXITCODE -ne 0) {
      throw "发行清单生成失败，退出 $LASTEXITCODE"
    }
  } finally {
    $env:ZEROS_RELEASE_FORBIDDEN_PATHS = $previousForbidden
  }

  & $node $manifestTool verify $Stage
  if ($LASTEXITCODE -ne 0) { throw "Staged release verification failed" }
  & $node (Join-Path $Stage "Toolchain\release-check.mjs") launcher $Stage
  if ($LASTEXITCODE -ne 0) { throw "Staged trusted launcher dependency check failed" }
  & $node (Join-Path $Repo "Toolchain\release-zip.mjs") create $Stage $Zip
  if ($LASTEXITCODE -ne 0) {
    throw "打包失败，退出 $LASTEXITCODE"
  }
  & $node $manifestTool verify $Zip
  if ($LASTEXITCODE -ne 0) {
    throw "发行包校验失败，退出 $LASTEXITCODE"
  }
  # Keep an existing release until both the staged tree and ZIP have passed.
  $Backups = @{}
  $Published = @()
  try {
    foreach ($destination in @($FinalStage, $FinalZip)) {
      if (Test-Path -LiteralPath $destination) {
        $backup = Join-Path $Pending ((Split-Path -Leaf $destination) + ".previous")
        Move-Item -LiteralPath $destination -Destination $backup
        $Backups[$destination] = $backup
      }
    }
    Move-Item -LiteralPath $Stage -Destination $FinalStage
    $Published += $FinalStage
    Move-Item -LiteralPath $Zip -Destination $FinalZip
    $Published += $FinalZip
  } catch {
    $preservePending = $true
    foreach ($destination in $Published) { Move-Item -LiteralPath $destination -Destination (Join-Path $Pending (Split-Path -Leaf $destination)) }
    foreach ($destination in $Backups.Keys) { Move-Item -LiteralPath $Backups[$destination] -Destination $destination }
    $preservePending = $false
    throw
  }
  $zipHash = (Get-FileHash -LiteralPath $FinalZip -Algorithm SHA256).Hash.ToLowerInvariant()
  Write-Host "version $Version"
  Write-Host "stage $FinalStage"
  Write-Host "zip $FinalZip"
  Write-Host ("bytes {0}" -f (Get-Item -LiteralPath $FinalZip).Length)
  Write-Host "sha256 $zipHash"
} finally {
  if (-not $preservePending) { Remove-Item -LiteralPath $Pending -Recurse -Force }
}
