# Build and launch the WinForms test target.
#
# The harness is C# source, not a project file, and that is a decision rather than a shortcut: this plugin
# has no build step anywhere else, and adding a csproj would mean adding a restore, a target framework and
# a package graph to run one form. The Windows SDK ships a C# compiler for the .NET Framework on every
# machine, so the whole build is one `csc` invocation against three assemblies that are also always there.
#
# Usage:
#   run-harness.ps1 [-RunDir <dir>] [-PerMonitor] [-NoRun] [-Force]
#
#   -RunDir       where state.json and events.jsonl are written. Default: tmp/harness/<timestamp>.
#   -PerMonitor   build the form DPI-aware (per-monitor v2) instead of unaware. The default is unaware,
#                 which is what the plugin's own helper processes are, so the two agree about coordinates
#                 by construction; the flag exists because the disagreeing case is the interesting one.
#   -NoRun        compile only, and print the executable's path.
#   -Force        recompile even when the executable is newer than the source.

param(
  [string]$RunDir,
  [switch]$PerMonitor,
  [switch]$NoRun,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

# PowerShell 5.1 writes stdout in the console code page, so compiler diagnostics containing non-ASCII
# paths arrive as mojibake and, worse, still look like output. Forced to UTF-8 for the same reason every
# other script in this repository does it.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$componentDir = $PSScriptRoot
$source = Join-Path $componentDir 'Harness.cs'
$outDir = Join-Path $componentDir 'out'
$exe = Join-Path $outDir 'harness.exe'

if (-not (Test-Path -LiteralPath $source)) { throw "找不到靶机源码：$source" }
if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

# Rebuild only when the source is newer, because a compile costs a second and this is run in a loop while
# the harness is being developed. -Force is the way out of a half-written executable.
$needsBuild = $true
if ((Test-Path -LiteralPath $exe) -and -not $Force) {
  $needsBuild = (Get-Item -LiteralPath $source).LastWriteTimeUtc -gt (Get-Item -LiteralPath $exe).LastWriteTimeUtc
}

if ($needsBuild) {
  # Roslyn first: it is the compiler that understands modern C#, and it ships with the Build Tools and with
  # Visual Studio. The .NET Framework compiler is the fallback and is present on every Windows machine, but
  # it is C# 5 — which is why the harness itself is written in C# 5 (no string interpolation, no
  # expression-bodied members), so that either compiler can build it.
  $candidates = @(
    'C:\BuildTools\MSBuild\Current\Bin\Roslyn\csc.exe',
    "$env:ProgramFiles\Microsoft Visual Studio\2022\Community\MSBuild\Current\Bin\Roslyn\csc.exe",
    "$env:ProgramFiles\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\Roslyn\csc.exe",
    "$env:ProgramFiles\Microsoft Visual Studio\2022\Professional\MSBuild\Current\Bin\Roslyn\csc.exe",
    "$env:ProgramFiles\Microsoft Visual Studio\2022\Enterprise\MSBuild\Current\Bin\Roslyn\csc.exe",
    "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
    "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
  )
  $compiler = $null
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) { $compiler = $candidate; break }
  }
  if (-not $compiler) {
    throw ('找不到 C# 编译器。需要其中之一：' + ($candidates -join '; ') +
      '。安装 .NET Framework 4（系统自带）或 Visual Studio Build Tools 的托管桌面生成工具即可。')
  }

  $arguments = @(
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    '/optimize+',
    '/utf8output',
    "/out:$exe",
    '/reference:System.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    '/reference:System.Core.dll',
    $source
  )
  Write-Output "编译靶机：$compiler"
  $output = & $compiler @arguments 2>&1
  $code = $LASTEXITCODE
  if ($output) { Write-Output ($output -join "`n") }
  if ($code -ne 0 -or -not (Test-Path -LiteralPath $exe)) {
    throw "靶机编译失败（退出码 $code）：$compiler"
  }
}

if ($NoRun) {
  Write-Output $exe
  exit 0
}

if (-not $RunDir) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $RunDir = Join-Path (Split-Path -Parent (Split-Path -Parent $componentDir)) "tmp\harness\$stamp"
}
if (-not (Test-Path -LiteralPath $RunDir)) { New-Item -ItemType Directory -Path $RunDir -Force | Out-Null }
$runDirFull = (Resolve-Path -LiteralPath $RunDir).Path

# Stale evidence is worse than none: a caller that reads yesterday's events.jsonl concludes that today's
# click landed perfectly. Both files are cleared before the form starts.
foreach ($name in @('events.jsonl', 'state.json')) {
  $path = Join-Path $runDirFull $name
  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
}

$launch = @('--run-dir', $runDirFull)
if ($PerMonitor) { $launch += '--per-monitor' }

Write-Output "启动靶机：$exe $($launch -join ' ')"
$process = Start-Process -FilePath $exe -ArgumentList $launch -PassThru
Start-Sleep -Milliseconds 1200

# The state file is the handshake: it exists only once the form has shown itself, so waiting for it is the
# difference between "the process started" and "there is a window to click".
$statePath = Join-Path $runDirFull 'state.json'
$waited = 0
while (-not (Test-Path -LiteralPath $statePath) -and $waited -lt 8000) {
  Start-Sleep -Milliseconds 200
  $waited += 200
}

$result = [ordered]@{
  ok = (Test-Path -LiteralPath $statePath)
  exe = $exe
  runDir = $runDirFull
  processId = $process.Id
  perMonitor = [bool]$PerMonitor
  state = $(if (Test-Path -LiteralPath $statePath) { $statePath } else { $null })
  events = Join-Path $runDirFull 'events.jsonl'
  waitedMs = $waited
}
Write-Output ($result | ConvertTo-Json -Compress)
