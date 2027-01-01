# One-command Windows build for the Obr host compiler.
# The CMake cache selects the compiler and the host tool output directory.
[CmdletBinding()]
param(
  [ValidateSet('windows-mingw')]
  [string]$Preset = 'windows-mingw',
  [switch]$Clean,
  [switch]$Fresh,
  [switch]$NoTest
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$absolutePath = '^(?:[A-Za-z]:[\\/]|[\\/]{2})'

function Require-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command not found in PATH: $Name"
  }
}

function Get-CMakeCachePath([string]$Cache, [string]$Name) {
  $match = [regex]::Match($Cache, "(?m)^${Name}:[^=]+=(.+)$")
  $value = $match.Groups[1].Value.Trim()
  if ($value -notmatch $absolutePath) {
    throw "CMake did not record an absolute path for $Name"
  }
  return [IO.Path]::GetFullPath($value)
}

Require-Command 'cmake'
Require-Command 'ninja'
Require-Command 'c++.exe'

Push-Location $here
try {
  $buildDir = Join-Path $here "build/$Preset"

  if ($Clean -and (Test-Path $buildDir)) {
    Remove-Item $buildDir -Recurse -Force
    Write-Host "Removed build/$Preset"
  }

  $configureArgs = @('--preset', $Preset)
  if ($Fresh) {
    $configureArgs = @('--fresh') + $configureArgs
  }

  & cmake @configureArgs
  if ($LASTEXITCODE -ne 0) {
    throw "cmake configure failed with exit code $LASTEXITCODE"
  }

  & cmake --build --preset $Preset
  if ($LASTEXITCODE -ne 0) {
    throw "cmake build failed with exit code $LASTEXITCODE"
  }

  $cache = Get-Content -LiteralPath (Join-Path $buildDir 'CMakeCache.txt') -Raw -Encoding UTF8
  $cxx = Get-CMakeCachePath $cache 'CMAKE_CXX_COMPILER'
  $outputDir = Get-CMakeCachePath $cache 'OBRC_OUTPUT_DIR'
  if (-not (Test-Path -LiteralPath $cxx -PathType Leaf)) { throw "CMake compiler not found: $cxx" }

  $tools = 'obrc', 'obrld', 'obrar', 'zbin-tool', 'zcp3-tool'
  foreach ($tool in $tools) {
    $artifact = Join-Path $outputDir "$tool.exe"
    if (-not (Test-Path -LiteralPath $artifact -PathType Leaf)) { throw "Missing $artifact" }
  }
  $runtimes = foreach ($name in 'libgcc_s_seh-1.dll', 'libstdc++-6.dll', 'libwinpthread-1.dll') {
    $source = Join-Path (Split-Path -Parent $cxx) $name
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
      $reported = & $cxx "-print-file-name=$name"
      if ($LASTEXITCODE -ne 0) { throw "MinGW runtime lookup failed for $name (exit $LASTEXITCODE)" }
      $source = ($reported -join "`n").Trim()
      if ($source -notmatch $absolutePath -or -not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "MinGW compiler did not locate $name`: $cxx"
      }
    }
    [pscustomobject]@{ Source = [IO.Path]::GetFullPath($source); Destination = Join-Path $outputDir $name }
  }
  foreach ($runtime in $runtimes) {
    if ($runtime.Source -ne $runtime.Destination) {
      Copy-Item -LiteralPath $runtime.Source -Destination $runtime.Destination -Force
    }
  }

  if (-not $NoTest) {
    # CTest also runs internal executables from the build tree, away from the DLLs.
    $oldPath = $env:Path
    try {
      $env:Path = "$outputDir;$oldPath"
      & ctest --preset $Preset --output-on-failure
      if ($LASTEXITCODE -ne 0) {
        throw "ctest failed with exit code $LASTEXITCODE"
      }
    }
    finally {
      $env:Path = $oldPath
    }
  }

  Write-Host "Preset:  $Preset"
  Write-Host "Build:   build/$Preset"
  foreach ($tool in $tools) {
    Write-Host "$tool`: $(Join-Path $outputDir "$tool.exe")"
  }
  foreach ($runtime in $runtimes) { Write-Host "Runtime: $($runtime.Destination)" }
}
finally {
  Pop-Location
}
