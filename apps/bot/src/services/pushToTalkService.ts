// Push-to-talk in voice channels (v1.84.0): makes Discord match the rules in
// packages/shared/src/pushToTalk.ts by denying @everyone "Use Voice Activity".
// Every channel we change has a PttLock row with what was there before, so
// only our own changes are undone. docs/features/events/push-to-talk.md

import { ChannelType, PermissionFlagsBits, type Guild, type VoiceBasedChannel, type VoiceChannel } from 'discord.js';
import { PTT_THRESHOLD_DEFAULT, parsePttChannelIds, pttReason, pttReleaseAt, type PttRules } from '@dem/shared';
import type { PttLock } from '@prisma/client';
import { prisma } from '../db.js';
import { client } from '../client.js';

const VAD = PermissionFlagsBits.UseVAD;

/** Channels we already said we can't change, so a busy evening isn't hundreds of warnings. */
const warned = new Set<string>();

// One pass per server at a time; asks made meanwhile share one more pass.
const running = new Map<string, { again: boolean; fresh: Set<string> }>();

/**
 * Brings a server's voice channels in line with its settings and events.
 * `freshEventId`: that event's switch was just changed, so its channels are
 * judged by the threshold itself, not by "already on".
 */
export async function syncPushToTalk(guildId: string, freshEventId?: string): Promise<void> {
  const current = running.get(guildId);
  if (current) {
    current.again = true;
    if (freshEventId) current.fresh.add(freshEventId);
    return;
  }
  const state = { again: false, fresh: new Set(freshEventId ? [freshEventId] : []) };
  running.set(guildId, state);
  try {
    do {
      const fresh = state.fresh;
      state.again = false;
      state.fresh = new Set();
      await syncGuild(guildId, fresh);
    } while (state.again);
  } finally {
    running.delete(guildId);
  }
}

async function syncGuild(guildId: string, fresh: ReadonlySet<string>): Promise<void> {
  const guild = client.guilds.cache.get(guildId);
  if (guild && !guild.available) return; // an outage: its channel list can't be trusted
  const [settings, locks, events] = await Promise.all([
    prisma.guildSettings.findFirst({
      where: { guild: { guildId } },
      select: { pttAutoEnabled: true, pttThreshold: true, pttChannelIds: true, pttEventVcs: true },
    }),
    prisma.pttLock.findMany({ where: { guildId } }),
    prisma.event.findMany({
      where: { guildId, vcIds: { not: '[]' }, botCleanedUp: false },
      select: { id: true, vcIds: true, vcPtt: true },
    }),
  ]);
  const rules: PttRules = {
    autoEnabled: settings?.pttAutoEnabled ?? false,
    threshold: settings?.pttThreshold ?? PTT_THRESHOLD_DEFAULT,
    channelIds: parsePttChannelIds(settings?.pttChannelIds),
    eventVcs: settings?.pttEventVcs ?? false,
  };
  const eventOf = new Map<string, { id: string; ptt: boolean }>();
  for (const e of events) for (const id of JSON.parse(e.vcIds) as string[]) eventOf.set(id, { id: e.id, ptt: e.vcPtt });
  const lockOf = new Map(locks.map((l) => [l.channelId, l]));

  const ids = new Set([...lockOf.keys(), ...eventOf.keys(), ...(rules.autoEnabled ? rules.channelIds : [])]);
  for (const channelId of ids) {
    const lock = lockOf.get(channelId) ?? null;
    // Only this server's own channels, whatever id was saved.
    const channel = guild?.channels.cache.get(channelId);
    if (!guild || channel?.type !== ChannelType.GuildVoice) {
      if (lock) await prisma.pttLock.deleteMany({ where: { channelId } }); // deleted, or the bot left
      continue;
    }
    const event = eventOf.get(channelId) ?? null;
    const people = peopleIn(channel);
    const reason = pttReason(rules, {
      channelId,
      people,
      locked: !!lock && !(event && fresh.has(event.id)),
      event,
    });
    try {
      if (reason) await switchOn(guild, channel, lock, reason, people, rules.threshold);
      else if (lock) await switchOff(guild, channel, lock);
    } catch (err) {
      warnOnce(channel, `Couldn't change push-to-talk in ${channelId} (${guildId}):`, err);
    }
  }
}

/** Counted from voice states, not channel.members: that skips people Discord hasn't told us about yet. */
function peopleIn(channel: VoiceBasedChannel): number {
  return channel.guild.voiceStates.cache.filter((v) => v.channelId === channel.id && !v.member?.user.bot).size;
}

function warnOnce(channel: VoiceChannel, message: string, err?: unknown): void {
  if (warned.has(channel.id)) return;
  warned.add(channel.id);
  console.warn(`[ptt] ${message}`, ...(err === undefined ? [] : [err]));
}

/** Discord needs all three to change a voice channel's permissions. */
function canChange(guild: Guild, channel: VoiceChannel): boolean {
  const me = guild.members.me;
  const missing = me
    ? channel
        .permissionsFor(me)
        .missing([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.ManageRoles])
    : ['the bot itself'];
  if (missing.length === 0) return true;
  warnOnce(channel, `Can't change push-to-talk in ${channel.id} (${guild.id}): missing ${missing.join(', ')}`);
  return false;
}

/**
 * @everyone's entry on the channel, asked from Discord: our copy only follows
 * a change once Discord reports it back, and undoing from an old copy would
 * leave the channel push-to-talk for good.
 */
async function freshEveryone(guild: Guild, channel: VoiceChannel) {
  await guild.channels.fetch(channel.id, { force: true });
  return channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
}

async function switchOn(
  guild: Guild,
  channel: VoiceChannel,
  lock: PttLock | null,
  reason: 'event' | 'busy',
  people: number,
  threshold: number,
): Promise<void> {
  const everyone = guild.roles.everyone;
  // Already push-to-talk: ours, or an officer's own (a Briefing channel too), which we leave alone.
  if (channel.permissionOverwrites.cache.get(everyone.id)?.deny.has(VAD)) return;
  if (!canChange(guild, channel)) return;
  const now = await freshEveryone(guild, channel);
  if (now?.deny.has(VAD)) return;

  if (!lock) {
    // Recorded first, so a restart halfway through can still undo it.
    const previous = !now ? 'none' : now.allow.has(VAD) ? 'allow' : 'neutral';
    await prisma.pttLock.create({ data: { channelId: channel.id, guildId: guild.id, previous } });
  }
  try {
    await channel.permissionOverwrites.edit(
      everyone,
      { UseVAD: false },
      { reason: reason === 'event' ? 'ASOP: push-to-talk is on for this event' : `ASOP: ${people} people in here` },
    );
  } catch (err) {
    if (!lock) await prisma.pttLock.deleteMany({ where: { channelId: channel.id } });
    throw err;
  }
  warned.delete(channel.id);
  if (!lock && people > 0) await postNotice(guild, channel, reason, people, threshold);
}

async function switchOff(guild: Guild, channel: VoiceChannel, lock: PttLock): Promise<void> {
  const everyone = guild.roles.everyone;
  if (!canChange(guild, channel)) return; // the row stays, so it's tried again
  const now = await freshEveryone(guild, channel);
  if (now?.deny.has(VAD)) {
    const reason = 'ASOP: push-to-talk is off again';
    // An @everyone entry we added and nobody else used goes away whole, so the
    // channel matches its category again.
    if (lock.previous === 'none' && now.deny.bitfield === VAD && now.allow.bitfield === 0n) await now.delete(reason);
    else
      await channel.permissionOverwrites.edit(
        everyone,
        { UseVAD: lock.previous === 'allow' ? true : null },
        { reason },
      );
  }
  warned.delete(channel.id);
  await prisma.pttLock.deleteMany({ where: { channelId: channel.id } });
  if (lock.noticeId) await channel.messages.delete(lock.noticeId).catch(() => null); // may be gone already
}

/** Says it in the channel's own chat: without a key set, people would just seem muted. */
async function postNotice(
  guild: Guild,
  channel: VoiceChannel,
  reason: 'event' | 'busy',
  people: number,
  threshold: number,
): Promise<void> {
  const me = guild.members.me;
  if (!me || !channel.permissionsFor(me).has(PermissionFlagsBits.SendMessages)) return;
  const why =
    reason === 'event'
      ? 'An organiser switched it on for this event.'
      : `There are ${people} people in here. Voice activity comes back when ${pttReleaseAt(threshold)} or fewer are left.`;
  try {
    const msg = await channel.send({
      content: `🎙️ **Push-to-talk is on.** ${why}\n-# Can't be heard? Set a push-to-talk key in Discord's User Settings → Voice & Video.`,
      allowedMentions: { parse: [] },
    });
    await prisma.pttLock.updateMany({ where: { channelId: channel.id }, data: { noticeId: msg.id } });
  } catch (err) {
    console.warn(`[ptt] Couldn't post the push-to-talk notice in ${channel.id}:`, err);
  }
}

/** Every server that uses it: at start-up and every minute, for anything missed while the bot was away. */
export async function syncAllPushToTalk(): Promise<void> {
  const [servers, locks, events] = await Promise.all([
    prisma.guildSettings.findMany({
      where: { pttAutoEnabled: true },
      select: { guild: { select: { guildId: true } } },
    }),
    prisma.pttLock.findMany({ distinct: ['guildId'], select: { guildId: true } }),
    prisma.event.findMany({
      where: { vcPtt: true, vcIds: { not: '[]' }, botCleanedUp: false },
      distinct: ['guildId'],
      select: { guildId: true },
    }),
  ]);
  const ids = new Set([...servers.map((s) => s.guild.guildId), ...[...locks, ...events].map((x) => x.guildId)]);
  for (const id of ids) await syncPushToTalk(id);
}
