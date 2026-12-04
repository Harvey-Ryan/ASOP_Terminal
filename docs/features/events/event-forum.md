# The event forum, made when missing (v1.71.0)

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
  new one within a minute. Ended events and allies' copies aren't re-posted.
