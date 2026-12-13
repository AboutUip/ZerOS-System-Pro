# 把当前仓库里已经编好的 Windows 产物和工具链收成发行包。
# 不包含 Debian ISO，不包含编译中间文件。
[CmdletBinding()]
param(
  [string]$Version = "1.0.0"
)

$ErrorActionPreference = "Stop"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Repo = (Resolve-Path (Join-Path $Here "..\..")).Path
$Stage = Join-Path $Repo "dev\Release\ZerOS-$Version-windows"
$Zip = Join-Path $Repo "dev\Release\ZerOS-$Version-windows.zip"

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

Copy-Tree (Join-Path $Repo "ZerOS-PRO") (Join-Path $Stage "ZerOS-PRO") @(
  (Join-Path $Repo "ZerOS-PRO\Hardware\Nic\Server\target")
)
Copy-Tree (Join-Path $Repo "Driver") (Join-Path $Stage "Driver") @()
Copy-Tree (Join-Path $Repo "Toolchain") (Join-Path $Stage "Toolchain") @(
  (Join-Path $Repo "Toolchain\Dist")
)
Copy-Tree (Join-Path $Repo "Compiler\Debugger") (Join-Path $Stage "Compiler\Debugger") @()
Copy-Tree (Join-Path $Repo "Compiler\ObrCompiler") (Join-Path $Stage "Compiler\ObrCompiler") @(
  (Join-Path $Repo "Compiler\ObrCompiler\build")
  (Join-Path $Repo "Compiler\ObrCompiler\build-lib")
)

$compiler = Join-Path $Stage "Compiler\ObrCompiler"
foreach ($name in @("obrc.exe", "obrld.exe", "obrar.exe", "libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll")) {
  if (-not (Test-Path -LiteralPath (Join-Path $compiler $name))) {
    throw "编译器产物不齐：$name"
  }
}

$nodeDir = Join-Path $Stage "Tools\node"
New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
$node = (Get-Command node).Source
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

if (-not (Test-Path -LiteralPath (Join-Path $Stage "ZerOS-PRO\Hardware\Nas\Root\kernel\start"))) {
  throw "客根里没有 kernel\start"
}
if (-not (Test-Path -LiteralPath (Join-Path $Stage "Toolchain\node_modules\vite\bin\vite.js"))) {
  throw "工具链里没有 Vite"
}

if (Test-Path -LiteralPath $Zip) {
  Remove-Item -LiteralPath $Zip -Force
}
& tar.exe -a -c -f $Zip -C $Stage .
if ($LASTEXITCODE -ne 0) {
  throw "打包失败，tar 退出 $LASTEXITCODE"
}
Write-Host "zip $Zip"
Write-Host ("bytes {0}" -f (Get-Item -LiteralPath $Zip).Length)
