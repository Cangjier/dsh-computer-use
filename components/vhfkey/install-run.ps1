﻿# Install the virtual HID keyboard, in the order that matters.
#
# Two driver defects were found by crashing this machine, and both are now checked before anything is
# loaded:
#
#   1. the image was linked without /DLL, so it was an EXECUTABLE IMAGE rather than a DLL;
#   2. it was built against KMDF 1.35 while the system provides 1.31, so the first framework call
#      dereferenced a null function table.
#
# The published driver package is replaced before the device node is created, because a stale package in
# the driver store is what the device would otherwise bind to.

param([switch]$VerifyOnly)

$ErrorActionPreference = 'Continue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$component = Join-Path $root 'components\vhfkey'
$driverDir = Join-Path $component 'driver'
$sys = Join-Path $driverDir 'vhfhid.sys'
$log = Join-Path $component 'install-run.log'

function Say($text) {
  Write-Output $text
  Add-Content -Path $log -Value $text -Encoding UTF8
}
Set-Content -Path $log -Value "install run $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" -Encoding UTF8

function Get-KmdfMinor {
  $f = Join-Path $env:SystemRoot 'System32\drivers\Wdf01000.sys'
  $v = (Get-Item $f).VersionInfo.FileVersion
  return [int]([regex]::Match($v, '^\d+\.(\d+)').Groups[1].Value)
}

Say ''
Say '=== 1. verify the image before installing anything ==='
$image = [System.IO.File]::ReadAllBytes($sys)
$pe = [BitConverter]::ToInt32($image, 0x3C)
$chars = [BitConverter]::ToUInt16($image, $pe + 0x16)
$machine = [BitConverter]::ToUInt16($image, $pe + 4)
$isDll = ($chars -band 0x2000) -ne 0
Say "  machine 0x$($machine.ToString('X4'))   characteristics 0x$($chars.ToString('X4'))   DLL=$isDll"

$mapTable = [regex]::Match((Get-Content (Join-Path $component 'out\vhfhid.map') -Raw), 'WdfFunctions_(\d{5})')
$linkedMinor = if ($mapTable.Success) { [int]$mapTable.Groups[1].Value.Substring(2) } else { -1 }
$sysMinor = Get-KmdfMinor
Say "  KMDF linked=$linkedMinor  system=$sysMinor"

if (-not $isDll -or $machine -ne 0x8664 -or $linkedMinor -lt 0 -or $linkedMinor -gt $sysMinor) {
  Say ''
  Say '  REFUSING TO INSTALL: the image fails a check that previously caused a bugcheck.'
  exit 6
}
Say '  all checks pass'

if ($VerifyOnly) { exit 0 }

Say ''
Say '=== 2. remove any existing driver package, then the devices ==='
# The package goes first, and the order is the whole point. Uninstalling the package is what releases the
# device nodes: while it is installed they refuse to be removed, because the service still holds them.
# Removing the devices first, which this script used to do, therefore failed every time and left the old nodes
# behind - so each install added two more, and the machine accumulated four before anyone noticed.
$enum = & pnputil /enum-drivers 2>&1 | Out-String
foreach ($block in ($enum -split "(?m)^\s*$" | Where-Object { $_ -match 'vhfkey|vhfhid' })) {
  $name = ([regex]::Match($block, 'Published Name:\s*(\S+)')).Groups[1].Value
  if ($name) {
    Say "  deleting package $name"
    Say ((& pnputil /delete-driver $name /uninstall /force 2>&1) -join "`n")
  }
}
Start-Sleep -Seconds 2

# Now the nodes, including the virtual HID children a stale node leaves behind. Those orphans matter: the
# client opens the first interface it finds, so it can end up talking to one whose reports go nowhere, and the
# symptom is a device that reports OK and does nothing.
$devices = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object {
  ($_.InstanceId -like 'ROOT\HIDCLASS*' -and $_.FriendlyName -like '*Virtual HID*') -or
  $_.InstanceId -like 'VHF\*' -or
  $_.InstanceId -like 'HID\*VHF*' -or
  $_.InstanceId -like 'HID\VID_1234*'
})
foreach ($d in $devices) {
  Say "  removing device $($d.InstanceId)"
  Say ((& pnputil /remove-device $d.InstanceId 2>&1) -join "`n")
}
Start-Sleep -Seconds 2

$leftovers = @(Get-ChildItem 'C:\Windows\System32\DriverStore\FileRepository' -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'vhfkey*' -or $_.Name -like 'vhfhid*' })
if ($leftovers.Count -gt 0) {
  Say "  removing $($leftovers.Count) leftover store director(ies)"
  foreach ($l in $leftovers) { Remove-Item $l.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}
Say "  store is clean: $((@(Get-ChildItem 'C:\Windows\System32\DriverStore\FileRepository' -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'vhfkey*' -or $_.Name -like 'vhfhid*' })).Count -eq 0)"

# Refuse rather than install on top of a node that would not go away. A stale node and a fresh one are
# indistinguishable to the client, so installing anyway is how a device that reports OK and does nothing gets
# created in the first place.
$left = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object {
  $_.FriendlyName -like '*Virtual HID*' -or $_.InstanceId -like 'VHF\*'
})
if ($left.Count -gt 0) {
  Say ''
  Say "  REFUSING TO INSTALL: $($left.Count) node(s) are still present after the package was deleted."
  foreach ($d in $left) { Say "    $($d.InstanceId)  [$($d.Status)]" }
  Say '  Remove them (or reboot) and run clean-install.ps1 again.'
  exit 7
}
Say '  no device node left behind'

# The binary the INF installs is the one in the driver directory, which is not where the build writes its
# output. A mismatch there has already sent a stale, crashing binary to the driver store twice, so the two
# are compared before anything is published.
#
# The staged file is restored from the build output first. Signing appends about 1.4 KB, so a driver
# directory left over from a previous run holds a signed copy that can never equal a fresh build — and a
# check that compares them would refuse every time. Restoring makes the comparison meaningful and also
# guarantees the staged binary is this build's.
Say ''
Say '  restoring the staged binary from the build output:'
$built = Join-Path $component 'out\vhfhid.sys'
$staged = Join-Path $driverDir 'vhfhid.sys'
if (-not (Test-Path $built)) { Say '  no build output; run build.ps1 first'; exit 5 }
Copy-Item $built $staged -Force
$builtHash = (Get-FileHash $built -Algorithm SHA256).Hash
$stagedHash = (Get-FileHash $staged -Algorithm SHA256).Hash
Say "    out:    $((Get-Item $built).Length) bytes  sha $($builtHash.Substring(0,16))"
Say "    staged: $((Get-Item $staged).Length) bytes  sha $($stagedHash.Substring(0,16))"
if ($builtHash -ne $stagedHash) {
  Say ''
  Say '  REFUSING TO INSTALL: the staged binary is not the one that was built.'
  exit 6
}
Say '    match (unsigned)'

Say ''
Say '=== 3. sign the package ==='
# Order matters: the catalog covers the binary, so it is generated while the binary is still unsigned and
# both are then signed together. Doing this the other way round leaves a catalog that does not match the
# binary, and the package is rejected with "The third-party INF does not contain digital signature
# information".
$inf2cat = Get-ChildItem (Join-Path $root 'vendor\wdk\tools\c\bin') -Recurse -Filter 'Inf2Cat.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $inf2cat) { Say '  Inf2Cat.exe not found; the catalog cannot be generated'; exit 5 }
$cat = Join-Path $driverDir 'vhfhid.cat'
Remove-Item $cat -Force -ErrorAction SilentlyContinue
Say '  generating the catalog:'
Say ((& $inf2cat.FullName /driver:"$driverDir" /os:10_X64 2>&1 | Select-Object -Last 3) -join "`n")
if (-not (Test-Path $cat)) { Say '  catalog generation failed'; exit 6 }

$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match 'x64' } | Select-Object -First 1
if ($null -eq $signtool) { Say '  signtool.exe not found'; exit 5 }
foreach ($file in @($staged, $cat)) {
  $signed = & $signtool.FullName sign /v /fd SHA256 /a /s My /n 'VhfKeyTest' $file 2>&1
  $ok = ($signed | Select-String -Pattern 'Successfully signed') -ne $null
  Say "  $(Split-Path $file -Leaf): $(if ($ok) { 'signed' } else { 'SIGNING FAILED' })"
  if (-not $ok) { Say (($signed | Select-Object -Last 3) -join "`n"); exit 6 }
}
# Signing appends the signature, so the file that was hash-checked above is no longer byte-identical. The
# size grows by roughly 1.4 KB, which is worth stating because an earlier session mistook a signed 18,800
# byte binary for an unsigned 17,408 byte one and concluded the wrong build was installed.
Say "  note: signing grew the binary from $((Get-Item $built).Length) to $((Get-Item $staged).Length) bytes"

Say ''
Say '=== 4. publish the driver package ==='
Say ((& pnputil /add-driver (Join-Path $driverDir 'vhfhid.inf') /install 2>&1) -join "`n")

Say ''
Say '=== 5. confirm the store holds the verified build ==='
$store = @(Get-ChildItem 'C:\Windows\System32\DriverStore\FileRepository' -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'vhfkey*' -or $_.Name -like 'vhfhid*' })
foreach ($s in $store) {
  foreach ($f in (Get-ChildItem $s.FullName -Filter '*.sys')) {
    $b = [System.IO.File]::ReadAllBytes($f.FullName)
    $p = [BitConverter]::ToInt32($b, 0x3C)
    $c = [BitConverter]::ToUInt16($b, $p + 0x16)
    $dll = ($c -band 0x2000) -ne 0
    Say "  $($s.Name): $($f.Length) bytes  DLL=$dll"
    if (-not $dll) { Say '  REFUSING TO CONTINUE: the store holds a non-DLL binary'; exit 6 }
  }
}

Say ''
Say '=== 6. create the device nodes ==='
# One node per virtual device. The nodes share a driver binary and a service, and each creates exactly one
# virtual HID device — the keyboard for root\vhfhidkey, the mouse for root\vhfhidmouse. Creating both from a
# single node is what an earlier version did, and it faulted inside the framework callback.
$devcon = Get-ChildItem (Join-Path $root 'vendor\wdk\tools') -Recurse -Filter 'devcon.exe' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match 'x64' } | Select-Object -First 1
if ($null -eq $devcon) { Say '  devcon.exe not found'; exit 4 }
foreach ($node in @('root\vhfhidkey', 'root\vhfhidmouse')) {
  Say "  $node"
  $devconOut = & $devcon.FullName install (Join-Path $driverDir 'vhfhid.inf') $node 2>&1
  Say "    exit code: $LASTEXITCODE"
  Say (($devconOut | ForEach-Object { "    $_" }) -join "`n")
}

Say ''
Say '=== 7. result ==='
Start-Sleep -Seconds 3
$after = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like '*Virtual HID*' -or ($_.InstanceId -like 'ROOT\HIDCLASS*' -and $_.FriendlyName) })
if ($after.Count -gt 0) {
  foreach ($d in $after) {
    Say "  $($d.FriendlyName)  [$($d.Status)]  problem=$($d.ProblemDescription)"
    Say "    instance: $($d.InstanceId)"
  }
} else {
  Say '  no device appeared'
}
$svc = Get-CimInstance Win32_SystemDriver -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'vhfhid' }
if ($svc) { Say "  service vhfhid: state=$($svc.State) start=$($svc.StartMode)" } else { Say '  service vhfhid: not registered' }
Say ''
Say "  log: $log"
