# Overlay Events tab (v1.68.0)

- The desktop overlay lists the events a person can see and lets them sign
  up, say maybe, leave or join a waitlist without opening the website.
  Scopes `events:read` and `events:write` (in `DESKTOP_SCOPES`); a token from
  before v1.68.0 lacks them and gets 403 with `code: 'missing_scope'`, and the
  app asks the person to sign in again.
- `GET /api/desktop/events?days=` (default 7, at most 14,
  `desktopEventDays`), built when asked by `desktopEventsFor`
  (`lib/desktopEvents.ts`): events in every server where the person passes
  the website's own check (`assertEventViewer`, Event Bot on), events shared
  into those servers (accepted shares), and always the person's own sign-ups
  and waitlists wherever they are, so the tab never hides an event the
  "starting" banner alerts on. Those extra rows come with `canChange: false`
  when the person couldn't sign up through the website. `hiddenServers`
  counts servers with events they can't see; `serversUnavailable` means
  Discord's server list couldn't be read (own sign-ups only then). Signed-up
  events come first, then by start, at most `DESKTOP_EVENTS_MAX`
  (`sortOverlayEvents`, the rest counted in `more`).
- Each row has `guildId` (the server it's seen through: the host when the
  person can see the host's events) and `guildIds` (v1.79.x): every one of
  the person's servers it shows in on the website, the host and each
  accepted ally they can view, `guildId` first. An app showing one server
  at a time filters on `guildIds`, so an ally's event shared into that
  server shows there even for someone also in the host, and signs up
  through that server.
- Sign-ups: `PUT`/`DELETE /api/desktop/guilds/:guildId/events/:eventId/rsvp`
  and `/waitlist` run the website's own handlers (`putRsvp`, `deleteRsvp`,
  `putWaitlist`, `deleteWaitlist`, exported from `routes/events.ts`) behind
  `events:write` and the server's Event Bot switch, so roster rules, row
  locks, waitlist moves and bot notices are one piece of code.
- One phase rule for the tab, the banner and the app (`eventPhase`,
  `eventAlertDue`, `keepOnOverlay` in `packages/shared/src/desktop.ts`):
  cancelled; ended (ENDED/COMPLETED, end time passed, or 24 h after a start
  with no end time); live once started; soon within 15 min; else upcoming.
  ACTIVE is set when Discord setup finishes, not at the start, so "live" comes
  from the time. The banner is due in soon or live up to 5 min after the
  start. Ended events stay 1 h; cancelled ones only for people signed up,
  until 5 min after the start. `packages/shared/test/fixtures/eventPhases.json`
  is the table both ASOP and the app test against: change them together.
- Time: `/events` and `/alerts` send `serverNow`; the app corrects its clock
  from it, so a PC clock that is off doesn't move the countdown or the banner.
- Live: writes to Event, EventRsvp and EventWaitlist send
  `events-guild:<guildId>` (`LIVE_MODELS`), which only the desktop alerts
  stream subscribes to (`isLiveTopic` doesn't accept it from browsers); the
  app fetches again when told.
- Tests: `desktopEvents.test.ts` checks the list against the website's list
  for every kind of person and server, the sign-up flow and refusals, and
  replays a week of made-up events minute by minute (moved, nudged, called
  off, maybe, waitlisted, forgotten) checking that the banner and the tab
  always agree.
