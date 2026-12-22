<#
.SYNOPSIS
  Makes ASOP's game data from your own Star Citizen install and pushes it to
  your copy of scunpacked-data on GitHub. Only files that changed are committed
  and pushed, and ASOP's sync then downloads only those files.

.DESCRIPTION
  The same pipeline StarCitizenWiki uses for scunpacked-data:
    1. Reads the game build from LIVE\build_manifest.id ("4.10.3-LIVE.13165946").
       Stops if that build is already the latest commit (unless -Force).
    2. In Docker: extracts the game's XML/INI/socpak files with unp4k and
       unforge (dolkensp/unp4k v5.0.5, Linux builds) into a Docker volume, and
       turns them into scunpacked JSON with octfx/scdatadumper.
    4. Mirrors the result into your local clone of the data repo, commits only
       what changed with the build as the message, and pushes.
  When no file changed, only an empty commit naming the build is pushed. Safety stops: more than
  -MaxDeleteShare of the files would be deleted, or more than -MaxChangeShare
  changed (a broken extraction looks like that); -Force goes past them.

  Setup once (docs: scripts/scdata/README.md):
    - Fork StarCitizenWiki/scunpacked-data on GitHub and clone your fork
      (-DataRepo). Forking keeps the commit ASOP holds, so the switch over only
      downloads what changed.
    - Docker Desktop running (it downloads everything else itself).

.EXAMPLE
  .\update-scdata.ps1 -DataRepo D:\scdata\scunpacked-data
.EXAMPLE
  .\update-scdata.ps1 -DataRepo D:\scdata\scunpacked-data -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $DataRepo,
  [string] $GameDir = 'C:\Program Files\Roberts Space Industries\StarCitizen\LIVE',
  [string] $WorkDir = (Join-Path $env:LOCALAPPDATA 'ASOP\scdata'),
  [string] $DumperRepo = 'https://github.com/octfx/scdatadumper.git',
  [string] $Build,              # override the build name read from the game
  [double] $MaxChangeShare = 0.6,
  [double] $MaxDeleteShare = 0.1,
  [switch] $Force,              # run even if the build is already pushed; pass the safety stops
  [switch] $DryRun,             # do everything except commit and push
  [switch] $KeepExtract         # keep the extracted game files (a Docker volume, several GB) after a successful run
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

# ── 2. The dumper, with unp4k inside it ───────────────────────────────────
# Everything runs inside Docker, on Docker volumes, the way the dumper's own
# Linux instructions do it: unp4k/unforge (Linux builds, v5.0.5) read the
# game's Data.p4k (one file, shared read-only) and write the extracted files
# into a volume, and the dumper reads them there. Working on a Windows folder
# through Docker Desktop's sharing lost files (PHP's listing of a big folder
# skipped 606 of 1,073 ship records and about 4,000 items), was slow, and its
# letter case (Data\Libs\Foundry\Records) isn't what the dumper's Linux paths expect.
Step 'Tools'
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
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
# Extracted files from older versions of this script (on Windows): not used any more.
$oldImport = Join-Path $dumper 'import'
if (Test-Path (Join-Path $oldImport 'Data')) { Remove-Item -Recurse -Force $oldImport; New-Item -ItemType Directory -Path $oldImport | Out-Null }

# The dumper's image, from a copy of its Dockerfile (its files stay untouched):
# plus PHP's zip extension (it reads .socpak files with ZipArchive; its own
# image lacks it), no 2 GB memory cap, and unp4k/unforge for Linux.
# Line by line: git on Windows may check the Dockerfile out with CRLF endings.
$unp4kUrl = 'https://github.com/dolkensp/unp4k/releases/download/v5.0.5'
$extra = @(
  'RUN apt-get update && apt-get install -y --no-install-recommends libzip-dev unzip curl ca-certificates && docker-php-ext-install zip && rm -rf /var/lib/apt/lists/*',
  "RUN mkdir -p /opt/unp4k && cd /opt/unp4k && curl -fsSL -o a.zip $unp4kUrl/unp4k-linux-x64-v5.0.5.zip && curl -fsSL -o b.zip $unp4kUrl/unforge-linux-x64-v5.0.5.zip && unzip -oq a.zip && unzip -oq b.zip && rm a.zip b.zip && chmod +x unp4k unforge.cli",
  'ENV PATH="/opt/unp4k:${PATH}" DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1'
)
$lines = [System.Collections.Generic.List[string]]::new()
foreach ($line in (Get-Content (Join-Path $dumper 'Dockerfile'))) {
  $lines.Add(($line -replace 'memory_limit = \d+[KMG]?', 'memory_limit = -1'))
  if ($line -match '^FROM php:') { $extra | ForEach-Object { $lines.Add($_) } }
}
$dockerfile = ($lines -join "`n") + "`n"
if ($dockerfile -notmatch 'docker-php-ext-install zip') { throw "Couldn't change the dumper's Dockerfile (no 'FROM php:' line?)." }
[IO.File]::WriteAllText((Join-Path $dumper 'Dockerfile.asop'), $dockerfile)
# Mounts merge by target path, so these replace compose.yaml's ./import and
# ./export. asop_import keeps the extracted files between runs (marked with
# their build), so a re-run of the same build skips the extraction.
$override = @'
services:
  scdatadumper:
    build:
      dockerfile: Dockerfile.asop
    volumes:
      - asop_import:/var/www/html/import
      - asop_export:/var/www/html/export
      - type: bind
        source: ${ASOP_P4K}
        target: /game/Data.p4k
        read_only: true
volumes:
  asop_import: {}
  asop_export: {}
'@
[IO.File]::WriteAllText((Join-Path $dumper 'compose.override.yaml'), ($override -replace "`r", ''))
$env:ASOP_P4K = $p4k

function InBox([string] $script, [switch] $Root) {
  $user = if ($Root) { 'root' } else { 'www-data' }
  Run docker @('compose', 'exec', '-T', '-u', $user, '-w', '/var/www/html', 'scdatadumper', 'sh', '-c', ($script -replace "`r", '')) $dumper
}

$export = Join-Path $dumper 'export'
Step 'Starting the dumper'
Quiet { docker compose --project-directory $dumper down } | Out-Null
Run docker @('compose', 'up', '-d', '--build', '--force-recreate') $dumper
$done = $false
try {
  InBox 'chown www-data:www-data import export && rm -rf export/* && test -r /game/Data.p4k' -Root
  $modules = Quiet { docker compose --project-directory $dumper exec -T scdatadumper php -m }
  if (-not ($modules -contains 'zip')) { throw "The dumper's PHP has no zip extension; it can't read .socpak files." }

  # ── 3. Extract (unless this build's files are already there) ─────────────
  $have = Quiet { docker compose --project-directory $dumper exec -T scdatadumper cat import/.asop-build }
  if ($have -eq $Build -and -not $Force) {
    Step "Using the files already extracted for $Build"
  } else {
    Step "Extracting from $p4k (takes a while)"
    # A fresh import each time: the dumper refuses to rebuild a tree it didn't make.
    # No double quotes in these scripts: Windows PowerShell mangles them in arguments.
    InBox @'
set -ef
cd import
find . -mindepth 1 -delete
for f in *.xml *.ini *.socpak; do
  echo unp4k $f
  unp4k /game/Data.p4k $f > /tmp/unp4k.log 2>&1 || { tail -n 40 /tmp/unp4k.log; exit 1; }
done
echo unforge
unforge.cli . > /tmp/unforge.log 2>&1 || { tail -n 40 /tmp/unforge.log; exit 1; }
if [ -e Data/Game2.xml ]; then echo Data/Game2.xml exists: this is an older unp4k. Use v5.0.5.; exit 1; fi
echo $(find . -type f | wc -l) files extracted
'@
    InBox "printf '%s' '$Build' > import/.asop-build"
  }

  # ── 4. Game files → scunpacked JSON ──────────────────────────────────────
  Step 'Making the JSON (scdatadumper)'
  Run docker @('compose', 'exec', '-T', 'scdatadumper', 'php', 'cli.php', 'load:data', 'import', 'export', '--overwrite') $dumper
  Write-Host 'Copying the JSON out of Docker...'
  if (Test-Path $export) { Remove-Item -Recurse -Force $export }
  New-Item -ItemType Directory -Force -Path $export | Out-Null
  Run docker @('compose', 'cp', 'scdatadumper:/var/www/html/export/.', 'export') $dumper
  $done = $true
} finally {
  # The extracted files stay in their volume after a failure (a re-run of the
  # same build skips extracting), and after success only with -KeepExtract.
  if ($done -and -not $KeepExtract) { Run docker @('compose', 'down', '-v') $dumper }
  else { Run docker @('compose', 'down') $dumper }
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

