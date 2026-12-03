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
  overlay-tabs.md); a token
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
- Overlay alerts (`lib/overlayAlerts.ts`) are worked out when asked, never
  queued: `event.starting` (yes sign-ups, 15 min before to 5 after),
  `trade.request` (24 h), `loot.open` (2 h). Ids are `kind:entity:version`;
  an event's version is its start time in 2-minute steps, so a small nudge
  doesn't alert twice. Dismissing (`OverlayAlertAck`) works across devices.
  `GET /api/desktop/alerts/stream` says "fetch again" on loot changes; the
  app also fetches every 60 s. Which kinds a person gets:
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
