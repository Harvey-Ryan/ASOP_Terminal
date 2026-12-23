# Push-to-talk (v1.84.0)

- Forced by denying @everyone `UseVAD` (Use Voice Activity) on a voice channel.
  Rules: `packages/shared/src/pushToTalk.ts` (`pttReason`); the bot applies them in
  `services/pushToTalkService.ts`. Two ways in:
  - **An event's switch** (`Event.vcPtt`, copied to templates, Repeat and the
    next occurrence): all of its voice channels, whatever their size. In the
    event forms, and a button on the event's card that also works while it runs
    (`PATCH …/events/:eventId { vcPtt }`, event creators).
  - **Automatic** (Org Settings, off by default, server managers only):
    `GuildSettings.pttAutoEnabled`, `pttThreshold` (2-99), `pttChannelIds`, and
    `pttEventVcs` for event channels too. On at the threshold, off at two below
    it (`pttReleaseAt`), so it doesn't flap. Bots don't count.
- `syncPushToTalk(guildId)` makes one server right: on every voice join, leave
  and move, after an event's channels are made, on `/trigger/ptt/:guildId[/:eventId]`
  (settings or an event's switch changed) and every minute for anything missed.
  One pass per server at a time. With an event id, "already on" is ignored for
  its channels, so switching the event off isn't held up by the two-person gap;
  a channel at or over the automatic threshold stays push-to-talk.
- `PttLock`: one row per channel we changed, with what @everyone had before
  (`none` / `neutral` / `allow`), so only our own changes are undone. A channel
  that was already push-to-talk (an officer's, or the Briefing channel, made that
  way) gets no row and is never touched. Undoing `none` removes the whole
  @everyone entry, so the channel is in step with its category again. Someone
  undoing a lock by hand in Discord gets it back within a minute: switch it off
  in ASOP.
- The channel's own chat gets a notice when it switches on with people in it,
  removed when it switches off.
- Who is exempt: administrators, and roles allowed Use Voice Activity on the
  channel itself (Discord's own rules).
- Needs View Channel, Connect and Manage Permissions in the channel. The setup
  checklist reports chosen channels where one is missing; otherwise the bot
  warns once per channel. Connect isn't in the invite: @everyone usually has it.
- Nothing about a person is stored, so it isn't part of Your data.
- Tests: `pushToTalk.test.mjs` and `setup.test.mjs` in shared, `settings.test.ts`,
  `events.test.ts`, `eventTemplates.test.ts`.
