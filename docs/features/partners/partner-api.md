# Partner API (v1.80.0)

- Other orgs' own tools (some on ASOP, some not) read a host server's shared
  events and rosters, sign their own members up or out, propose events, and
  follow changes. JSON only; how a partner shows it is up to the partner. Off
  unless `PARTNER_API_ENABLED=on` (the API answers 404 `not_enabled` before any
  key check; the host's admin routes 404). Design and decisions: the ASOP Tools
  project doc `tools/asop-partner-api.md`.
- Rules and shapes: `packages/shared/src/partner.ts`; the contract:
  `packages/shared/openapi/partner.json` (served at `/api/v1/partner/openapi.json`,
  kept in step by `partnerContract.test.ts`: every route in it, every answer
  checked against it). Answers within v1 only gain fields.

## Keys and access

- `Partner` (one per org per host server: name, `tag` unique per host, optional
  `discordGuildId` = the partner's own Discord server, set by the host's
  admins and not verified, never the host's own; `shareMode` AUTO | PICK,
  `status` ACTIVE | SUSPENDED). `PartnerKey`: `asop_pk_` + 32 random bytes,
  only the SHA-256 stored, shown once; scopes `events:read`, `roster:read`,
  `roster:write`, `proposals:write`; optional expiry; revocable; at most
  `PARTNER_KEYS_MAX` live per partner.
- `/api/v1/partner` is mounted before the cookie session (like `/api/desktop`):
  a key works only there and a cookie never does. `partnerAuth`
  (`lib/partnerAuth.ts`, core) puts the partner and its host on `req.partner`;
  routes never take a server id. Missing, wrong, revoked or expired key, or a
  suspended partner: the same 401 `unauthorized`. `needScope` → 403
  `forbidden_scope`. Requests without a valid key are cut off per address after
  30 a minute.
- Rate limits per key per minute (`PARTNER_RATE_LIMITS`: 120 reads = GETs, 30
  writes), in memory: 429 `rate_limited` with `Retry-After`, `RateLimit-*`
  headers on every answer.
- Every call with a valid key goes into `PartnerCallLog` (method, path with the
  Discord id in sign-up paths masked, status, ms; 30 days), shown to the host's
  admins (`GET …/partners/:partnerId/calls`, last 100).

## What a partner sees

- `visibleEventWhere` (`lib/partners.ts`): the host's own events only; AUTO =
  all of them except `PartnerEventShare` rows REMOVED, PICK = rows ACTIVE.
  Shares carry over to a series' next occurrence, both kinds (bot
  `carryPartnerShares`, called from `spawnNextRecurrence`), so taking a partner
  off covers the rest of the series.
- Event answer (`toPartnerEvent`): no Discord ids, thread or VC ids, poll, AAR
  or attendance. Status from `partnerEventStatus` (`eventPhase`): scheduled /
  live / ended / cancelled. Roles with `filled`, `waitlisted` and `restricted`
  (kept for another server). Briefing summary only once published.
- Roster (`partnerRoster`): everyone's name, role, status (maybe, waitlisted =
  in line without a role, else confirmed), `waitingFor`, org tag (the partner's
  tag for its sign-ups, the ally tag for an ally server, else the host's) and
  `source`. `mine` = made through this partner or from its own Discord server;
  `discordId` only then.
- `GET /events`: by start time, cursor pages (≤ 100), `from` / `to` / `status`
  / `updated_since` (event, sign-up, line or share changed). Event, roster and
  list answers carry a weak ETag (`If-None-Match` → 304).

## Sign-ups through a partner

- `PUT /events/:eventId/signups/:discordId` { `displayName` (new sign-ups),
  `roleId` | null, `tentative` } and `DELETE` (`partnerSignup`,
  `partnerSignupDelete`): with the event row held (`lockEvent`), ASOP's own
  rules (`roleSignupProblem`, `waitlistProblem`, `fillFromWaitlist`), the
  partner's Discord server as the server signed up from (else a stand-in that
  matches no server's roles), then `/trigger/rsvp/:eventId` redraws the roster.
  A full role puts them in line (status waitlisted); a newcomer waits
  Unassigned. Names lose control characters and can't spell @everyone/@here. Rows get `EventRsvp.partnerId` / `EventWaitlist.partnerId` and
  `guildId` = the partner's Discord server (null without one).
- Refusals: 409 `already_signed_up` (on the roster from anywhere else; a
  partner never takes over someone's sign-up), 403 `not_your_signup`, 404
  `not_signed_up`, 403 `role_restricted`, 400 `unknown_role`, 409
  `signups_closed` (ended, completed or cancelled).
- Writes need an `Idempotency-Key` (`IDEMPOTENCY_KEY_RE`); `PartnerIdempotency`
  keeps the answer 24 h (claimed before the write, so two copies at once can't
  both run): a repeat gets it back with `Idempotent-Replayed: true`, another
  request with the same key 422 `idempotency_conflict`. It names one person, so
  it's in Your data delete.

## Host side (`routes/partners.ts`, website session)

- Server managers (`assertGuildManager`): `GET/POST /api/guilds/:guildId/partners`,
  `PATCH/DELETE …/partners/:partnerId` (status active/suspended; deleting
  suspends it, takes its sign-ups off open events, then removes it), keys
  (`POST …/keys` shows the key once, `DELETE …/keys/:keyId` revokes), webhook
  (`PUT` sets or replaces it with a new secret shown once, `PATCH { active }`,
  `DELETE`), calls.
- Event creators (`assertEventCreator`): `GET …/events/:eventId/partners`,
  `PUT`/`DELETE …/events/:eventId/partners/:partnerId` (share; take back only
  before the start, like allies: its sign-ups come off and the line moves up),
  `GET …/partner-proposals`, `POST …/partner-proposals/:id/approve { changes? }`
  (makes the event as the officer, PENDING with the usual reminders, shared with
  the partner, `/trigger/event/:id`) and `…/reject { reason? }`.
- Website (v1.81.0): Org Settings → Partners (`pages/settings/PartnersSettingsPage.tsx`,
  `/dashboard/servers/:guildId/settings/partners`, sidebar link when
  `my-permissions.partnersAvailable`): add a partner, share mode and Discord
  server, suspend / resume / remove (type the tag), keys (made with a label,
  scopes and expiry, shown once with Copy, revoke), webhook (secret shown once,
  status, switch on / off, remove), recent calls, and the queue of proposed
  events (approve / decline with a reason). The event detail's Partners row
  (`components/partners/EventPartnersRow.tsx`, under Shared With, host event
  creators) lists each partner, whether it sees the event and its sign-ups, with
  Share / Take back (before the start).
- Not built yet: a Discord notice for new proposals.

## Change feed and webhooks

- `PartnerChange` (autoincrement `seq`, 30 days): `event.shared`,
  `event.updated`, `event.cancelled`, `event.unshared`, `roster.changed`,
  `proposal.reviewed`; ids only, never the data. Event and roster writes come
  from the API and the bot alike through the live notices `pe:<eventId>` and
  `pr:<eventId>` (`LIVE_MODELS`), heard in the API by `startPartnerChangeFeed`
  (`lib/partnerChanges.ts`, via `listenToAllTopics` in `lib/live.ts`, which
  keeps the listener connected without any browser stream). Shares, removals
  and proposal answers are recorded where they happen, after the transaction.
  Notices aren't merged: a repeated notice is a repeated change (one 304 for the
  partner), merging two real writes could hide one.
- `GET /changes?after=<seq>`: rows at least `SETTLE_MS` (2 s) old, so a row
  committed out of seq order can't be stepped over. `after` below the oldest
  kept row → 410 `cursor_expired` (resync from `/events`).
- `PartnerWebhook` (one per partner): secret `whsec_…` encrypted with
  `AI_KEY_SECRET` (`encryptAiKey`, bound to the partner), never returned again.
  `startPartnerWebhooks` (every 5 s): the changes after `deliveredSeq`, up to
  50, as `{ deliveryId, changes }`, signed `ASOP-Signature:
  t=<s>,v1=<HMAC-SHA256(secret, "<t>.<body>")>`. Retries
  `PARTNER_WEBHOOK_RETRY_MS` (1 min … 24 h), then switched off. Public https
  only: `cleanWebhookUrl` when saved, and every delivery looks the host up,
  refuses any private or reserved address (`isBlockedAddress`), pins the
  request to the checked address, no redirects, 5 s timeout. Tests allow
  loopback http only with `NODE_ENV=test` and `PARTNER_WEBHOOK_ALLOW_LOCAL=on`.
- Both workers run in the API process only when the switch is on (`index.ts`);
  one API instance is assumed (a second would record each change twice).

## Your data

- Export `partnerApi`: partners added, keys made (no hash), event shares
  changed, proposals answered; partner-made sign-ups show `partnerId` in the
  events part. Delete: those ids become the pseudonym, stored idempotent answers
  for the person go, upcoming sign-ups go as before.
- Tests: `partnerApi.test.ts` (switch, keys, shapes, AUTO/PICK, paging, ETags,
  roster, scopes, sign-up rules, idempotency, limits, call log, taking back,
  deleting), `partnerFeed.test.ts` (feed, webhooks, proposals),
  `partnerContract.test.ts`, `partner.test.mjs` in shared, `myData.test.ts`.
