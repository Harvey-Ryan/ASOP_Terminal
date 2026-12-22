<#
.SYNOPSIS
  Makes ASOP's game data from your own Star Citizen install and pushes it to
  your copy of scunpacked-data on GitHub. Only files that changed are committed
  and pushed, and ASOP's sync then downloads only those files.

.DESCRIPTION
  The same pipeline StarCitizenWiki uses for scunpacked-data:
    1. Reads the game build from LIVE\build_manifest.id ("4.10.3-LIVE.13165946").
       Stops if that build is already the latest commit (unless -Force).
    2. Extracts the game's XML/INI/socpak files with unp4k and unforge
       (dolkensp/unp4k v5.0.5).
    3. Turns them into scunpacked JSON with octfx/scdatadumper (Docker).
    4. Mirrors the result into your local clone of the data repo, commits only
       what changed with the build as the message, and pushes.
  When no file changed, only an empty commit naming the build is pushed. Safety stops: more than
  -MaxDeleteShare of the files would be deleted, or more than -MaxChangeShare
  changed (a broken extraction looks like that); -Force goes past them.

  Setup once (docs: scripts/scdata/README.md):
    - Fork StarCitizenWiki/scunpacked-data on GitHub and clone your fork
      (-DataRepo). Forking keeps the commit ASOP holds, so the switch over only
      downloads what changed.
    - Unzip unp4k-suite-win-x64 v5.0.5 (-Unp4kDir).
    - Docker Desktop running.

.EXAMPLE
  .\update-scdata.ps1 -DataRepo D:\scdata\scunpacked-data -Unp4kDir D:\tools\unp4k
.EXAMPLE
  .\update-scdata.ps1 -DataRepo D:\scdata\scunpacked-data -Unp4kDir D:\tools\unp4k -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $DataRepo,
  [Parameter(Mandatory)] [string] $Unp4kDir,
  [string] $GameDir = 'C:\Program Files\Roberts Space Industries\StarCitizen\LIVE',
  [string] $WorkDir = (Join-Path $env:LOCALAPPDATA 'ASOP\scdata'),
  [string] $DumperRepo = 'https://github.com/octfx/scdatadumper.git',
  [string] $Build,              # override the build name read from the game
  [double] $MaxChangeShare = 0.6,
  [double] $MaxDeleteShare = 0.1,
  [switch] $Force,              # run even if the build is already pushed; pass the safety stops
  [switch] $DryRun,             # do everything except commit and push
  [switch] $KeepExtract         # keep the extracted game files (several GB) for a quicker re-run
)

$ErrorActionPreference = 'Stop'
function Step($msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }
function Run($exe, [string[]] $argv, $where) {
  Push-Location $where
  try {
    & $exe @argv
    if ($LASTEXITCODE -ne 0) { throw "$exe $($argv -join ' ') failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
}

# ── 1. Which build ──────────────────────────────────────────────────────────
Step 'Game build'
$p4k = Join-Path $GameDir 'Data.p4k'
if (-not (Test-Path $p4k)) { throw "No Data.p4k in $GameDir (use -GameDir)." }
if (-not $Build) {
  $manifest = Join-Path $GameDir 'build_manifest.id'
  if (-not (Test-Path $manifest)) { throw "No build_manifest.id in $GameDir; give the build with -Build." }
  $d = (Get-Content $manifest -Raw | ConvertFrom-Json).Data
  $version = if ($d.Branch -match '(\d+\.\d+(?:\.\d+)?)') { $Matches[1] } else { $null }
  $number = @($d.RequestedP4ChangeNum, $d.BuildId) | Where-Object { $_ } | Select-Object -First 1
  if (-not $version -or -not $number) { throw "Couldn't read the build from $manifest; give it with -Build (e.g. 4.10.3-LIVE.13165946)." }
  $channel = (Split-Path $GameDir -Leaf).ToUpper()
  $Build = "$version-$channel.$number"
}
Write-Host "Build: $Build"

if (-not (Test-Path (Join-Path $DataRepo '.git'))) { throw "$DataRepo isn't a git clone of your data repo." }
# Windows PowerShell turns a native command's redirected stderr into an error
# under 'Stop', so the checks that silence it run under 'Continue'.
function Quiet([scriptblock] $block) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $block 2>$null } finally { $ErrorActionPreference = $old }
}
$last = Quiet { git -C $DataRepo log -1 --format=%s }
if ($last -eq $Build -and -not $Force) {
  Write-Host "Your data repo already has $Build. Nothing to do (use -Force to rebuild it)." -ForegroundColor Green
  exit 0
}

# ── 2. Extract the game files ───────────────────────────────────────────────
Step 'Tools'
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
$unp4k = Join-Path $Unp4kDir 'unp4k.exe'
$unforge = @('unforge.cli.exe', 'unforge.exe') | ForEach-Object { Join-Path $Unp4kDir $_ } | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not (Test-Path $unp4k) -or -not $unforge) { throw "unp4k.exe and unforge(.cli).exe not found in $Unp4kDir (unp4k v5.0.5, win-x64)." }
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Docker is not installed or not on PATH.' }
Quiet { docker info } | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Docker is not running: start Docker Desktop and wait until it says Engine running.' }

$dumper = Join-Path $WorkDir 'scdatadumper'
if (Test-Path (Join-Path $dumper '.git')) {
  git -C $dumper pull --ff-only --quiet
} else {
  git clone --quiet --depth 1 $DumperRepo $dumper
}
Write-Host "scdatadumper at $(git -C $dumper log -1 --format='%h %cs')"
# The dumper's own image lacks PHP's zip extension (it reads .socpak files with
# ZipArchive) and caps PHP at 2 GB. Build from a copy of its Dockerfile with
# both fixed, through a compose override, so its files stay untouched.
# Line by line: git on Windows may check the Dockerfile out with CRLF endings.
$zip = 'RUN apt-get update && apt-get install -y --no-install-recommends libzip-dev && docker-php-ext-install zip && rm -rf /var/lib/apt/lists/*'
$lines = [System.Collections.Generic.List[string]]::new()
foreach ($line in (Get-Content (Join-Path $dumper 'Dockerfile'))) {
  $lines.Add(($line -replace 'memory_limit = \d+[KMG]?', 'memory_limit = -1'))
  if ($line -match '^FROM php:') { $lines.Add($zip) }
}
$dockerfile = ($lines -join "`n") + "`n"
if ($dockerfile -notmatch 'docker-php-ext-install zip') { throw "Couldn't add PHP's zip extension to the dumper's Dockerfile (no 'FROM php:' line?)." }
[IO.File]::WriteAllText((Join-Path $dumper 'Dockerfile.asop'), $dockerfile)
[IO.File]::WriteAllText((Join-Path $dumper 'compose.override.yaml'), "services:`n  scdatadumper:`n    build:`n      dockerfile: Dockerfile.asop`n")

$import = Join-Path $dumper 'import'
$export = Join-Path $dumper 'export'
Step "Extracting from $p4k (takes a while)"
# A fresh import each time: the dumper refuses to rebuild a tree it didn't make.
if (Test-Path $import) { Remove-Item -Recurse -Force $import }
New-Item -ItemType Directory -Force -Path $import | Out-Null
foreach ($filter in '*.xml', '*.ini', '*.socpak') { Run $unp4k @($p4k, $filter) $import }
Run $unforge @('.') $import
if (Test-Path (Join-Path $import 'Data\Game2.xml')) { throw 'Data\Game2.xml exists: this is an older unp4k. Use v5.0.5.' }

# ── 3. Game files → scunpacked JSON ─────────────────────────────────────────
Step 'Making the JSON (scdatadumper)'
if (Test-Path $export) { Remove-Item -Recurse -Force $export }
New-Item -ItemType Directory -Force -Path $export | Out-Null
Run docker @('compose', 'up', '-d', '--build', '--force-recreate') $dumper
try {
  $modules = Quiet { docker compose --project-directory $dumper exec -T scdatadumper php -m }
  if (-not ($modules -contains 'zip')) { throw "The dumper's PHP has no zip extension; it can't read .socpak files." }
  Run docker @('compose', 'exec', '-T', 'scdatadumper', 'php', 'cli.php', 'load:data', 'import', 'export', '--overwrite') $dumper
} finally {
  Run docker @('compose', 'down') $dumper
}
$made = (Get-ChildItem -Recurse -File -Filter *.json $export | Measure-Object).Count
if ($made -lt 1000) { throw "The dumper made only $made JSON files; something went wrong (see its output above)." }
Write-Host "$made JSON files made"

# ── 4. Only what changed into the data repo ─────────────────────────────────
Step 'Comparing with your data repo'
git -C $DataRepo config core.autocrlf false   # byte-for-byte: no line-ending rewrites
git -C $DataRepo pull --ff-only --quiet
# Mirror: new and changed files copied, files the dumper no longer makes removed.
# Files with the same size and time are skipped by robocopy; git then decides on content.
robocopy $export $DataRepo /MIR /XD .git /XF .gitattributes README.md LICENSE /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copying into $DataRepo failed (robocopy $LASTEXITCODE)." }
git -C $DataRepo add -A
$status = @(git -C $DataRepo diff --cached --name-status)
$tracked = (git -C $DataRepo ls-files | Measure-Object).Count
$added = @($status | Where-Object { $_ -like 'A*' }).Count
$changed = @($status | Where-Object { $_ -like 'M*' }).Count
$removed = @($status | Where-Object { $_ -like 'D*' }).Count
Write-Host "Changed: $changed, added: $added, removed: $removed (of $tracked files)"

if ($status.Count -eq 0) {
  # Same data, new build: an empty commit records the build, so ASOP shows it
  # (its sync downloads nothing) and the next run knows it's done.
  if ($DryRun) { Write-Host 'Dry run: no data changed.' -ForegroundColor Yellow }
  else {
    git -C $DataRepo commit --quiet --allow-empty -m $Build
    git -C $DataRepo push --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Push failed.' }
    Write-Host "No data changed; recorded $Build (nothing to download)." -ForegroundColor Green
  }
} else {
  $stop = $null
  if ($tracked -gt 0 -and $removed / $tracked -gt $MaxDeleteShare) { $stop = "$removed files would be removed" }
  elseif ($tracked -gt 0 -and ($changed + $removed) / $tracked -gt $MaxChangeShare) { $stop = "$($changed + $removed) files would change" }
  if ($stop -and -not $Force) {
    git -C $DataRepo reset --quiet
    throw "Stopped: $stop. Check the dumper's output; if it's right, run again with -Force."
  }
  if ($DryRun) {
    git -C $DataRepo reset --quiet
    Write-Host 'Dry run: nothing committed. The changes are left in the folder.' -ForegroundColor Yellow
  } else {
    Step "Committing $Build and pushing"
    git -C $DataRepo commit --quiet -m $Build
    git -C $DataRepo push --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Push failed.' }
    Write-Host "Pushed $Build. ASOP picks it up on its next sync (or Sync now)." -ForegroundColor Green
  }
}

if (-not $KeepExtract) { Remove-Item -Recurse -Force $import -ErrorAction SilentlyContinue }
