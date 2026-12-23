# Desktop link (v1.66.0)

- Desktop apps (Smart Citizen first) sign in with a device code, never the
  website's cookie. `POST /api/desktop/device/start` gives a `deviceCode`
  (the app keeps it) and a `userCode` (ABCD-EFGH, `USER_CODE_ALPHABET`, 10
  minutes); the person approves it at `/dashboard/link?code=…`
  (`pages/DesktopLinkPage.tsx`, `routes/desktopLink.ts`); the app polls
  `POST /api/desktop/device/token` (428 pending, 403 refused, 410 expired or
  used) and gets one bearer token (`asopd_…`). Rules and DTOs:
  `packages/shared/src/desktop.ts`.
- Tokens: only the SHA-256 is stored (`DesktopToken.tokenHash`); scopes
  `blueprints:read`, `blueprints:write`, `alerts:read`, `events:read`,
  `events:write` (v1.68.0, see overlay-events.md), `loot:read`,
  `presence:read`, `presence:write` (v1.69.0, see home-panels.md),
  `market:read`, `jobs:read`, `jobs:write`, `loot:write` (see
  overlay-tabs.md), `web:link` (v1.70.0, one login below), `roles:read` (v1.73.0, see
  home-panels.md), `help:read`, `help:write` (v1.74.0, see help-calls.md),
  `party:read`, `party:write` (v1.75.0, see parties.md), `models:read` (v1.78.0,
  see models.md), `models:write` (v1.79.0, uploaders only); a token
  keeps the scopes it was signed in with; 90 days idle and it stops
  working; at most `MAX_DESKTOP_DEVICES` per person (the oldest is
  signed out). People see and sign out their apps on the same page.
- `/api/desktop` is mounted before the session middleware (`server/app.ts`),
  so a token request never gets or reads a cookie, and a token works nowhere
  else. `requireDesktopToken(scope)` (`lib/desktopAuth.ts`) puts the person
  on `req.desktop` and a stand-in `req.session`, so the usual checks
  (`assertEventViewer`, `assertModuleEnabled`…) work unchanged. A new desktop
  route goes under that router with a scope, and uses those same checks.
- Owned blueprints (`OwnedBlueprint`, by Discord id and `blueprintNameKey`):
  `PUT /api/desktop/blueprints { batchId, changes }` (`lib/ownedBlueprints.ts`).
  The newest `changedAt` wins, MANUAL over LOG over IMPORT on a tie; a
  repeated `batchId` answers the stored receipt and writes nothing; one
  person's uploads take turns (advisory lock). Names resolve to
  `scdata.blueprints` uuids when they match one. LIVE and HOTFIX only.
- Who owns a blueprint in a server:
  `GET /api/desktop/guilds/:guildId/blueprints?name=` — Blueprints module on,
  `assertEventViewer`, RSI-verified where the server set an org tag; members
  who hid that server (`BlueprintSharing`, set on the Desktop apps page) are
  left out. Always say it is self-reported. Blueprints attach to events and
  loot only by joining on the Discord id when read; the app never writes
  events, sign-ups or loot.
- The app's server list, `GET /api/desktop/guilds` (scope `blueprints:read`):
  each of the person's ASOP servers with `canViewBlueprints`, `sharing` and
  `nickname`, their name there (server nickname, else Discord global name).
  `nickname` comes only from the cached member lookup (`peekGuildMember` in
  `lib/discordRest.ts`), so the list never waits on Discord: when nothing is
  cached it is null and one lookup is started in the background
  (`getGuildMember`, `maxWaitMs: 0`, at most one per person per server per
  minute), so the next request has it. Optional in the contract; older apps
  ignore it.
- Overlay alerts (`lib/overlayAlerts.ts`) are worked out when asked, never
  queued: `event.starting` (yes sign-ups, 15 min before to 5 after),
  `trade.request` (24 h), `loot.open` (2 h). Ids are `kind:entity:version`;
  an event's version is its start time in 2-minute steps, so a small nudge
  doesn't alert twice. Dismissing (`OverlayAlertAck`) works across devices.
  `GET /api/desktop/alerts/stream` says "fetch again" on loot changes; the
  app also fetches every 60 s. Each notice names the kinds that changed
  (v1.72.0, `streamNotice` in `desktop.ts`: `{"refetch":true,"kinds":["events","loot"]}`),
  so an app refetches only those parts; `refetch` stays for older apps, and an
  empty list means refetch everything. A new live topic for the stream gets its
  kind in `NOTICE_KIND_OF_TOPIC` (and `STREAM_NOTICE_KINDS`). Which kinds a person gets:
  `UserNotificationPrefs.overlay*`.
- Your data: export and delete cover every desktop model (tokens are listed
  without their hash).
- App updates (v1.67.0): `GET /api/desktop/app/latest?app=asop-overlay&channel=stable|beta`
  is public and passes on `asop-overlay-<channel>.json` from the newest
  published GitHub release of the app's repo (`ASOP_OVERLAY_REPO`, default
  Harvey-Ryan/smart-citizen-ASOP; stable = `/releases/latest`, beta = newest
  non-draft, prereleases included), or `{ release: null }`
  (`lib/desktopAppFeed.ts`). That file is a manifest signed by the app's
  release workflow; ASOP checks only its shape, app and channel, never signs
  or changes it, and the app checks the signature against keys built into it.
  Cached 10 minutes; the last good answer is served when GitHub fails (503
  with none). Releases are drafts until a maintainer publishes one, and only
  published releases are served. A new desktop app goes into `DESKTOP_APPS`.
- One login (v1.70.0): ASOP Overlay and the website share one sign-in
  (Discord, through the website). Signing the app in already goes through
  the website's own session: `/dashboard/link?code=…` approves it in one
  click when the browser is signed in. The other way round, the app's "Open
  on website" asks `POST /api/desktop/web-link { path }` (scope `web:link`,
  404 `not_enabled` unless `DESKTOP_WEB_LINK=on`) for a one-time code
  (`asopw_…`, `WEB_LINK_TTL_MS` = 60 s, at most `MAX_WEB_LINKS_PER_DEVICE`
  unused per device) and opens `/api/auth/desktop-link?code=…`, which it
  builds itself. That route (cookie side, `routes/auth.ts`) spends the code
  once (`redeemWebLink`, `lib/desktopWebLink.ts`), only while the device is
  still signed in, regenerates the session like the Discord callback and
  lands on the path (`safeReturnPath`: `/dashboard…` or `/tools…`, else
  `/dashboard`). A browser already signed in as someone else keeps its own
  account (a link never switches it). Failures go to `/login?error=desktop_link_<reason>&next=…`.
  `DesktopWebLink` rows go with their device and are listed (no code) under
  the device in Your data. RockCrawler is being retired in favour of ASOP
  Overlay and doesn't sign in.
- API contract (v1.70.0): every route under `/api/desktop` is described in
  `packages/shared/openapi/desktop.json` (OpenAPI 3.1; the overlay tab routes
  are referenced from `desktop-tabs.json`). `apps/api` test
  `desktopContract.test.ts` fails when a route is missing from it or a path in
  it has no route, and checks one real answer per operation against its
  schema. A new desktop route goes into the contract in the same pull request.
  Answers may gain fields; never remove or retype one an app version still
  reads. ASOP Overlay pins a copy (`docs/api/` in smart-citizen-ASOP) and its
  CI fails when the copy differs from `master`'s, so a contract change is
  followed by the app's copy being updated.
- Error reports (v1.71.0): the app sends its errors to
  `POST /api/desktop/errors { message, stack?, kind?, ref?, version? }`
  (`routes/desktopErrors.ts`) only when the player turned error reports on
  (off by default, a switch on the app's Account page). Any signed-in token
  may report (no scope, so nobody signs in again), at most
  `DESKTOP_ERRORS_PER_MINUTE` per device. Rows go into `ErrorEvent` with
  source `desktop` (`desktopErrors` in `lib/errorLog.ts`), under the person's
  Discord id (so Your data covers them), with the app's version, device and
  User-Agent in `context` and ASOP's ref when the error came from one of its
  answers. Local account names are cut from paths (`scrubLocalPaths`; the app
  does it too) and secrets by the recorder. Python tracebacks are grouped by
  their innermost frame in the app's own code (`firstAppFrame`).
