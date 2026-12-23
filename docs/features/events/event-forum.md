# The event forum, made when missing (v1.71.0, allies' copies v1.71.1)

- Every event post goes through `ensureForumChannel(discordGuildId)` (bot
  `services/eventService.ts`): the host's post in `setupDiscordForEvent` and an
  accepting ally's in `setupDiscordForShare`. It returns the chosen forum
  (`GuildSettings.forumChannelId`, then the old `FORUM_CHANNEL_ID` fallback),
  looked up in that server's own cached channels: no call to Discord, and never
  another server's forum (the env fallback used to match Fleet 919's forum for
  any server without a setting).
- No forum chosen, or the chosen one deleted or not a forum: it uses a forum
  named `CREATABLE_CHANNELS.forum.name` ("events", the checklist's "Create it"
  name) if the server has one, else makes it (needs Manage Channels, already in
  `BOT_PERMISSIONS`; checked first, so a missing permission is a warning, not
  a failed Discord call). It saves it as the setting, gives the server's events
  still waiting for a post fresh setup attempts (as `applySettingsPatch` does),
  and logs `setup.forum` to `AdminLog` (posted to the admin feed). A chosen
  forum the bot can't post in is left alone: the setup checklist reports it.
- One lookup per server at a time (`forumInFlight`), so events set up together
  make one forum; reusing "events" by name covers a restart halfway through.
  A server Discord marks unavailable is skipped (its channel list can't be
  trusted), and the scheduler's retry tries again.
- Deleted posts: the bot listens for the raw `THREAD_DELETE` packet
  (`Events.Raw` in `index.ts`; discord.js only emits `ThreadDelete` for cached
  threads, and archived posts aren't cached after a restart).
  `forgetDeletedEventPost` clears `threadId`/`rosterMessageId` of a PENDING or
  ACTIVE event and resets its attempts, so `checkPendingDiscordSetup` posts a
  new one within a minute. Ended events aren't re-posted.
- Allies' copies without a post (v1.71.1): a share accepted while that server
  had no forum got its Discord event but no post (`EventAllianceGuild.threadId`
  null), and nothing went back to it. `checkPendingShareSetup` now also picks
  up accepted shares whose copy has no post (open events only), with the
  share's own `setupAttempts` backoff; `setupDiscordForShare` then adds the
  post (`addMissingSharePost`, through `createSharePost` like a new share) and
  links it from that server's Discord event, then refreshes every roster
  (sign-up changes made while the post was being made skipped it). The
  share's event is loaded with each sign-up's `guildId` and `tentative`
  (`loadShare`): without them the first roster tagged everyone with the host's
  server and listed maybes as Unassigned (`RsvpEntry` in `embeds.ts` now
  requires both). A deleted ally post is cleared
  the same way (`forgetDeletedEventPost`). Choosing a forum in settings
  (`applySettingsPatch`) or the bot making one (`ensureForumChannel`) resets
  those shares' attempts too.
