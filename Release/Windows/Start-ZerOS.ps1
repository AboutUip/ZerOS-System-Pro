# ZerOS 1.0.0 Windows launcher.
# Starts the page, the NAS, the NIC, and the shell bridge.
# The NIC defaults to the host's associated WiFi (radio). Pass -Wire virtual
# for the standalone virtual switch, or loopback/udp:HOST:PORT for explicit tests.
# Double-click this file, or double-click Start-ZerOS.bat. Either one is enough.
param(
  [switch]$CheckOnly,
  [string]$Wire = "radio"
)
$ErrorActionPreference = "Stop"

function Find-Root([string]$Start) {
  $dir = $Start
  for ($i = 0; $i -lt 6; $i++) {
    $marker = Join-Path $dir "ZerOS-PRO\Hardware\Nas\Server\serve.mjs"
    if (Test-Path -LiteralPath $marker) {
      return $dir
    }
    $parent = Split-Path -Parent $dir
    if (-not $parent -or $parent -eq $dir) {
      break
    }
    $dir = $parent
  }
  throw "找不到 ZerOS 目录。请从发行包根目录运行这个脚本。"
}

function Test-Listening([int]$Port) {
  $busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if ($busy) {
    return $true
  }
  foreach ($address in @("127.0.0.1", "::1")) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
      $iar = $client.BeginConnect($address, $Port, $null, $null)
      $ok = $iar.AsyncWaitHandle.WaitOne(300)
      if ($ok) {
        $client.EndConnect($iar)
        return $true
      }
    } catch {
    } finally {
      $client.Close()
    }
  }
  return $false
}

function Wait-Listening([int]$Port, [int]$Seconds, [string]$Name) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-Listening $Port) {
      return $true
    }
    Start-Sleep -Milliseconds 400
  }
  Write-Host "$Name 在 $Seconds 秒内没有开始监听端口 $Port。"
  return $false
}

function Start-ZerOSProcess([string]$Name, [string]$File, [string[]]$ArgumentList, [string]$Work, [int]$Port) {
  if (Test-Listening $Port) {
    Write-Host "$Name 已在端口 $Port 上运行，不再启动第二个。"
    return
  }
  $logDir = Join-Path $Root "logs"
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $outLog = Join-Path $logDir "$Name.out.log"
  $errLog = Join-Path $logDir "$Name.err.log"
  Start-Process -FilePath $File -ArgumentList $ArgumentList -WorkingDirectory $Work -WindowStyle Minimized -RedirectStandardOutput $outLog -RedirectStandardError $errLog | Out-Null
  Write-Host "已启动 $Name。"
}

$Root = Find-Root (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location -LiteralPath $Root

$bundledNode = Join-Path $Root "Tools\node\node.exe"
if (Test-Path -LiteralPath $bundledNode) {
  $Node = $bundledNode
} elseif (Get-Command node -ErrorAction SilentlyContinue) {
  $Node = (Get-Command node).Source
} else {
  throw "没有 node.exe。发行包里应有 Tools\node\node.exe，或把 Node.js 加进 PATH。"
}

$nicCandidates = @(
  (Join-Path $Root "Tools\nic\zeros-nic.exe"),
  (Join-Path $Root "ZerOS-PRO\Hardware\Nic\Server\target\x86_64-pc-windows-gnu\release\zeros-nic.exe")
)
$Nic = $nicCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $Nic) {
  throw "没有 zeros-nic.exe。这是只在 Windows 上测试过的虚拟网卡。"
}

$guest = Join-Path $Root "ZerOS-PRO\Hardware\Nas\Root\kernel\start"
if (-not (Test-Path -LiteralPath $guest)) {
  throw "没有客根内核 $guest。发行包应已带好编译好的客根。"
}

$vite = Join-Path $Root "Toolchain\node_modules\vite\bin\vite.js"
if (-not (Test-Path -LiteralPath $vite)) {
  throw "没有工具链里的 Vite：$vite"
}
foreach ($required in @(
  "ZerOS-PRO\Hardware\Nas\Server\serve.mjs",
  "ZerOS-PRO\Hardware\Shell\Server\serve.mjs",
  "Compiler\ObrCompiler\obrc.exe",
  "Documents\Protocol\protocols.json",
  "SDK\SDK-MANIFEST.json"
)) {
  if (-not (Test-Path -LiteralPath (Join-Path $Root $required))) {
    throw "发行包缺少 $required"
  }
}

if ($CheckOnly) {
  $checker = Join-Path $Root "Toolchain\release-check.mjs"
  if (-not (Test-Path -LiteralPath $checker)) {
    throw "发行包缺少 $checker"
  }
  & $Node $checker verify $Root
  if ($LASTEXITCODE -ne 0) {
    throw "发行包校验失败，退出 $LASTEXITCODE"
  }
  Write-Host "check ok root=$Root"
  exit 0
}

Write-Host "ZerOS 1.0.0  Windows"
Write-Host "网卡默认 wire=$Wire：radio 使用宿主当前已关联的 WiFi（需要无线网卡、wlanapi 与 Npcap）；显式 -Wire virtual/loopback/udp:HOST:PORT 可切换。"
Write-Host ""

Start-ZerOSProcess "nas" $Node @((Join-Path $Root "ZerOS-PRO\Hardware\Nas\Server\serve.mjs")) $Root 8765
Start-ZerOSProcess "nic" $Nic @("--addr", "127.0.0.1:8766", "--wire", $Wire) $Root 8766
Start-ZerOSProcess "shell" $Node @((Join-Path $Root "ZerOS-PRO\Hardware\Shell\Server\serve.mjs")) $Root 8773
Start-ZerOSProcess "page" $Node @($vite, "--port", "5173", "--strictPort") (Join-Path $Root "Toolchain") 5173

$nasUp = Wait-Listening 8765 20 "NAS"
$nicUp = Wait-Listening 8766 20 "网卡"
$shellUp = Wait-Listening 8773 20 "壳桥"
$pageUp = Wait-Listening 5173 90 "页面"

Write-Host ""
if ($pageUp) {
  Write-Host "在浏览器打开这个地址进入 ZerOS："
  Write-Host "http://localhost:5173/"
} else {
  Write-Host "页面没有起来。请查看 logs\page.err.log。"
  Write-Host "起来之后的地址是 http://localhost:5173/"
}
Write-Host ""
Write-Host "四个服务：页面 5173，NAS 8765，网卡 8766，壳桥 8773。"
if (-not $nasUp) { Write-Host "NAS 未就绪，见 logs\nas.err.log" }
if (-not $nicUp) { Write-Host "网卡未就绪，见 logs\nic.err.log" }
if (-not $shellUp) { Write-Host "壳桥未就绪，见 logs\shell.err.log" }
Write-Host "关掉这个窗口不会停止已经拉起的服务。"
Read-Host "按回车关闭这个窗口"
