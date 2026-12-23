// The setup checklist for a server's officers (v1.15.0): what's still missing
// for ASOP to work there, including Discord permissions the bot lacks in the
// channels it was given. The admin panel lists the same problems.

import { parsePttChannelIds } from './pushToTalk.js';

// ── Discord permissions ──────────────────────────────────────────────────────

export const PERMS = {
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  VIEW_AUDIT_LOG: 1n << 7n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  MANAGE_MESSAGES: 1n << 13n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  CONNECT: 1n << 20n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_EVENTS: 1n << 33n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  CREATE_EVENTS: 1n << 44n,
} as const;

/**
 * What the bot asks for when it's invited (v1.29.0), and why. Before, the
 * invite asked for Administrator, which many server owners refuse and which
 * made every permission check meaningless.
 */
export const BOT_PERMISSIONS: readonly [bigint, string, string][] = [
  [PERMS.VIEW_CHANNEL, 'View Channels', 'see the channels it posts in'],
  [PERMS.SEND_MESSAGES, 'Send Messages', 'post events, loot and auctions'],
  [PERMS.SEND_MESSAGES_IN_THREADS, 'Send Messages in Threads', 'post in event threads'],
  [PERMS.CREATE_PUBLIC_THREADS, 'Create Public Threads', 'start event and tournament posts'],
  [PERMS.MANAGE_THREADS, 'Manage Threads', 'rename, close and reopen event threads'],
  [PERMS.EMBED_LINKS, 'Embed Links', 'show event cards'],
  [PERMS.ATTACH_FILES, 'Attach Files', 'post bracket and match images'],
  [PERMS.READ_MESSAGE_HISTORY, 'Read Message History', 'update its own posts'],
  [PERMS.MANAGE_MESSAGES, 'Manage Messages', 'pin event posts'],
  [
    PERMS.MANAGE_CHANNELS,
    'Manage Channels',
    'create and remove event voice channels, and make an event forum if none is chosen',
  ],
  [PERMS.MANAGE_ROLES, 'Manage Roles', 'the loot draft picker role, and push-to-talk in voice channels'],
  [PERMS.MANAGE_EVENTS, 'Manage Events', 'keep Discord events in step with ASOP'],
  [PERMS.CREATE_EVENTS, 'Create Events', "add events to Discord's Events list"],
  [PERMS.VIEW_AUDIT_LOG, 'View Audit Log', 'find who added the bot, to send them the setup link'],
];
export const BOT_INVITE_PERMISSIONS: bigint = BOT_PERMISSIONS.reduce((all, [bit]) => all | bit, 0n);

/** The link that adds the bot to a server, with exactly BOT_PERMISSIONS. */
export function botInviteUrl(clientId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=${BOT_INVITE_PERMISSIONS}&scope=bot+applications.commands`;
}
const ALL = (1n << 64n) - 1n;

export interface DiscordOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}
export interface DiscordChannelInfo {
  id: string;
  name: string;
  type: number;
  parent_id?: string | null;
  permission_overwrites?: DiscordOverwrite[];
}
export interface DiscordRoleInfo {
  id: string;
  permissions: string;
}

/** A member's server-wide permissions: @everyone plus their roles. */
export function basePermissions(
  guildId: string,
  roles: readonly DiscordRoleInfo[],
  memberRoleIds: readonly string[],
): bigint {
  let perms = 0n;
  for (const r of roles) if (r.id === guildId || memberRoleIds.includes(r.id)) perms |= BigInt(r.permissions);
  return perms & PERMS.ADMINISTRATOR ? ALL : perms;
}

/** A member's permissions in a channel, after its overwrites (Discord's own order). */
export function channelPermissions(
  base: bigint,
  guildId: string,
  memberId: string,
  memberRoleIds: readonly string[],
  overwrites: readonly DiscordOverwrite[] = [],
): bigint {
  if (base & PERMS.ADMINISTRATOR) return ALL;
  let perms = base;
  const everyone = overwrites.find((o) => o.id === guildId);
  if (everyone) perms = (perms & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n,
    deny = 0n;
  for (const o of overwrites)
    if (o.type === 0 && memberRoleIds.includes(o.id)) {
      allow |= BigInt(o.allow);
      deny |= BigInt(o.deny);
    }
  perms = (perms & ~deny) | allow;
  const mine = overwrites.find((o) => o.type === 1 && o.id === memberId);
  if (mine) perms = (perms & ~BigInt(mine.deny)) | BigInt(mine.allow);
  return perms;
}

type Need = [bigint, string][];
const FORUM_NEEDS: Need = [
  [PERMS.VIEW_CHANNEL, 'View Channel'],
  [PERMS.SEND_MESSAGES, 'Create Posts'],
  [PERMS.SEND_MESSAGES_IN_THREADS, 'Send Messages in Posts'],
  [PERMS.EMBED_LINKS, 'Embed Links'],
  [PERMS.ATTACH_FILES, 'Attach Files'],
  [PERMS.READ_MESSAGE_HISTORY, 'Read Message History'],
];
const CATEGORY_NEEDS: Need = [
  [PERMS.VIEW_CHANNEL, 'View Channel'],
  [PERMS.MANAGE_CHANNELS, 'Manage Channels'],
];
const TEXT_NEEDS: Need = [
  [PERMS.VIEW_CHANNEL, 'View Channel'],
  [PERMS.SEND_MESSAGES, 'Send Messages'],
  [PERMS.EMBED_LINKS, 'Embed Links'],
];
/** Making a voice channel push-to-talk (v1.84.0). @everyone usually grants Connect, so the invite doesn't ask for it. */
const PTT_NEEDS: Need = [
  [PERMS.VIEW_CHANNEL, 'View Channel'],
  [PERMS.CONNECT, 'Connect'],
  [PERMS.MANAGE_ROLES, 'Manage Permissions'],
];
/** The AI assistant replies to questions, in channels and their threads (v1.56.0). */
const ASSISTANT_NEEDS: Need = [
  [PERMS.VIEW_CHANNEL, 'View Channel'],
  [PERMS.SEND_MESSAGES, 'Send Messages'],
  [PERMS.SEND_MESSAGES_IN_THREADS, 'Send Messages in Threads'],
  [PERMS.READ_MESSAGE_HISTORY, 'Read Message History'],
];

// ── The checklist ────────────────────────────────────────────────────────────

/**
 * Channels the checklist can make with one click (v1.29.0): the setting it fills,
 * Discord's channel type (15 forum, 4 category, 0 text) and the name it gets.
 */
export const CREATABLE_CHANNELS = {
  forum: { setting: 'forumChannelId', type: 15, name: 'events', what: 'an "events" forum' },
  voice: { setting: 'voiceCategoryId', type: 4, name: 'Event Voice', what: 'an "Event Voice" category' },
  dkp: { setting: 'dkpAnnouncementChannelId', type: 0, name: 'auctions', what: 'an "auctions" channel' },
  tournaments: { setting: 'tournamentChannelId', type: 15, name: 'tournaments', what: 'a "tournaments" forum' },
} as const;
export type CreatableChannel = keyof typeof CREATABLE_CHANNELS;
export const isCreatableChannel = (v: unknown): v is CreatableChannel =>
  typeof v === 'string' && Object.hasOwn(CREATABLE_CHANNELS, v);

/** Where on the website a step is fixed (a settings page, or creating an event). */
export type SetupPage =
  'event-bot' | 'loot' | 'dkp' | 'tournaments' | 'bot' | 'allies' | 'jobs' | 'assistant' | 'new-event';

export interface SetupStep {
  key: string;
  label: string;
  done: boolean;
  /** Nice to have; doesn't count as unfinished */
  optional?: boolean;
  /** Something chosen that doesn't work (deleted, or the bot lacks permissions), rather than not chosen yet */
  broken?: boolean;
  /** What's set ("#operations"), or what's wrong ("The bot is missing Create Posts.") */
  detail?: string;
  page: SetupPage;
  /** Not chosen (or deleted): the website offers to create it (v1.29.0) */
  create?: CreatableChannel;
}

export interface SetupChecklistDto {
  steps: SetupStep[];
  /** Officers hid the card on the server page; the settings page still shows it */
  hidden: boolean;
  /** Discord couldn't be asked, so channels and permissions weren't checked */
  discordChecked: boolean;
}

/** What the checklist needs from Discord: the server's channels and roles, and the bot's roles. */
export interface SetupDiscord {
  guildId: string;
  botId: string;
  botRoleIds: string[];
  channels: DiscordChannelInfo[];
  roles: DiscordRoleInfo[];
}

export interface SetupInput {
  /** The GuildSettings row (null when never saved) */
  settings: Record<string, unknown> | null;
  hasEvents: boolean;
  discord: SetupDiscord | null;
  /** The AI assistant's channels when it's switched on (v1.56.0); omitted = not on. */
  assistantChannelIds?: string[];
}

/** Required, unfinished steps in plain words: the admin panel's "looks unfinished" list. */
export function setupProblems(steps: readonly SetupStep[]): string[] {
  return steps.filter((s) => !s.done && !s.optional).map((s) => (s.detail ? `${s.label}: ${s.detail}` : s.label));
}

export function setupChecklist({ settings: s, hasEvents, discord, assistantChannelIds }: SetupInput): SetupStep[] {
  const on = (k: string) => !s || s[k] !== false;
  const str = (k: string) => (s && typeof s[k] === 'string' && s[k] ? (s[k] as string) : null);
  const base = discord ? basePermissions(discord.guildId, discord.roles, discord.botRoleIds) : 0n;
  const steps: SetupStep[] = [];

  /** A channel setting: chosen, still there, and usable by the bot. */
  const channel = (
    key: string,
    label: string,
    setting: string,
    page: SetupPage,
    needs: Need,
    kind: string,
    why: string,
  ) => {
    const id = str(setting);
    const create = isCreatableChannel(key) ? key : undefined;
    if (!id) return steps.push({ key, label, done: false, detail: why, page, ...(create && { create }) });
    if (!discord) return steps.push({ key, label, done: true, page });
    const ch = discord.channels.find((c) => c.id === id);
    if (!ch)
      return steps.push({
        key,
        label,
        done: false,
        detail: `The chosen ${kind} was deleted. Pick another.`,
        page,
        broken: true,
        ...(create && { create }),
      });
    const name = ch.type === 4 ? ch.name : `#${ch.name}`;
    // A channel in a category takes the category's overwrites only when it's synced; Discord stores them on the channel either way.
    const have = channelPermissions(base, discord.guildId, discord.botId, discord.botRoleIds, ch.permission_overwrites);
    const missing = needs.filter(([bit]) => !(have & bit)).map(([, n]) => n);
    return steps.push(
      missing.length
        ? {
            key,
            label,
            done: false,
            detail: `The bot is missing ${missing.join(', ')} in ${name}.`,
            page,
            broken: true,
          }
        : { key, label, done: true, detail: name, page },
    );
  };

  // No time zone step (v1.21.2): everyone sees event times in their own time zone,
  // whatever the server's setting is.

  if (on('eventBotEnabled')) {
    channel(
      'forum',
      'Choose an event forum',
      'forumChannelId',
      'event-bot',
      FORUM_NEEDS,
      'forum',
      'Without one, the bot makes an "events" forum for your next event.',
    );
    channel(
      'voice',
      'Choose a voice channel category',
      'voiceCategoryId',
      'event-bot',
      CATEGORY_NEEDS,
      'category',
      'Events get no voice channels without it.',
    );
    if (discord && !(base & (PERMS.MANAGE_EVENTS | PERMS.CREATE_EVENTS))) {
      steps.push({
        key: 'events-perm',
        label: 'Let the bot create Discord events',
        done: false,
        detail: "The bot is missing Manage Events, so events don't show in Discord's Events list.",
        page: 'event-bot',
        broken: true,
      });
    }
    const creators = (() => {
      try {
        return (JSON.parse(String(s?.['eventCreatorRoles'] ?? '[]')) as unknown[]).length;
      } catch {
        return 0;
      }
    })();
    steps.push({
      key: 'creators',
      label: 'Choose who can create events',
      done: creators > 0,
      optional: true,
      detail: creators ? `${creators} role${creators === 1 ? '' : 's'}` : 'Only server managers can, for now.',
      page: 'event-bot',
    });
  }
  // Server-wide: the loot draft gives the current picker a role (v1.29.0: the
  // invite no longer grants Administrator, so this can be missing).
  if (discord && on('lootEnabled') && !(base & PERMS.MANAGE_ROLES)) {
    steps.push({
      key: 'roles-perm',
      label: 'Let the bot manage roles',
      done: false,
      detail:
        "The bot is missing Manage Roles, so the loot draft can't mark whose pick it is, and voice channels can't be push-to-talk.",
      page: 'loot',
      broken: true,
    });
  }
  // The loot channel is optional (v1.22.0): event loot posts in the event's thread.
  if (on('dkpEnabled'))
    channel(
      'dkp',
      'Choose an auction announcements channel',
      'dkpAnnouncementChannelId',
      'dkp',
      TEXT_NEEDS,
      'channel',
      "Auctions aren't announced without it.",
    );
  if (on('tournamentsEnabled'))
    channel(
      'tournaments',
      'Choose a tournament forum',
      'tournamentChannelId',
      'tournaments',
      FORUM_NEEDS,
      'forum',
      "Tournaments aren't posted without it.",
    );

  // Optional channels: only checked once chosen.
  if (discord) {
    for (const [setting, key, label, page] of [
      ['lootChannelId', 'loot', 'Loot results channel', 'loot'],
      ['statusChannelId', 'status', 'ASOP status channel', 'bot'],
      ['allyNoticeChannelId', 'allies', 'Ally notices channel', 'allies'],
      ['h2hChannelId', 'h2h', 'Head-to-head results channel', 'tournaments'],
      ['jobsChannelId', 'jobs', 'Job board channel', 'jobs'],
      ['starStringsChannelId', 'starstrings', 'StarStrings updates channel', 'bot'],
    ] as const) {
      if (!str(setting)) continue;
      const before = steps.length;
      channel(key, label, setting, page, TEXT_NEEDS, 'channel', '');
      if (steps[before]!.done) steps.pop(); // fine: nothing to show
    }
  }

  // Automatic push-to-talk channels (v1.84.0): only problems are shown.
  if (discord && s?.['pttAutoEnabled'] === true) {
    for (const id of parsePttChannelIds(str('pttChannelIds'))) {
      const ch = discord.channels.find((c) => c.id === id);
      const have = ch
        ? channelPermissions(base, discord.guildId, discord.botId, discord.botRoleIds, ch.permission_overwrites)
        : 0n;
      const missing = PTT_NEEDS.filter(([bit]) => !(have & bit)).map(([, n]) => n);
      if (ch && !missing.length) continue;
      steps.push({
        key: `ptt-${id}`,
        label: 'Automatic push-to-talk',
        done: false,
        broken: true,
        detail: ch
          ? `The bot is missing ${missing.join(', ')} in ${ch.name}, so it can't make it push-to-talk.`
          : 'A chosen voice channel was deleted. Take it off the list.',
        page: 'bot',
      });
    }
  }

  // The AI assistant's channels (v1.56.0): only problems are shown.
  if (discord && assistantChannelIds) {
    for (const id of assistantChannelIds) {
      const ch = discord.channels.find((c) => c.id === id);
      if (!ch) {
        steps.push({
          key: `assistant-${id}`,
          label: 'AI assistant channel',
          done: false,
          broken: true,
          detail: 'A channel the assistant answers in was deleted. Pick another.',
          page: 'assistant',
        });
        continue;
      }
      const have = channelPermissions(
        base,
        discord.guildId,
        discord.botId,
        discord.botRoleIds,
        ch.permission_overwrites,
      );
      const missing = ASSISTANT_NEEDS.filter(([bit]) => !(have & bit)).map(([, n]) => n);
      if (missing.length)
        steps.push({
          key: `assistant-${id}`,
          label: 'AI assistant channel',
          done: false,
          broken: true,
          detail: `The bot is missing ${missing.join(', ')} in #${ch.name}, so it can't answer there.`,
          page: 'assistant',
        });
    }
  }

  if (on('eventBotEnabled'))
    steps.push({
      key: 'first-event',
      label: 'Create your first event',
      done: hasEvents,
      optional: true,
      page: 'new-event',
    });
  return steps;
}
