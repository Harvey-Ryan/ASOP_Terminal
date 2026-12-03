# Overlay tabs: Loot, Trades, Jobs (reads)

- The overlay's Loot, Trades and Jobs tabs each read one answer, built when
  asked with the website's own checks in `apps/api/src/lib/desktopTabs/`
  (`loot.ts`, `trades.ts`, `jobs.ts`); nothing new is stored, so Your data
  is unchanged. The contract is `packages/shared/openapi/desktop-tabs.json`
  (JSON, OpenAPI 3.1), with examples in `packages/shared/openapi/examples/`;
  DTOs and limits in `packages/shared/src/desktopTabs.ts`. The app pins a
  copy: change the contract and the examples together, never one side only.
- Two mounts, one handler (`routes/desktopTabs.ts`), the same bytes:
  `GET /api/desktop/loot|trades|jobs` (token, scopes `loot:read`,
  `market:read`, `jobs:read`) and `GET /api/me/glance/loot|trades|jobs`
  (cookie session, `requireAuth`). Off unless `DESKTOP_TABS=on`: both answer
  404 `{ code: 'not_enabled' }` before any sign-in check, and the app hides
  the tab. Every answer has `serverNow`, `serversUnavailable` and
  `hiddenGuilds` (`serverAccess` in `lib/desktopHome.ts`, which now also
  serves the cookie session).
- Who sees what (the website's rules, not new ones):
  - Loot: an event's loot to a viewer of the host or of a server that
    accepted the share (`assertLootViewer`), the current snake picker, or a
    confirmed attendee; a standalone session to the host's managers, its
    owner or its draft order; always with Loot on. Drafts are
    `mySnakeDrafts()`, also the snake part of `GET /loot/my-picks`; event
    drafts have `totalRounds` 2, `picksBeforeMe` is null before the draft
    starts (or when the reader has no pick left); `pickPath` names the
    approved W2 pick route, not built yet. `delivered` and the not-delivered
    list only for the host's event creators and managers.
  - Trades: buyer or seller only, no role or module check (as
    `marketplace.ts`), so `hiddenGuilds` is 0; message text is never sent.
    `pendingIncomingCount` / `unreadTotal` are also the website's badges.
  - Jobs: per server `assertEventViewer` and Job Board on, `jobVisibleTo`;
    one row per job, seen through one of the reader's servers (its own
    first). `myJobRows` is also the website's `?view=mine`.
- `GET /api/desktop/me` `access[].modules` also has `jobs` and `market`
  (additive).
- Tests: `desktopTabs.test.ts` validates every answer (both mounts, every
  tier, module off, missing scope, flag off), `/api/desktop/events` and every
  example against the contract with ajv (a dev-only dependency), checks the
  mounts answer byte-equal JSON, and that my-picks, the trade badges and
  `view=mine` agree with the tabs.

## Writes (W1, W2)

- `POST /api/desktop/guilds/:guildId/jobs/:jobId/take` and `/leave` (scope
  `jobs:write`), `POST /api/desktop/guilds/:guildId/loot/sessions/:sessionId/pick
  { itemId }` (scope `loot:write`; event or standalone session, the path's
  server is the session's own, as the Loot tab's `pickPath`). Routes in
  `routes/desktopWrites.ts`; nothing else is writable (no mark delivered,
  trades or closing a job).
- They run the website's own code: take/leave from `lib/jobBoard.ts` (also
  `routes/jobs.ts`: `jobBoardRefusal` = `assertEventViewer` + Job Board on,
  `findVisibleJob` = `jobVisibleTo`, take with the job row held, the same
  `/trigger/job/:id` notices); the pick from `assignDraftPick` (session row
  held, open snake draft, my turn, item of this session and free), then
  `afterEventDraftPick` / `afterStandaloneDraftPick` (exported from
  `routes/loot.ts`, also run by the website's assign routes): queue
  auto-picks, the turn notice, completing the session. Loot must be on in the
  session's server.
- Every write goes through `desktopWriteRoute()` (`lib/desktopWrites.ts`):
  404 `not_enabled` unless both `DESKTOP_WRITES=on` and `DESKTOP_TABS=on`
  (before any sign-in check: no writes without the tabs that show them), then
  the scope (403 `missing_scope`); an `Idempotency-Key` header
  (`^[A-Za-z0-9-]{8,64}$`, else 400 `bad_request`): a repeat from the same
  device within 24 h answers the stored answer byte for byte and writes
  nothing. The same key for another action, target or server is 400
  `bad_request` (never the other answer). One sent while the first runs waits
  up to 5 s, then gets 409 with no code (still being handled). A row still
  `pending` after 60 s was left by a crash mid-write: it becomes `error` /
  500 and its key is free again. At most 10 writes a minute per device
  (`job.take`, `job.leave`, `loot.pick` only, refusals included; the logged
  event sign-ups don't count): 429 `rate_limited`, `Retry-After`. The key of
  a 429 or a 500 isn't kept, so the app can send the same request again.
- A retry after a 500 runs again, and may be refused (`already_taken`,
  `not_your_turn`) although the first attempt went through before the
  error: the app says it is checking again and refetches the tab, which
  shows what happened.
- The website's plain answers become the contract's codes: `job_full`,
  `already_taken` (on the crew, or the item is picked), `not_on_crew`, `gone`
  (job closed, not visible from that server, item or session not there),
  `not_your_turn` (also a closed or non-snake draft). A refusal with no code
  (403 no viewer role, 404 module off, own job) is answered in words. Success
  is `WriteResult`: `serverNow`, `auditRef`, and the `job` row
  (`desktopJobRow`) or the `draft` (`desktopDraftFor`, null once it isn't one
  of my drafts).
- `DesktopActionLog`: one row per attempt that got past the scope check
  (discordId, tokenId, action, target, guildId, result `ok` / code /
  `refused` / `error`, httpStatus, the request's ref, the key and stored
  answer); the row is made first, so its id is `auditRef`. The events:write
  sign-up routes write rows too (`auditDesktopCall`), with no key, limit or
  change to their answers. The key and stored answer (which can name other
  people: a job's crew, a draft's items) are cleared after 24 h; rows are
  kept 90 days (both pruned on a write, at most hourly, `pruneActionLog`).
  `GET /api/me/desktop-actions` (cookie) lists the last 20 on the Desktop
  apps page ("Recent actions from your apps"). Your data: exported without
  the stored answers (`desktopApps.actionsFromYourApps`) and deleted.
- The app's sign-in screen on the website says what a linked app can do as
  the person (sign-ups, take/leave jobs, pick on their own draft turn) and
  that every change is listed on the page.
- Tests: `desktopWrites.test.ts` (every route: flag, scope, key, repeat,
  concurrent repeat, key reuse, abandoned pending rows, rate limit, the
  24 h clean-up, audit rows; W1 and W2 refusals; concurrent
  picks; the website's take/leave and events:write answers unchanged; the
  page's list; bodies against the contract).
