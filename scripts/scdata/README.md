# Game data from your own PC

StarCitizenWiki publishes scunpacked-data by hand, sometimes days after a
patch. ASOP's sync service (`apps/sc-data`) reads whichever GitHub repo
`SC_DATA_REPO` names, so we publish the same data ourselves from a PC with the
game installed, with the same tools the wiki uses:

- [dolkensp/unp4k](https://github.com/dolkensp/unp4k) v5.0.5 (`unp4k`, `unforge`,
  Linux builds) to extract the game's XML from `Data.p4k`;
- [octfx/scdatadumper](https://github.com/octfx/scdatadumper) (the wiki's own
  generator) to turn it into scunpacked JSON.

Only what changed travels: the script commits only changed files (git pushes
only those), and the sync service downloads only the files that changed since
the commit it holds (GitHub's compare list, then each file). It reads the whole
tarball only on a first run, "Sync now", a failed run, rewritten history or
300 or more changed files (GitHub lists no more).

## Once

1. On GitHub, **fork** `StarCitizenWiki/scunpacked-data` (public), e.g. to
   `Harvey-Ryan/scunpacked-data`. A fork keeps the wiki's commits, including
   the one ASOP holds, so the switch-over only downloads what changed.
2. Clone your fork somewhere with a few GB free:
   `git clone https://github.com/Harvey-Ryan/scunpacked-data D:\scdata\scunpacked-data`
3. Install and start Docker Desktop. The script builds the dumper's image
   with PHP's zip extension and unp4k added, and does all the work inside
   Docker on Docker volumes: it reads only `Data.p4k` from Windows. (Working
   on a Windows folder through Docker Desktop's sharing lost files: PHP's
   listing of the 1,073 ship records skipped 606 of them.)
4. On Railway, set `SC_DATA_REPO=Harvey-Ryan/scunpacked-data` on **both** the
   sc-data service and the main ASOP service ("Check now" and the build badge
   read it), and `GITHUB_TOKEN` (a fine-grained token with no permissions is
   enough) on the sc-data service, so listing changed files isn't held to
   GitHub's 60 requests an hour.

## After each patch

```powershell
.\scripts\scdata\update-scdata.ps1 -DataRepo D:\scdata\scunpacked-data
```

It reads the build from the game (`LIVE\build_manifest.id`), stops if that
build is already pushed, extracts and runs the dumper in Docker (about 10
minutes), mirrors the JSON
into your clone, commits only what changed with the build as the message
(`4.10.3-LIVE.13165946`, what ASOP shows) and pushes. ASOP picks it up on its
next scheduled sync. Don't press "Sync now" for this: it forces a full
re-read of the tarball.

Options: `-DryRun` (everything except commit and push; the changes stay in the
folder for a look), `-Force` (rebuild a build already pushed, or go past the
safety stops), `-GameDir` (another install folder), `-Build` (name it
yourself), `-KeepExtract` (keep the extracted files' Docker volume; a failed
run always keeps it, and a re-run of the same build skips extracting).

It stops without pushing if more than 10% of the files would be removed or
more than 60% would change: that's what a broken extraction looks like. (The
sync service has its own guard: it never deletes more than 25% in one run.)

You can run it daily with Task Scheduler: when the game hasn't been patched it
stops after reading the build.

## Going back to the wiki's data

Set `SC_DATA_REPO` back to `StarCitizenWiki/scunpacked-data` (or remove it)
on both services. Their newer commits aren't in your fork's history, so that
one sync reads the whole tarball.
