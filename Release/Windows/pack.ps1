# 把当前仓库里已经编好的 Windows 产物、SDK、语言服务和工具链收成发行包。
# 不包含 Debian ISO，不包含编译中间文件。输出目录可由 -OutputDir 指定。
[CmdletBinding()]
param(
  [string]$Version = "1.0.0",
  [string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Repo = (Resolve-Path (Join-Path $Here "..\..")).Path
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
  $OutRoot = Join-Path $Repo "dev\Release"
} else {
  $OutRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDir)
}
New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null
$Stage = Join-Path $OutRoot "ZerOS-$Version-windows"
$Zip = Join-Path $OutRoot "ZerOS-$Version-windows.zip"

if (Test-Path -LiteralPath $Stage) {
  Remove-Item -LiteralPath $Stage -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $Stage | Out-Null

function Copy-Tree([string]$From, [string]$To, [string[]]$ExcludeDirs) {
  if (-not (Test-Path -LiteralPath $From)) {
    throw "缺少 $From"
  }
  New-Item -ItemType Directory -Force -Path $To | Out-Null
  $xd = @()
  foreach ($name in $ExcludeDirs) {
    $xd += $name
  }
  $args = @($From, $To, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/nc", "/ns", "/np")
  if ($xd.Count -gt 0) {
    $args += "/XD"
    $args += $xd
  }
  & robocopy @args | Out-Null
  if ($LASTEXITCODE -ge 8) {
    throw "复制失败 $From -> $To （robocopy $LASTEXITCODE）"
  }
}

$node = (Get-Command node).Source

# 语言服务 VSIX 必须在收集发行包前就绪。
$toolsDir = Join-Path $Repo "Compiler\ObrLanguageTools"
$toolsPkg = Get-Content -LiteralPath (Join-Path $toolsDir "package.json") -Encoding UTF8 | ConvertFrom-Json
$vsixFile = Join-Path $toolsDir ("{0}-{1}.vsix" -f $toolsPkg.name, $toolsPkg.version)
if (-not (Test-Path -LiteralPath $vsixFile)) {
  & $node (Join-Path $toolsDir "pack.mjs")
  if ($LASTEXITCODE -ne 0) { throw "语言服务 VSIX 生成失败，退出 $LASTEXITCODE" }
}

Copy-Tree (Join-Path $Repo "ZerOS-PRO") (Join-Path $Stage "ZerOS-PRO") @(
  (Join-Path $Repo "ZerOS-PRO\Hardware\Nic\Server\target")
)
Copy-Tree (Join-Path $Repo "Driver") (Join-Path $Stage "Driver") @()
Copy-Tree (Join-Path $Repo "Toolchain") (Join-Path $Stage "Toolchain") @(
  (Join-Path $Repo "Toolchain\Dist")
  (Join-Path $Repo "Toolchain\node_modules\.vite")
  (Join-Path $Repo "Toolchain\node_modules\.vite-temp")
)
Copy-Tree (Join-Path $Repo "Compiler\Debugger") (Join-Path $Stage "Compiler\Debugger") @()
Copy-Tree (Join-Path $Repo "Compiler\ObrCompiler") (Join-Path $Stage "Compiler\ObrCompiler") @(
  (Join-Path $Repo "Compiler\ObrCompiler\build")
  (Join-Path $Repo "Compiler\ObrCompiler\build-lib")
  (Join-Path $Repo "Compiler\ObrCompiler\.vs")
  (Join-Path $Repo "Compiler\ObrCompiler\.vscode")
  (Join-Path $Repo "Compiler\ObrCompiler\dev")
  (Join-Path $Repo "Compiler\ObrCompiler\next")
  (Join-Path $Repo "Compiler\ObrCompiler\out")
)
Copy-Tree (Join-Path $Repo "Compiler\ObrLanguageTools") (Join-Path $Stage "Compiler\ObrLanguageTools") @()
Copy-Tree (Join-Path $Repo "Documents") (Join-Path $Stage "Documents") @()

$compiler = Join-Path $Stage "Compiler\ObrCompiler"
foreach ($name in @("obrc.exe", "obrld.exe", "obrar.exe", "libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll")) {
  if (-not (Test-Path -LiteralPath (Join-Path $compiler $name))) {
    throw "编译器产物不齐：$name"
  }
}
foreach ($name in @("Logo", "Bios", "Load")) {
  if (-not (Test-Path -LiteralPath (Join-Path $Stage "Toolchain\Zap\$name"))) {
    throw "固件映像不齐：Toolchain\Zap\$name"
  }
}

$nodeDir = Join-Path $Stage "Tools\node"
New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
Copy-Item -LiteralPath $node -Destination (Join-Path $nodeDir "node.exe")

$nicDir = Join-Path $Stage "Tools\nic"
New-Item -ItemType Directory -Force -Path $nicDir | Out-Null
$freshNic = Join-Path $Repo "dev\Release\nic-target\x86_64-pc-windows-gnu\release\zeros-nic.exe"
$testedNic = Join-Path $Repo "ZerOS-PRO\Hardware\Nic\Server\target\x86_64-pc-windows-gnu\release\zeros-nic.exe"
if (Test-Path -LiteralPath $freshNic) {
  $nic = $freshNic
} elseif (Test-Path -LiteralPath $testedNic) {
  $nic = $testedNic
} else {
  throw "没有 zeros-nic.exe"
}
Copy-Item -LiteralPath $nic -Destination (Join-Path $nicDir "zeros-nic.exe")
Get-ChildItem -LiteralPath (Split-Path -Parent $nic) -Filter "*.dll" -File | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $nicDir $_.Name)
}

Copy-Item -LiteralPath (Join-Path $Repo "LICENSE") -Destination (Join-Path $Stage "LICENSE")
Copy-Item -LiteralPath (Join-Path $Repo "README.md") -Destination (Join-Path $Stage "README.md")
Copy-Item -LiteralPath (Join-Path $Here "Start-ZerOS.ps1") -Destination (Join-Path $Stage "Start-ZerOS.ps1")
Copy-Item -LiteralPath (Join-Path $Here "Start-ZerOS.bat") -Destination (Join-Path $Stage "Start-ZerOS.bat")
Set-Content -LiteralPath (Join-Path $Stage "VERSION") -Value "$Version`n" -Encoding ASCII -NoNewline

# 发行包不携带开发机测试残留（工作树中的历史文件不动）。
foreach ($residue in @(
  "ZerOS-PRO\Hardware\Nas\Root\temp\boot.log",
  "ZerOS-PRO\Hardware\Nas\Root\tmp\boot.log",
  "ZerOS-PRO\Hardware\Nas\Root\var\log\crash.log",
  "ZerOS-PRO\Hardware\Nas\Root\kernel\start.p0"
)) {
  $target = Join-Path $Stage $residue
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target -Force
  }
}
# 调试对照表含开发机绝对路径，不进发行包；启动开发服时会按需重编。
Get-ChildItem -LiteralPath (Join-Path $Stage "Toolchain\Zap") -Filter "*.debug" -File -ErrorAction SilentlyContinue | ForEach-Object {
  Remove-Item -LiteralPath $_.FullName -Force
}

# 从空缓存/当前源码生成自包含 SDK（编译器、头、标准库、文档、VSIX、清单）。
& $node (Join-Path $Repo "Toolchain\build-sdk.mjs") (Join-Path $Stage "SDK") --repo $Repo --version $Version
if ($LASTEXITCODE -ne 0) {
  throw "SDK 生成失败，退出 $LASTEXITCODE"
}

if (-not (Test-Path -LiteralPath (Join-Path $Stage "ZerOS-PRO\Hardware\Nas\Root\kernel\start"))) {
  throw "客根里没有 kernel\start"
}
if (-not (Test-Path -LiteralPath (Join-Path $Stage "Toolchain\node_modules\vite\bin\vite.js"))) {
  throw "工具链里没有 Vite"
}

$manifestTool = Join-Path $Repo "Toolchain\release-check.mjs"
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

if (Test-Path -LiteralPath $Zip) {
  Remove-Item -LiteralPath $Zip -Force
}
& $node (Join-Path $Repo "Toolchain\release-zip.mjs") create $Stage $Zip
if ($LASTEXITCODE -ne 0) {
  throw "打包失败，退出 $LASTEXITCODE"
}
& $node $manifestTool verify $Zip
if ($LASTEXITCODE -ne 0) {
  throw "发行包校验失败，退出 $LASTEXITCODE"
}
$zipHash = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "version $Version"
Write-Host "stage $Stage"
Write-Host "zip $Zip"
Write-Host ("bytes {0}" -f (Get-Item -LiteralPath $Zip).Length)
Write-Host "sha256 $zipHash"
