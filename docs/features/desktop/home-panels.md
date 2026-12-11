# Desktop Home panels (v1.69.0)

- The desktop app's Home shows three panels: the next ops (the Events tab's
  `GET /api/desktop/events`), recent loot rolls and who is in game. The data
  is worked out when asked in `lib/desktopHome.ts`, with the website's own
  checks; routes in `routes/desktopHome.ts`, DTOs and limits in
  `packages/shared/src/desktop.ts`. Every answer has `serverNow`.
- Scopes `loot:read`, `presence:read`, `presence:write` (in
  `DESKTOP_SCOPES`). A token from before v1.69.0 gets 403
  `code: 'missing_scope'`, and the app asks the person to sign in again.
- `GET /api/desktop/me` also gives `access`: each of the person's ASOP
  servers (from `getUserGuilds`) with `tier` = `manager`
  (`assertGuildManager`), `creator` (`assertEventCreator`), `viewer`
  (`assertEventViewer`) or `member`, and `modules: { events, loot }`
  (`assertModuleEnabled`, so hidden modules count as off). Never
  `GuildMember.role`. A tier is never guessed: when Discord can't list their
  servers (`GuildsUnavailableError`; other errors fail the request), or was
  busy while checking their roles in a server (`req.discordUnavailable`) and
  they aren't its manager, that server is left out and
  `serversUnavailable: true` (same meaning as `/events`). All three answers
  carry `serversUnavailable`. `serverAccess` is kept 30 s per person (only
  complete answers), since presence is polled.
- `GET /api/desktop/loot/recent?days=7&limit=20` (at most 30 days, 50 rows,
  `desktopLootDays` / `desktopLootLimit`): awards newest first in servers
  where the person is a viewer and Loot is on, plus loot of events shared
  into those servers (accepted shares; the `lootAccess.ts` rule). A row is
  shown in the host when the person can see it there, else in the server it
  was shared into. `delivered` is only filled for the host server's event
  creators and officers (`assertLootCreator`'s rule: handing out is the
  host's job), else null. `mine` = the reader won it. `hiddenGuilds` counts
  their ASOP servers left out (no viewer role, or Loot off).
- Presence is opt-in. `DesktopPresence` (one row per Discord id): `sharing`
  (default off), `inGame`, `since`, `lastSeen`, `deviceId`. The app sends
  `PUT /api/desktop/presence { inGame, sharing }` every 60 s while sharing
  is on and the game runs, and once with `inGame: false` when it stops.
  `since` is set when they go in game (or the last heartbeat was over 180 s
  ago) and cleared when they leave; `sharing: false` stores them as not in
  game, so they leave every list at once. A heartbeat that changes nothing
  within 20 s of the last write is not written (`written: false`). Rows idle
  for a day are cleared now and then on a write.
- `GET /api/desktop/presence`: players sharing, in game and heard from in
  the last 180 s (`presenceLive`, `PRESENCE_TTL_MS`), who are in a server
  where the reader is a viewer. Who is in a server comes from Discord's
  member list (`getGuildMemberList`, like the fleet); a server whose list
  Discord can't give right now is skipped and sets `serversUnavailable` (a
  list cut short after its first page can't be told apart and isn't
  flagged). `username` is their name there, `guildTags` the reader's servers
  they're in. `rsiHandle` is their handle as verified in a server both share
  (`GuildMember.rsiVerified`), shown to anyone who can see the list; the
  unverified profile handle (`User.rsiHandle`) is never shown. The rule is
  `rsiHandleFor` in `lib/desktopHome.ts`. The reader's own row shows
  too, and `me` says what they're sharing. `hiddenGuilds` counts the
  reader's servers without a viewer role.
- Your data: the presence row is exported (`desktopApps.inGamePresence`) and
  deleted.
- Discord roles (v1.73.0): `GET /api/desktop/roles` (scope `roles:read`,
  `desktopRolesFor`) gives the person's own roles in each server `/me` lists
  (`{ id, name }`, highest first, @everyone left out, `memberRoleList` in
  `desktop.ts`), so the app maps its features to org roles. Worked out when
  asked and never stored; role lists are kept 5 minutes. A server whose member
  record or role list Discord can't give is left out with
  `serversUnavailable: true`. Tokens from before it get 403 `missing_scope`.
- Tests: `desktopHome.test.ts` (tiers, tiers with Discord busy, loot rows
  and `delivered` per tier, Loot off, shares, presence opt-in/out, the 180 s
  rule, viewer-only, unreadable member lists, RSI handles, debounce, old
  tokens, Your data).
