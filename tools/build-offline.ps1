# Build an offline, self-contained copy of dsh-computer-use.
#
# What "offline" changes
# ----------------------
# A normal install expects a machine with a home directory to put ~/.dsh-plugins in, a network at the
# moment something is first used, and a sibling checkout of the other plugins in the family. An offline
# copy travels with the binaries instead: nothing has to be fetched, and nothing has to be installed
# per-user before the first tool call works.
#
# Where the dependencies go follows the resolution rule in src\core\home.mjs: **the plugin directory is
# asked first, the shared directory is the fallback.** So the bundle is written INTO the plugin
# directory, where the plugin looks before it ever consults ~/.dsh-plugins:
#
#   <OutDir>\dsh-computer-use\          the plugin package, installable as it stands
#     index.mjs, src\, components\, tests\, docs\, README.md
#     ffmpeg\bin\                      ffmpeg.exe / ffprobe.exe, shared by the family (dsh-ffmpeg owns it)
#     ocr\rapidocr-json\               the offline OCR engine, with its 7zr.exe under tools\ (dsh-ocr)
#     models\yolo\ models\yamnet\      the family's shared ONNX models (screen-recorder, video-audio)
#     models\u2netp\
#     lib\onnxruntime-web\             the ONNX WASM runtime, shared by matting, audio events, the detector
#   <OutDir>\README-OFFLINE.md         how to install and verify the package
#   <OutDir>\manifest.json             every bundled file with its size and SHA-256
#   <OutDir>\rebuild-offline.ps1       this script, so the package can refresh itself
#
# The plugin directory keeps its own name because the plugin derives its project root from its own
# location and its tests assert that name: a copy renamed to something else fails its own suite.
#
# A plugin that would rather keep a tidy root can move the four dependency directories into
# <plugin>\vendor\ instead: that is the second place looked in, and it is where the family kept them
# before the shared directory existed. Nothing in this script depends on either choice.
#
# What is deliberately not copied:
#   obs\                    466 MB of OBS, owned by dsh-screen-recorder; this plugin never reads it
#   computer-use\           the per-user scripts library and tray evidence: user data, not a dependency
#   tmp\, .git\             scratch and history
#
# Usage:
#   powershell -File tools/build-offline.ps1
#   powershell -File tools/build-offline.ps1 -OutDir D:\dsh-computer-use-offline -Force
#   powershell -File tools/build-offline.ps1 -SharedHome \\host\share\.dsh-plugins
#
# Running it from inside a built package (rebuild-offline.ps1) refreshes that package's dependency
# directories and manifest.json in place, leaving the plugin's own source files alone.
#
# This file is ASCII-only on purpose: it has to run under Windows PowerShell 5.1, which reads a BOM-less
# script as ANSI and would mangle a non-ASCII literal. (The repository's own rule is the same one: a
# PowerShell script with non-ASCII text has to carry a UTF-8 BOM, and encoding.test.mjs checks it.)
# Everything meant to be read as prose lives in docs\offline-deploy.md, which this script copies.

[CmdletBinding()]
param(
    # Where the package is written. Defaults to the Desktop.
    [string]$OutDir = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'dsh-computer-use-offline'),

    # The shared directory the dependencies are copied out of.
    [string]$SharedHome = (Join-Path $env:USERPROFILE '.dsh-plugins'),

    # The plugin checkout to pack. Empty = find it from this script's own location.
    [string]$PluginRoot = '',

    # Overwrite an existing package instead of refusing.
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

# The directory name the plugin package must keep: Home.mjs derives the project root from the plugin's
# own location, and tests\plugin.test.mjs asserts this name.
$PLUGIN_DIR_NAME = 'dsh-computer-use'

# The plugin's own files. The dependency directories are built below, and `tmp\` is scratch.
$PLUGIN_FILES = @('index.mjs', 'package.json', 'cordis.patch.yml', 'LICENSE', 'README.md', '.gitignore', '.gitattributes')
$PLUGIN_DIRS = @('src', 'docs', 'components', 'tests')

# The shared trees that travel inside the plugin directory, in the order a reader should think about
# them. These names are also the names the shared directory itself uses, so pointing DSH_PLUGIN_HOME at
# the built plugin directory works for the rest of the family as well.
$DEP_TREES = @('ffmpeg', 'ocr', 'models', 'lib')

function Write-Step {
    param([string]$Text)
    Write-Host ("==> " + $Text)
}

function Resolve-PluginRoot {
    param([string]$Start)

    # Three layouts are possible: this script sits in <plugin>\tools\ (the checkout), at the root of a
    # package whose subdirectory is the plugin (the offline layout), or inside the plugin directory
    # itself (a built package).
    $candidates = @(
        $Start,
        (Join-Path $Start $PLUGIN_DIR_NAME),
        (Split-Path -Parent $Start),
        (Join-Path (Split-Path -Parent $Start) $PLUGIN_DIR_NAME)
    )
    foreach ($candidate in $candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
        if ((Test-Path (Join-Path $candidate 'index.mjs')) -and (Test-Path (Join-Path $candidate 'src\core\home.mjs'))) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    throw "Cannot find the plugin root (needs index.mjs and src\core\home.mjs): looked around $Start. Pass -PluginRoot."
}

function Get-TreeStats {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) { return [pscustomobject]@{ files = 0; bytes = 0 } }
    $items = @(Get-ChildItem -LiteralPath $Path -Recurse -File -Force)
    $bytes = 0
    foreach ($item in $items) { $bytes += $item.Length }
    return [pscustomobject]@{ files = $items.Count; bytes = $bytes }
}

# The plugin's own files: everything under its root except the dependency directories and scratch.
function Get-PluginStats {
    param([string]$Root)

    if (-not (Test-Path -LiteralPath $Root)) { return [pscustomobject]@{ files = 0; bytes = 0 } }
    $skip = @((Join-Path $Root 'tmp'))
    foreach ($name in $DEP_TREES) { $skip += (Join-Path $Root $name) }
    $items = @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force | Where-Object {
        $path = $_.FullName
        $keep = $true
        foreach ($prefix in $skip) { if ($path.StartsWith($prefix)) { $keep = $false } }
        $keep
    })
    $bytes = 0
    foreach ($item in $items) { $bytes += $item.Length }
    return [pscustomobject]@{ files = $items.Count; bytes = $bytes }
}

function Format-Size {
    param([long]$Bytes)
    return ("{0:N1} MB" -f ($Bytes / 1MB))
}

function Copy-Tree {
    param([string]$From, [string]$To)

    Write-Step ("copy " + $From + " -> " + $To)
    if (Test-Path -LiteralPath $To) { Remove-Item -LiteralPath $To -Recurse -Force }
    New-Item -ItemType Directory -Path $To -Force | Out-Null
    # -Path, not -LiteralPath: the trailing * is what makes Copy-Item copy the *contents* of the
    # directory rather than the directory itself nested one level deeper.
    Copy-Item -Path (Join-Path $From '*') -Destination $To -Recurse -Force

    $source = Get-TreeStats -Path $From
    $copied = Get-TreeStats -Path $To
    if ($copied.files -ne $source.files -or $copied.bytes -ne $source.bytes) {
        throw ("Incomplete copy: " + $From + " has " + $source.files + " files / " + $source.bytes + " bytes, " +
               "the copy has " + $copied.files + " / " + $copied.bytes)
    }
    Write-Host ("    " + $copied.files + " files, " + (Format-Size $copied.bytes))
    return $copied
}

function New-Manifest {
    param([string]$PackageRoot, [string]$PluginDir, [string]$PluginSource, [string]$SharedSource, [object[]]$Trees)

    $files = @()
    foreach ($tree in $Trees) {
        $treeRoot = Join-Path $PluginDir $tree.name
        foreach ($entry in (Get-ChildItem -LiteralPath $treeRoot -Recurse -File -Force | Sort-Object FullName)) {
            $relative = $entry.FullName.Substring($PackageRoot.Length + 1).Replace('\', '/')
            $hash = (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
            $files += [ordered]@{
                path   = $relative
                bytes  = $entry.Length
                sha256 = $hash
            }
        }
    }

    $treeRows = @()
    foreach ($tree in $Trees) {
        $stats = Get-TreeStats -Path (Join-Path $PluginDir $tree.name)
        $treeRows += [ordered]@{ name = $tree.name; files = $stats.files; bytes = $stats.bytes }
    }

    # Read as UTF-8 explicitly: package.json is UTF-8 without a BOM and carries Chinese prose, and
    # Windows PowerShell 5.1 reads a BOM-less file as ANSI, which turns that prose into invalid JSON.
    $packageText = [System.IO.File]::ReadAllText((Join-Path $PluginDir 'package.json'), [System.Text.Encoding]::UTF8)
    $package = $packageText | ConvertFrom-Json

    $pluginStats = Get-PluginStats -Root $PluginDir

    $manifest = [ordered]@{
        name            = 'dsh-computer-use-offline'
        pluginName      = 'dsh-computer-use'
        version         = $package.version
        createdAt       = (Get-Date).ToString('o')
        layout          = 'plugin in ' + $PLUGIN_DIR_NAME + '\; shared dependencies bundled inside the plugin directory'
        pluginDir       = (Split-Path -Leaf $PluginDir)
        pluginSource    = $PluginSource
        sharedSource    = $SharedSource
        resolutionOrder = @(
            '<plugin> (the bundled directories below, through this one)',
            '<plugin>\vendor',
            'DSH_PLUGIN_HOME (or ~\.dsh-plugins) as the fallback'
        )
        plugin          = [ordered]@{ files = $pluginStats.files; bytes = $pluginStats.bytes }
        bundled         = [ordered]@{ trees = $treeRows; files = $files }
        excluded        = @(
            'obs (owned by dsh-screen-recorder)',
            'computer-use (per-user scripts library and tray evidence)',
            'tmp, .git'
        )
    }

    $manifestPath = Join-Path $PackageRoot 'manifest.json'
    $json = $manifest | ConvertTo-Json -Depth 8
    [System.IO.File]::WriteAllText($manifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Step ("write " + $manifestPath)
}

# --- resolve inputs -------------------------------------------------------------------------------

if ([string]::IsNullOrWhiteSpace($PluginRoot)) { $PluginRoot = Resolve-PluginRoot -Start $PSScriptRoot }
if (-not (Test-Path -LiteralPath $PluginRoot)) { throw ("Plugin directory does not exist: " + $PluginRoot) }
$PluginRoot = (Resolve-Path -LiteralPath $PluginRoot).Path

if (-not (Test-Path -LiteralPath $SharedHome)) { throw ("Shared directory does not exist: " + $SharedHome + ". Pass -SharedHome, or download the dependencies first with the dsh-ocr / dsh-ffmpeg install actions.") }
$SharedHome = (Resolve-Path -LiteralPath $SharedHome).Path

# Everything below works on absolute paths, so a relative -OutDir cannot be mistaken for the plugin
# root or for something inside it.
$outFull = [System.IO.Path]::GetFullPath($OutDir)
$outExists = Test-Path -LiteralPath $outFull
$inPlace = $false

if ($outExists) {
    $outFull = (Resolve-Path -LiteralPath $outFull).Path

    # Deletes below are recursive, so the target has to be a real directory of its own: not a drive root.
    if ([string]::IsNullOrEmpty((Split-Path -Leaf $outFull)) -or (Split-Path -Parent $outFull) -eq $outFull) {
        throw ("Refusing to build a package on a drive root: " + $outFull)
    }
}
$pluginOut = Join-Path $outFull $PLUGIN_DIR_NAME

if ($outExists) {
    if ($pluginOut -eq $PluginRoot -or $PluginRoot.StartsWith($pluginOut + '\')) {
        # Rebuilding a package that already exists: refresh the dependency directories and the manifest,
        # leave the plugin's own files alone (they are the thing being packaged, not a product of this
        # script).
        $inPlace = $true
        Write-Step "In-place rebuild: $outFull already holds the plugin, so only the dependency directories and the manifest are refreshed."
    } elseif ($pluginOut.StartsWith($PluginRoot + '\')) {
        throw ("The target plugin directory is inside the source plugin directory, so the copy would nest into itself: " + $pluginOut + ". Choose another -OutDir.")
    } elseif (-not $Force) {
        $existing = @(Get-ChildItem -LiteralPath $outFull -Force)
        if ($existing.Count -gt 0) {
            throw ("Target directory is not empty: " + $outFull + ". Pass -Force to replace it, or choose another -OutDir.")
        }
    }
}

Write-Host "plugin : $PluginRoot"
Write-Host "shared : $SharedHome"
Write-Host "out    : $outFull"
Write-Host "layout : plugin in $PLUGIN_DIR_NAME\, dependencies inside the plugin directory"

if (-not $inPlace) {
    if (Test-Path -LiteralPath $outFull) { Remove-Item -LiteralPath $outFull -Recurse -Force }
    New-Item -ItemType Directory -Path $pluginOut -Force | Out-Null

    # --- the plugin itself ------------------------------------------------------------------------

    Write-Step "pack the plugin into $pluginOut"
    foreach ($name in $PLUGIN_FILES) {
        $source = Join-Path $PluginRoot $name
        if (-not (Test-Path -LiteralPath $source)) { continue }
        Copy-Item -LiteralPath $source -Destination (Join-Path $pluginOut $name) -Force
    }
    foreach ($name in $PLUGIN_DIRS) {
        $source = Join-Path $PluginRoot $name
        if (-not (Test-Path -LiteralPath $source)) { Write-Host ("    skip " + $name + " (not present)"); continue }
        Copy-Tree -From $source -To (Join-Path $pluginOut $name) | Out-Null
    }
}

# --- the dependencies, inside the plugin directory -------------------------------------------------

$trees = @()
foreach ($name in $DEP_TREES) {
    $source = Join-Path $SharedHome $name
    if (-not (Test-Path -LiteralPath $source)) {
        Write-Warning ("The shared directory has no " + $name + ", skipping: " + $source)
        continue
    }
    $stats = Copy-Tree -From $source -To (Join-Path $pluginOut $name)
    $trees += [pscustomobject]@{ name = $name; files = $stats.files; bytes = $stats.bytes }
}

$total = [pscustomobject]@{ files = 0; bytes = 0 }
foreach ($tree in $trees) { $total.files += $tree.files; $total.bytes += $tree.bytes }
Write-Host ("    dependencies total: " + $total.files + " files, " + (Format-Size $total.bytes))

# --- docs and the rebuild script ------------------------------------------------------------------

$deployDoc = Join-Path (Join-Path $PluginRoot 'docs') 'offline-deploy.md'
$deployTarget = Join-Path $outFull 'README-OFFLINE.md'
if (Test-Path -LiteralPath $deployDoc) {
    Copy-Item -LiteralPath $deployDoc -Destination $deployTarget -Force
    Write-Step ("write " + $deployTarget)
} else {
    Write-Warning ("Missing document " + $deployDoc)
}

$self = Join-Path $PluginRoot 'tools\build-offline.ps1'
if (-not (Test-Path -LiteralPath $self)) { $self = $PSCommandPath }
if (Test-Path -LiteralPath $self) {
    $selfTarget = Join-Path $outFull 'rebuild-offline.ps1'
    # When this runs from inside a package, source and destination are the same file: Copy-Item refuses
    # to copy an item onto itself, and there is nothing to do anyway.
    if ((Resolve-Path -LiteralPath $self).Path -ne $selfTarget) {
        Copy-Item -LiteralPath $self -Destination $selfTarget -Force
    }
}

# --- manifest -------------------------------------------------------------------------------------

New-Manifest -PackageRoot $outFull -PluginDir $pluginOut -PluginSource $PluginRoot -SharedSource $SharedHome -Trees $trees

# --- summary --------------------------------------------------------------------------------------

$pluginStats = Get-PluginStats -Root $pluginOut
Write-Host ""
Write-Host "Package written to: $outFull"
Write-Host ("  plugin " + $PLUGIN_DIR_NAME + "\: " + $pluginStats.files + " files / " + (Format-Size $pluginStats.bytes) + " (its own files)")
Write-Host ("  dependencies inside it: " + $total.files + " files / " + (Format-Size $total.bytes))
foreach ($tree in $trees) {
    Write-Host ("    " + $tree.name.PadRight(9) + (Format-Size $tree.bytes).PadLeft(10) + "  " + $tree.files + " files")
}
Write-Host ""
Write-Host "Next: read README-OFFLINE.md (install, verify, and the resolution order)."
