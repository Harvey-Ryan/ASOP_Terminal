# Help calls (v1.74.0)

- A player in trouble asks org mates for help from the desktop app (Toad
  Uplink's help button, now in ASOP); mates see the call and say they're on
  their way. Off unless `DESKTOP_HELP=on` (404 `not_enabled`, before any
  sign-in check, like `DESKTOP_TABS`). Scopes `help:read` and `help:write`;
  older tokens get 403 `missing_scope` and the app asks to sign in again.
- Rules and DTOs: `packages/shared/src/desktopHelp.ts`; reads and writes:
  `lib/desktopHelp.ts`; routes: `routes/desktopHelp.ts`.
  - `GET /api/desktop/help`: the reader's own open call (`mine`) and the calls
    they can see, open ones first, then ones closed in the last 15 minutes
    (`HELP_CLOSED_SHOW_MS`, so helpers' apps stop the alert), each oldest first.
  - `POST /api/desktop/help`: opens the person's call, or updates the one
    already open (`again: true`). One open call per person (advisory lock).
  - `PATCH /api/desktop/help`: live updates of the open call (kind, place,
    in-game name, game server, vitals); `call: null` when there is none.
  - `DELETE /api/desktop/help`: cancels it.
  - `POST /api/desktop/help/:id/onit`: "on my way" (`HelpOnIt`, once per
    person per call).
- Who sees a call: people who are viewers (`canView`) in a server the caller
  is in, from Discord's member list (`getGuildMemberList`, like presence),
  plus anyone already on their way. A call someone can't see answers 404
  `gone`, the same as one that doesn't exist. Alliances, friends and "my game
  server only" are not in yet.
- What a call holds: kind (`HELP_KINDS`, '' = plain), star system
  (`HELP_SYSTEMS`), place, ship, when they were seen there, and while it is
  open only: the in-game name (`handle`, letters/digits/_/-), the game server
  id (`shard`, never an address) and vitals (health, oxygen and fuel only,
  whole per cent; anything else the app sends is dropped, `helpVitals`).
  Closing (cancel, or `HELP_CALL_MS` = 30 minutes after it opened, closed
  lazily on the next read or write) wipes those three. Closed calls are
  deleted after 7 days (`HELP_KEEP_MS`, now and then on a new call).
- Limits per person, in memory (`HELP_LIMITS`): one new call per 30 s and 12
  a day, 20 "on my way" and 70 updates per 10 minutes; 429 `rate_limited`.
- Live: writes to `HelpCall` and `HelpOnIt` send one topic, `help:all`
  (`HELP_TOPIC`), which only the desktop alerts stream listens to, for tokens
  with `help:read` (notice kind `help`). Who may see which call is checked
  when the app refetches. Vitals and the game server are written with raw SQL,
  which skips the live middleware, so a caller's app sending readings doesn't
  make every helper's app refetch.
- Your data: export lists their calls (who answered is counted, not named)
  and the calls they answered; delete removes both.
- Tests: `desktopHelp.test.ts` (visibility, again, on my way, timeout and
  cancel wiping, updates, switch, old tokens), `desktopHelp.test.mjs` and
  `streamNotice.test.mjs` in shared, the contract test, `myData.test.ts`.
