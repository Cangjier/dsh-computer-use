# Build the user-mode client (out\vhfctl.exe), and nothing else.
#
# Why this is a separate script
# -----------------------------
# The virtual HID input channel is two halves with very different lifetimes:
#
#   the driver   installed into the driver store and copied to System32\drivers, so it survives a reboot,
#                a fresh checkout and a working-tree cleanup; once installed it is in the input stack from
#                boot and needs nothing to keep working
#
#   the client   a build product under components\vhfkey\out, which .gitignore excludes and `git clean -xdf`
#                therefore deletes
#
# So the machine can end up with a driver that is installed, running and perfectly usable, and no client to
# submit reports with. The plugin then reports `virtualmouse`/`virtualkbd` as unavailable and every action
# silently falls back to SendInput -- the failure this script exists to repair. That is not a hypothetical:
# it is the state this repository was found in.
#
# Repairing it needs none of the driver toolchain. The client includes only windows.h, setupapi.h and the
# shared vhfhid.h, and links against the Windows SDK; it needs no WDK package, no kernel headers, no KMDF
# version tables and no vhfkm.lib. Nor does it need a reboot or a driver reinstall, because the installed
# driver is already in the input stack and its device interface does not change when the client is rebuilt.
#
# This script therefore resolves its own toolchain rather than sharing build.ps1's. The duplication is the
# point: a client recovery must not be blocked by a missing WDK, and that -- not the client -- is what was
# actually deleted alongside it. Invoking build.ps1 for this would have failed on the WDK before reaching
# the client, which is exactly what happened the first time.
#
# Usage:
#   powershell -File components/vhfkey/build-client.ps1
#
# build.ps1 -ClientOnly calls this script, and its own step 4 does too, so the client is built by one piece
# of code rather than three.
#
# Encoding note: this file is deliberately ASCII-only, so Windows PowerShell 5.1 needs no BOM to read it.
# tests/encoding.test.mjs enforces a BOM on any .ps1 that does contain non-ASCII text; adding Chinese here
# means adding one.

$ErrorActionPreference = 'Stop'

$component = $PSScriptRoot
$output = Join-Path $component 'out'
$build = Join-Path $component 'build'
New-Item -ItemType Directory -Force -Path $output, $build | Out-Null

function Step($text) { Write-Output ''; Write-Output "=== $text ===" }

# ---------------------------------------------------------------------------------------------
Step '1. toolchain (compiler and Windows SDK only -- no WDK)'
# ---------------------------------------------------------------------------------------------

$cl = 'C:\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\cl.exe'
if (-not (Test-Path $cl)) {
  $found = Get-ChildItem 'C:\BuildTools' -Recurse -Filter 'cl.exe' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match 'Hostx64\\x64' } | Select-Object -First 1
  if ($null -eq $found) {
    throw 'cl.exe not found under C:\BuildTools; the Build Tools installation is incomplete'
  }
  $cl = $found.FullName
}
$binDir = Split-Path $cl -Parent
Write-Output "  compiler: $binDir"

$sdkInclude = 'C:\Program Files (x86)\Windows Kits\10\Include\10.0.26100.0'
$sdkLib = 'C:\Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0'
if (-not (Test-Path $sdkInclude)) { throw "Windows SDK include not found: $sdkInclude" }
if (-not (Test-Path $sdkLib)) { throw "Windows SDK lib not found: $sdkLib" }
Write-Output "  sdk include: $sdkInclude"
Write-Output "  sdk lib:     $sdkLib"

# CRC32 support for the environment: some SDK headers include crt headers that expect it.
$vcInclude = 'C:\BuildTools\VC\Tools\MSVC\14.44.35207\include'
if (-not (Test-Path $vcInclude)) {
  # The toolset version in the path above is the one this machine had; a different one is found rather
  # than assumed, because guessing this path wrong has already cost a build cycle here.
  $candidate = Get-ChildItem 'C:\BuildTools\VC\Tools\MSVC' -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'include' } |
    Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($null -eq $candidate) { throw 'MSVC include directory not found under C:\BuildTools' }
  $vcInclude = $candidate
}
Write-Output "  vc include:  $vcInclude"

# The MSVC library directory is not derived from the toolset path by counting parent hops: that path shape
# has already been guessed wrong once. It is located by looking for a known library instead.
$msvcLib = $null
foreach ($candidate in (Get-ChildItem 'C:\BuildTools\VC\Tools\MSVC' -Directory -ErrorAction SilentlyContinue)) {
  $lib = Join-Path $candidate.FullName 'lib\x64'
  if (Test-Path (Join-Path $lib 'libcmt.lib')) { $msvcLib = $lib; break }
}
if ($null -eq $msvcLib) {
  $found = Get-ChildItem 'C:\BuildTools\VC\Tools\MSVC' -Recurse -Filter 'libcmt.lib' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $msvcLib = $found.DirectoryName }
}
if ($null -eq $msvcLib) { throw 'MSVC x64 library directory not found (looked for libcmt.lib)' }
Write-Output "  msvc lib:    $msvcLib"

$sdkUmLib = Join-Path $sdkLib 'um\x64'
$sdkUcrtLib = Join-Path $sdkLib 'ucrt\x64'
if (-not (Test-Path (Join-Path $sdkUmLib 'setupapi.lib'))) {
  throw "setupapi.lib not found in $sdkUmLib; the Windows SDK libraries are incomplete"
}

# ---------------------------------------------------------------------------------------------
Step '2. compile the client'
# ---------------------------------------------------------------------------------------------

$clientSrc = Join-Path $component 'client'
$driverSrc = Join-Path $component 'driver'
$clientObj = Join-Path $build 'client'
New-Item -ItemType Directory -Force -Path $clientObj | Out-Null

# /utf-8 for the same reason the driver build uses it: the client includes vhfhid.h, whose comments are in
# Chinese, so without it the compiler reads them in the system code page and warns C4819 on every build.
$clientArgs = @(
  '/nologo', '/c', '/W3', '/WX-', '/Zi', '/MD', '/utf-8',
  "/I$(Join-Path $sdkInclude 'um')",
  "/I$(Join-Path $sdkInclude 'shared')",
  "/I$(Join-Path $sdkInclude 'ucrt')",
  "/I$clientSrc", "/I$driverSrc",
  "/I$vcInclude",
  "/Fo$clientObj\\",
  "/Fd$clientObj\vhfctl.pdb",
  (Join-Path $clientSrc 'vhfctl.cpp')
)
Write-Output '  compiling vhfctl.cpp ...'
& $cl @clientArgs 2>&1 | ForEach-Object { "    $_" }
if ($LASTEXITCODE -ne 0) {
  Write-Output ''
  Write-Output '  client compilation failed. The errors above name the offending construct.'
  exit 1
}

# ---------------------------------------------------------------------------------------------
Step '3. link the client'
# ---------------------------------------------------------------------------------------------

$link = Join-Path $binDir 'link.exe'
$exe = Join-Path $output 'vhfctl.exe'
$clientLinkArgs = @(
  '/nologo', '/SUBSYSTEM:CONSOLE', '/MACHINE:X64',
  "/LIBPATH:$sdkUmLib",
  "/LIBPATH:$sdkUcrtLib",
  "/LIBPATH:$msvcLib",
  "/OUT:$exe",
  '/DEBUG',
  (Join-Path $clientObj 'vhfctl.obj'),
  'setupapi.lib', 'kernel32.lib', 'user32.lib', 'advapi32.lib',
  'ucrt.lib', 'vcruntime.lib', 'msvcrt.lib'
)
Write-Output '  linking ...'
& $link @clientLinkArgs 2>&1 | ForEach-Object { "    $_" }
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $exe)) {
  Write-Output ''
  Write-Output '  client link failed. A missing symbol names the library that must be added.'
  exit 1
}
$exeInfo = Get-Item $exe
Write-Output "  built: $($exeInfo.FullName)  $([math]::Round($exeInfo.Length/1KB,1)) KB"

# ---------------------------------------------------------------------------------------------
Step '4. self-check: does the client reach the installed driver?'
# ---------------------------------------------------------------------------------------------
# This is the check that turns "a binary exists" into "the device channel is back". Building proves the
# toolchain works; only opening the driver's device interface proves the client and the installed driver
# still agree on the interface GUIDs and report layouts. The driver may have been built from a different
# source revision than this client, and this is where that would show up.
#
# The probe report is side-effect free by construction: it re-sends the pointer's current position and an
# all-zero keyboard report, so asking the question cannot move anything.

& $exe probe 2>&1 | ForEach-Object { "    $_" }
$probeExit = $LASTEXITCODE

Write-Output ''
switch ($probeExit) {
  0 {
    Write-Output '  OK: the client opened the driver''s device interface.'
    Write-Output '      The device channel is restored. No reboot, no driver reinstall.'
    Write-Output '      Confirm it actually produces input with: computer_env {action:"verify_pointer"}'
  }
  2 {
    Write-Output '  NOTE: the client built and runs, but no virtual device answered.'
    Write-Output '    That is a driver-side problem, not a client one: the driver is not installed, or installed'
    Write-Output '    and not started. Check: sc query vhfhid'
    Write-Output '    Installing it needs the WDK: build.ps1, then clean-install.ps1, then a reboot.'
  }
  default {
    Write-Output "  NOTE: probe exited $probeExit; see its output above."
  }
}

Write-Output ''
Write-Output '  client build: OK'

# The exit code reports whether the CLIENT built -- not whether the driver answered. build.ps1 calls this
# script in step 4, which on a fresh setup runs BEFORE the driver is installed, and a build that succeeded
# there must not be reported as a failure. Whether the device channel actually works is a separate question,
# answered by computer_env {action:"verify_pointer"} rather than by this script's status.
exit 0
