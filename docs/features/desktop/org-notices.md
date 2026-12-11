# Org notices for the game (v1.77.0)

- Toad Uplink's `/ingame`, now a server setting: a server's managers set a
  line for the game's main menu and the org's hangout station; members'
  desktop apps show the line ("<tag>: <words>") and mark the station on the
  star map. Bot Settings → In-Game Notice.
- Settings (`GuildSettings.gameNotice`, `gameNoticeUntil`, `gameHangout`),
  saved through `applySettingsPatch` (`lib/guildSettings.ts`), managers only
  (`patchNeedsManager`). Rules in `packages/shared/src/desktopOrgNotices.ts`:
  - `gameNoticeText`: the words made safe for the game's text file (plain
    quotes and dashes, no emoji, no `< > \ { } % ~`, one line, at most
    `GAME_NOTICE_MAX` = 90 characters), the same rule as Toad's bot. A notice
    left with nothing is refused.
  - `gameNoticeUntil`: up to `GAME_NOTICE_MAX_DAYS` (30) ahead; the page
    offers 1-30 days (7 by default) and sends the end time only when the
    notice section was changed. `gameNoticeLive` = before the end time.
  - `gameHangout`: one of `HANGOUT_STATIONS` (the game's own names, star
    system in brackets; a bare name is accepted when only one station has it).
- `GET /api/desktop/org-notices` (scope `events:read`,
  `desktopOrgNoticesFor` in `lib/desktopHome.ts`): each server where the
  reader is a viewer (`canView`) and that has a live notice or a hangout, with
  `tag` (ally tag, else name). Ended notices come back as null. No live
  notice: the app asks again when it starts and every so often.
- Nothing about a person is stored, so it isn't part of Your data.
- Tests: `settings.test.ts` (cleaning, refusals, managers only),
  `desktopHome.test.ts` (who sees which server, ended notices),
  `desktopOrgNotices.test.mjs` in shared, the contract test.
