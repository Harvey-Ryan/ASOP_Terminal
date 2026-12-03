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
  (additive). Writes (take/leave a job, pick on my turn) are a later
  release behind their own scopes and `DESKTOP_WRITES`.
- Tests: `desktopTabs.test.ts` validates every answer (both mounts, every
  tier, module off, missing scope, flag off), `/api/desktop/events` and every
  example against the contract with ajv (a dev-only dependency), checks the
  mounts answer byte-equal JSON, and that my-picks, the trade badges and
  `view=mine` agree with the tabs.
