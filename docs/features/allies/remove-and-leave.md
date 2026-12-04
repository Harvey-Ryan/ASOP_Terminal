# Removing an ally and leaving a shared event (v1.71.0)

- An accepted share can end before the event starts: the host's event creators
  remove the ally (`DELETE …/events/:eventId/shares/:shareId`, the Remove
  button under "Shared With"), or the ally's server managers leave
  (`POST …/events/:eventId/shares/leave`, Leave event on the event; the same
  people who answer invitations). Rules: `shareEndDecision` in
  `packages/shared/src/allies.ts` (ACCEPTED only; `eventNotStarted` = status
  PENDING and the start time still ahead, since the scheduler turns PENDING
  into ACTIVE only at its next tick). A pending invitation is still withdrawn
  (deleted) by the host, or declined by the ally, as before.
- The share becomes `REMOVED` or `LEFT` (`ShareStatus`). Every read filters on
  ACCEPTED, so the ally loses the event at once; `toDto` hides ended shares,
  so the host's list drops them and the ally is back in the Share picker. The
  row stays as the marker that makes a later invitation (picker, `reinvite`,
  assistant) a PENDING one with `autoAccepted: false`, even from an ally that
  posts automatically (`canReinvite`). Declined invitations are unchanged.
- Repeating events: `shareNextOccurrence` passes on ACCEPTED shares only, so
  leaving or removing covers the rest of the series.
- One transaction holding the event row (`lockEvent`): status, then the
  sign-ups made from the ally's server (`EventRsvp.guildId`,
  `signUpsFromServer`) come off and `fillFromWaitlist` moves the line up
  (their own waitlist places go with them). API `endShare`
  (`lib/allyShares.ts`) and the bot's `endShareFromDiscord`
  (`services/allyShareEndService.ts`, for the assistant) do the same: keep
  them in step. Sign-ups from the host's server, or from a voice-channel join
  (no server), stay.
- Then `/trigger/share-revoked/:shareId` with a `ShareEndedPayload` (how it
  ended, whether the alliance ended, who did it, the Discord ids taken off, at
  most `SHARE_END_DM_MAX`). The bot's `revokeDiscordShare` claims the
  `EventAllianceGuild` row by deleting it, deletes the ally's Discord event,
  posts in the ally's thread and archives it, refreshes the host's roster, then
  `announceShareEnded` (`shareNoticeService.ts`): a notice to the other org's
  ally notices channel (left → host, removed → ally), a DM to the event's
  creator when an ally left, and a DM to each person taken off (paced, with
  "sign up again from the host's server").
- Backstop: `checkEndedShareCleanup` (scheduler) cleans up the Discord copy of
  LEFT / REMOVED / DECLINED shares of open events still holding an
  `EventAllianceGuild` after 5 minutes (no DMs or notices then).
- Ending an alliance (`removeAlly`) withdraws pending invitations both ways and
  ends the accepted shares of events that haven't started
  (`endSharesOnAllianceEnd`): the side that ended it leaves the other's events
  and removes the other from its own. Events under way keep their allies.
- Assistant: `share_event` with `stop: true` removes an ally from this
  server's event, or takes this server out of an ally's event (server
  managers), behind Confirm/Cancel.
