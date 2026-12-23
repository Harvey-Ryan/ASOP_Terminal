import { syncPushToTalk } from './pushToTalkService.js';
import { createHash } from 'node:crypto';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  DiscordAPIError,
  EmbedBuilder,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  PermissionFlagsBits,
} from 'discord.js';
import type { ForumChannel, Message } from 'discord.js';
import { prisma } from '../db.js';
import { client } from '../client.js';
import { buildRosterEmbed, buildRoleButtons, buildPostEventEmbed } from '../utils/embeds.js';
import { WAITLIST_ORDER } from './waitlistService.js';
import { getGuildDkpLabel } from '../utils/dkpLabel.js';
import type { EventPoll, EventRole, ShareEndedPayload } from '@dem/shared';
import {
  CREATABLE_CHANNELS,
  nextOccurrence,
  isRecurType,
  isValidTimeZone,
  planShares,
  serverLabel,
  parseBriefing,
  remapBriefingRoles,
  sanitizeBriefing,
} from '@dem/shared';
import { announceShareEnded, handleShareNotice } from './shareNoticeService.js';
import { carryPartnerShares } from './partnerShareService.js';

// Planned pauses between Discord calls; not counted as slow by the scheduler (utils/pacing.ts).
import { pacedSleep as sleep } from '../utils/pacing.js';

async function buildGuildTagMap(roles: EventRole[]): Promise<Record<string, string>> {
  const guildIds = [...new Set(roles.filter((r) => r.guildId).map((r) => r.guildId as string))];
  if (guildIds.length === 0) return {};
  const rows = await prisma.$queryRaw<{ guildId: string; allianceTag: string | null }[]>`
    SELECT g."guildId", gs."allianceTag"
    FROM "Guild" g
    LEFT JOIN "GuildSettings" gs ON gs."guildId" = g.id
    WHERE g."guildId" = ANY(${guildIds})
  `;
  const map: Record<string, string> = {};
  for (const row of rows) {
    if (row.allianceTag) map[row.guildId] = row.allianceTag;
  }
  return map;
}

/**
 * Joint ops (v1.20.0): each taking-part server's tag (ally tag, else name) on a
 * shared event, so its roster shows who's from where. Undefined when not shared.
 */
async function buildServerTags(eventId: string, hostGuildId: string): Promise<Record<string, string> | undefined> {
  const allies = await prisma.eventAllianceGuild.findMany({ where: { eventId }, select: { discordGuildId: true } });
  if (allies.length === 0) return undefined;
  const ids = [hostGuildId, ...allies.map((a) => a.discordGuildId)];
  const guilds = await prisma.guild.findMany({
    where: { guildId: { in: ids } },
    select: { guildId: true, name: true, settings: { select: { allianceTag: true } } },
  });
  return Object.fromEntries(
    ids.map((id) => {
      const g = guilds.find((x) => x.guildId === id);
      return [id, serverLabel(g?.settings?.allianceTag, g?.name)];
    }),
  );
}

function buildScheduledEventDescription(
  description: string | null,
  guildId: string,
  threadId: string | null,
): string | undefined {
  const link = threadId ? `https://discord.com/channels/${guildId}/${threadId}` : null;
  const suffix = link ? `\n\n📋 Discussion: ${link}` : '';
  let desc = description;
  if (desc && desc.length + suffix.length > 1000) desc = desc.slice(0, 999 - suffix.length) + '…';
  if (desc) return `${desc}${suffix}`;
  if (link) return `📋 Discussion: ${link}`;
  return undefined;
}

// ── Create VCs for an event (idempotent — skips if already created) ──────────

export async function createVcsForEvent(eventId: string): Promise<void> {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) return;

  const vcNames = JSON.parse(event.vcNames) as string[];
  const existingIds: string[] = JSON.parse(event.vcIds);
  if (existingIds.length > 0) return;
  if (vcNames.length === 0 && !event.briefingChannel) return;

  try {
    const guild = await client.guilds.fetch(event.guildId);
    const categoryId = await resolveVcCategoryId(event.guildId);
    const createdIds: string[] = [];

    for (const vcName of vcNames) {
      const vc = await guild.channels.create({
        name: `🎙️ ${vcName}`,
        type: ChannelType.GuildVoice,
        ...(categoryId ? { parent: categoryId } : {}),
      });
      createdIds.push(vc.id);
    }

    if (event.briefingChannel) {
      const briefing = await guild.channels.create({
        name: '📋 Briefing',
        type: ChannelType.GuildVoice,
        ...(categoryId ? { parent: categoryId } : {}),
        permissionOverwrites: [{ id: guild.id, deny: [PermissionFlagsBits.UseVAD] }],
      });
      createdIds.push(briefing.id);
    }

    await prisma.event.update({
      where: { id: event.id },
      data: { vcIds: JSON.stringify(createdIds), lastVcActivityAt: new Date() },
    });
    // The event's push-to-talk switch (v1.84.0). After creating them, so they keep their category's permissions.
    await syncPushToTalk(event.guildId).catch((err) =>
      console.error(`[bot] Push-to-talk for event ${eventId} failed:`, err),
    );

    if (event.threadId && createdIds.length > 0) {
      const thread = await client.channels.fetch(event.threadId).catch(() => null);
      if (thread?.isThread()) {
        const mentions = createdIds.map((id) => `<#${id}>`).join(', ');
        const ts = Math.floor(event.startTime.getTime() / 1000);
        await thread.send(
          `🎙️ Voice channels ready for **${event.name}**! Join: ${mentions} — event starts <t:${ts}:R>`,
        );
      }
    }
  } catch (err) {
    console.error(`[bot] Failed to create VCs for event ${eventId}:`, err);
  }
}

// ── Setup Discord entities for a pending web-created event ────────────────────

const setupInFlight = new Set<string>();

export async function setupDiscordForEvent(eventId: string) {
  if (setupInFlight.has(eventId)) {
    console.log(`[setupDiscordForEvent] already in progress — skipping ${eventId}`);
    return;
  }
  setupInFlight.add(eventId);
  try {
    await _setupDiscordForEvent(eventId);
  } finally {
    setupInFlight.delete(eventId);
  }
}

async function _setupDiscordForEvent(eventId: string) {
  console.log(`[setupDiscordForEvent] start — eventId=${eventId}`);
  const event = await prisma.event.findUniqueOrThrow({
    where: { id: eventId },
    include: { rsvps: true, waitlist: WAITLIST_ORDER },
  });
  console.log(
    `[setupDiscordForEvent] event loaded — name="${event.name}" imageUrl=${event.imageUrl ?? 'null'} threadId=${event.threadId ?? 'null'} discordEventId=${event.discordEventId ?? 'null'}`,
  );

  const guild = await client.guilds.fetch(event.guildId);
  const roles = JSON.parse(event.roles) as EventRole[];
  const guildTagMap = await buildGuildTagMap(roles);
  const serverTags = await buildServerTags(event.id, event.guildId);
  let { discordEventId, threadId, rosterMessageId } = event;

  // ── Forum thread ──────────────────────────────────────────────────────────

  if (!threadId) {
    // Makes an "events" forum when none is set or the chosen one is gone (v1.71.0).
    const forum = await ensureForumChannel(event.guildId).catch((err) => {
      console.error(`[setupDiscordForEvent] Couldn't find or make the event forum in ${event.guildId}:`, err);
      return null;
    });
    console.log(`[setupDiscordForEvent] forum=${forum?.id ?? 'null'}`);
    if (forum) {
      try {
        console.log(`[setupDiscordForEvent] fetching image attachment — imageUrl=${event.imageUrl ?? 'null'}`);
        const imageAttachment = event.imageUrl ? await fetchImageAttachment(event.imageUrl) : null;
        console.log(
          `[setupDiscordForEvent] imageAttachment=${imageAttachment ? `ok (${imageAttachment.filename})` : 'null'}`,
        );
        const embed = buildRosterEmbed(event, undefined, imageAttachment?.filename, guildTagMap, serverTags);
        const components = buildRoleButtons(event.id, roles, event.rsvps, event.guildId, !!event.briefingPublishedAt);
        const thread = await forum.threads.create({
          name: event.name,
          message: {
            embeds: [embed],
            components,
            files: imageAttachment ? [imageAttachment.builder] : [],
          },
        });
        threadId = thread.id;
        // The starter message is the first message in the thread
        const starter = await thread.fetchStarterMessage();
        rosterMessageId = starter?.id ?? null;
        // Persist immediately so any concurrent Interested clicks can post to the thread
        await prisma.event.update({ where: { id: event.id }, data: { threadId, rosterMessageId } });

        // Post poll below the embed if one was configured
        const pollDataRaw = event.pollData;
        if (pollDataRaw) {
          try {
            const poll = JSON.parse(pollDataRaw) as EventPoll;
            await thread.send({
              poll: {
                question: { text: poll.question },
                answers: poll.options.map((opt: string) => ({ text: opt })),
                duration: poll.duration,
                allowMultiselect: poll.allowMultiselect,
              },
            });
          } catch (pollErr) {
            console.error('[bot] Failed to post poll to thread:', pollErr);
          }
        }
      } catch (err) {
        console.error('[bot] Failed to create forum thread:', err);
      }
    }
  }

  // ── Discord Scheduled Event ───────────────────────────────────────────────

  if (!discordEventId && event.startTime > new Date()) {
    console.log(`[setupDiscordForEvent] creating Discord scheduled event — imageUrl=${event.imageUrl ?? 'null'}`);
    try {
      let imageDataUri: string | undefined;
      if (event.imageUrl) {
        imageDataUri = await fetchImageAsDataUri(event.imageUrl);
        console.log(
          `[setupDiscordForEvent] imageDataUri for scheduled event: ${imageDataUri ? `ok (${imageDataUri.length} chars)` : 'undefined'}`,
        );
      }

      // External events require an end time — default to start + 2 hours
      const scheduledEndTime = event.endTime ?? new Date(event.startTime.getTime() + 2 * 60 * 60_000);

      const scheduled = await guild.scheduledEvents.create({
        name: event.name,
        description: buildScheduledEventDescription(event.description, event.guildId, threadId),
        scheduledStartTime: event.startTime,
        scheduledEndTime,
        privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
        entityType: GuildScheduledEventEntityType.External,
        entityMetadata: { location: event.musterPoint ?? event.name },
        ...(imageDataUri ? { image: imageDataUri } : {}),
      });
      discordEventId = scheduled.id;
      console.log(`[setupDiscordForEvent] Discord scheduled event created — id=${discordEventId}`);
      // Persist immediately — GuildScheduledEventUserAdd can fire within milliseconds
      await prisma.event.update({ where: { id: event.id }, data: { discordEventId } });
    } catch (err) {
      console.error('[bot] Failed to create Discord scheduled event:', err);
    }
  } else {
    console.log(
      `[setupDiscordForEvent] skipping scheduled event creation — discordEventId=${discordEventId ?? 'null'} startTime=${event.startTime.toISOString()} now=${new Date().toISOString()}`,
    );
  }

  await prisma.event.update({
    where: { id: event.id },
    data: { discordEventId, threadId, rosterMessageId },
  });

  // ── Post Discord event link to configured text channel (host guild) ───────
  if (!event.discordEventId && discordEventId) {
    await postEventLink(event.guildId, discordEventId).catch((err) =>
      console.error('[bot] postEventLink failed for host guild:', err),
    );
  }

  // ── Immediate VC creation (start < 30 min away) — host guild only ────────
  if (event.startTime.getTime() - Date.now() < 30 * 60_000) {
    await createVcsForEvent(eventId);
  }
}

// ── Sync Discord entities after an event edit ────────────────────────────────

export async function syncDiscordEvent(eventId: string) {
  forgetRosterWrites(eventId); // this edits the roster messages too
  console.log(`[syncDiscordEvent] start — eventId=${eventId}`);
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { rsvps: true, waitlist: WAITLIST_ORDER },
  });
  if (!event) {
    console.warn(`[syncDiscordEvent] event not found — ${eventId}`);
    return;
  }
  console.log(
    `[syncDiscordEvent] event loaded — name="${event.name}" imageUrl=${event.imageUrl ?? 'null'} discordEventId=${event.discordEventId ?? 'null'} threadId=${event.threadId ?? 'null'} status=${event.status}`,
  );

  // ── Update Discord Scheduled Event ───────────────────────────────────────
  if (event.discordEventId && event.status !== 'COMPLETED' && event.status !== 'CANCELLED') {
    console.log(`[syncDiscordEvent] updating Discord scheduled event ${event.discordEventId}`);
    try {
      const guild = await client.guilds.fetch(event.guildId);
      // Fetch with explicit error discrimination — we must NOT null out discordEventId
      // on transient errors (429, network blip) because that breaks GuildScheduledEventUserAdd
      // lookups for all subsequent "Interested" clicks. Only a genuine 404 (Unknown Guild
      // Scheduled Event, code 10070) means the event was actually deleted externally.
      let scheduled: Awaited<ReturnType<typeof guild.scheduledEvents.fetch>> | null = null;
      let genuinelyDeleted = false;
      try {
        scheduled = await guild.scheduledEvents.fetch(event.discordEventId);
      } catch (fetchErr) {
        // Discord API error code 10070 = Unknown Guild Scheduled Event (genuine 404)
        if (fetchErr instanceof DiscordAPIError && fetchErr.code === 10070) {
          genuinelyDeleted = true;
          console.warn(
            `[syncDiscordEvent] scheduled event ${event.discordEventId} confirmed deleted (10070) — clearing stored id for recreation`,
          );
        } else {
          // Transient error (rate limit, network, permissions) — log and skip the update.
          // Do NOT clear discordEventId; that would break GuildScheduledEventUserAdd lookups.
          console.error(
            `[syncDiscordEvent] transient error fetching scheduled event ${event.discordEventId}:`,
            fetchErr,
          );
        }
      }

      if (scheduled) {
        const scheduledEndTime = event.endTime ?? new Date(event.startTime.getTime() + 2 * 60 * 60_000);
        let imageField: { image: string | null } | Record<string, never> = {};
        if (event.imageUrl) {
          console.log(`[syncDiscordEvent] fetching data URI for scheduled event — imageUrl=${event.imageUrl}`);
          const uri = await fetchImageAsDataUri(event.imageUrl);
          console.log(`[syncDiscordEvent] data URI result: ${uri ? `ok (${uri.length} chars)` : 'undefined'}`);
          if (uri) imageField = { image: uri };
          else console.warn(`[syncDiscordEvent] data URI was undefined — scheduled event image will NOT be updated`);
        } else {
          imageField = { image: null };
          console.log(`[syncDiscordEvent] no imageUrl — clearing scheduled event image`);
        }
        // Discord rejects scheduledStartTime edits on already-active events.
        // Only include time fields when the event hasn't started yet.
        const timeFields =
          event.startTime > new Date() ? { scheduledStartTime: event.startTime, scheduledEndTime } : {};
        await scheduled.edit({
          name: event.name,
          description: buildScheduledEventDescription(event.description, event.guildId, event.threadId),
          entityMetadata: { location: event.musterPoint ?? event.name },
          ...timeFields,
          ...imageField,
        });
        console.log(`[syncDiscordEvent] Discord scheduled event updated`);
      } else if (genuinelyDeleted) {
        // Confirmed deleted — null out so checkPendingDiscordSetup can recreate it.
        await prisma.event.update({ where: { id: event.id }, data: { discordEventId: null } });
      }
    } catch (err) {
      console.error('[bot] Failed to update Discord scheduled event:', err);
    }
  } else {
    console.log(
      `[syncDiscordEvent] skipping scheduled event update — discordEventId=${event.discordEventId ?? 'null'} status=${event.status}`,
    );
  }

  // ── Update forum thread name + roster embed ───────────────────────────────
  const roles = JSON.parse(event.roles) as EventRole[];
  const guildTagMap = await buildGuildTagMap(roles);
  const serverTags = await buildServerTags(event.id, event.guildId);
  if (event.threadId) {
    console.log(`[syncDiscordEvent] updating forum thread ${event.threadId}`);
    try {
      const thread = await client.channels.fetch(event.threadId);
      if (thread?.isThread()) {
        if (thread.name !== event.name) {
          await thread.setName(event.name).catch((err) => console.error('[bot] Failed to rename forum thread:', err));
        }

        console.log(`[syncDiscordEvent] fetching image attachment — imageUrl=${event.imageUrl ?? 'null'}`);
        const imageAttachment = event.imageUrl ? await fetchImageAttachment(event.imageUrl) : null;
        console.log(
          `[syncDiscordEvent] imageAttachment=${imageAttachment ? `ok (${imageAttachment.filename})` : 'null'}`,
        );
        const embed = buildRosterEmbed(event, undefined, imageAttachment?.filename, guildTagMap, serverTags);
        const components = buildRoleButtons(event.id, roles, event.rsvps, event.guildId, !!event.briefingPublishedAt);

        const rosterMsg = event.rosterMessageId
          ? await thread.messages.fetch(event.rosterMessageId).catch(() => null)
          : await thread.fetchStarterMessage().catch(() => null);
        console.log(
          `[syncDiscordEvent] rosterMsg=${rosterMsg ? rosterMsg.id : 'null'} existingAttachments=${rosterMsg?.attachments.size ?? 0} existingEmbedImage=${rosterMsg?.embeds[0]?.image?.url ?? 'none'}`,
        );

        if (rosterMsg) {
          let files: AttachmentBuilder[] = [];
          let keepAttachments: { id: string }[] = [];
          if (imageAttachment) {
            files = [imageAttachment.builder];
            console.log(`[syncDiscordEvent] uploading new image attachment: ${imageAttachment.filename}`);
          } else if (event.imageUrl) {
            // Fetch failed — preserve existing Discord attachment so image doesn't vanish
            keepAttachments = [...rosterMsg.attachments.values()].map((a) => ({ id: a.id }));
            const existingImageUrl = rosterMsg.embeds[0]?.image?.url;
            if (existingImageUrl) embed.setImage(existingImageUrl);
            console.log(
              `[syncDiscordEvent] fetch failed — preserving ${keepAttachments.length} existing attachment(s), existingImageUrl=${existingImageUrl ?? 'none'}`,
            );
          } else {
            console.log(`[syncDiscordEvent] no imageUrl — clearing attachments`);
          }
          await rosterMsg.edit({ embeds: [embed], components, files, attachments: keepAttachments });
          console.log(`[syncDiscordEvent] roster embed updated`);
        } else {
          console.warn(`[syncDiscordEvent] roster message not found — cannot update embed`);
        }
      } else {
        console.warn(`[syncDiscordEvent] thread ${event.threadId} is not a thread channel`);
      }
    } catch (err) {
      console.error('[bot] Failed to sync forum thread after edit:', err);
    }
  } else {
    console.log(`[syncDiscordEvent] no threadId — skipping forum thread update`);
  }
  console.log(`[syncDiscordEvent] done — eventId=${eventId}`);

  // ── Sync existing alliance guild threads + scheduled events ───────────────
  const allianceGuilds = await prisma.eventAllianceGuild.findMany({ where: { eventId } });
  if (allianceGuilds.length === 0) return;

  const imageAttachmentSync = event.imageUrl ? await fetchImageAttachment(event.imageUrl) : null;
  const imageDataUriSync = event.imageUrl ? await fetchImageAsDataUri(event.imageUrl) : undefined;
  const scheduledEndTime = event.endTime ?? new Date(event.startTime.getTime() + 2 * 60 * 60_000);

  // Process alliance guilds sequentially with a 1 s gap to avoid Discord rate limits
  for (const ag of allianceGuilds) {
    await sleep(1000);
    try {
      // Update scheduled event
      if (ag.discordEventId && event.status !== 'COMPLETED' && event.status !== 'CANCELLED') {
        const memberGuild = await client.guilds.fetch(ag.discordGuildId).catch(() => null);
        const scheduled = await memberGuild?.scheduledEvents.fetch(ag.discordEventId).catch(() => null);
        if (scheduled) {
          const timeFields =
            event.startTime > new Date() ? { scheduledStartTime: event.startTime, scheduledEndTime } : {};
          await scheduled
            .edit({
              name: event.name,
              description: buildScheduledEventDescription(event.description, ag.discordGuildId, ag.threadId),
              entityMetadata: { location: event.musterPoint ?? event.name },
              ...timeFields,
              ...(imageDataUriSync ? { image: imageDataUriSync } : { image: null }),
            })
            .catch((err: unknown) =>
              console.error(`[bot] Failed to update alliance scheduled event in ${ag.discordGuildId}:`, err),
            );
        }
      }

      // Update thread name + roster embed
      if (ag.threadId) {
        const thread = await client.channels.fetch(ag.threadId).catch(() => null);
        if (!thread?.isThread()) continue;
        if (thread.name !== event.name) {
          await thread.setName(event.name).catch(() => null);
        }
        const embed = buildRosterEmbed(event, undefined, imageAttachmentSync?.filename, guildTagMap, serverTags);
        const components = buildRoleButtons(
          event.id,
          roles,
          event.rsvps,
          ag.discordGuildId,
          !!event.briefingPublishedAt,
        );
        const rosterMsg = ag.rosterMessageId
          ? await thread.messages.fetch(ag.rosterMessageId).catch(() => null)
          : await thread.fetchStarterMessage().catch(() => null);
        if (rosterMsg) {
          const files = imageAttachmentSync ? [imageAttachmentSync.builder] : [];
          await rosterMsg.edit({ embeds: [embed], components, files }).catch(() => null);
        }
      }
    } catch (err) {
      console.error(`[syncDiscordEvent] alliance guild ${ag.discordGuildId} failed:`, err);
    }
  }
}

// ── Update the roster embed after any RSVP change ─────────────────────────────
//
// v1.11.1: every roster change (role buttons, Leave, voice-channel joins,
// "Interested" clicks, website changes) goes through scheduleRosterRefresh, so a
// burst of changes to one event becomes one refresh: at most one runs per event
// and one more waits behind it, reading the roster when it starts. A refresh
// only edits a thread's roster message when what it shows changed since the bot
// last wrote it, and keeps the event image already attached instead of
// uploading it again.

export const ROSTER_REFRESH_DELAY_MS = 1_000;
const queuedRefresh = new Map<string, Promise<void>>();
const runningRefresh = new Map<string, Promise<void>>();

/** Refreshes the event's roster messages shortly; calls made meanwhile share that refresh. */
export function scheduleRosterRefresh(eventId: string): Promise<void> {
  const queued = queuedRefresh.get(eventId);
  if (queued) return queued;
  const before = runningRefresh.get(eventId);
  const p = (async () => {
    await sleep(ROSTER_REFRESH_DELAY_MS);
    if (before) await before.catch(() => {});
    queuedRefresh.delete(eventId); // changes from now on need another refresh
    const run = updateRosterEmbed(eventId);
    runningRefresh.set(eventId, run);
    try {
      await run;
    } finally {
      if (runningRefresh.get(eventId) === run) runningRefresh.delete(eventId);
    }
  })();
  queuedRefresh.set(eventId, p);
  return p;
}

/** What the bot last wrote to each roster message (by thread), so unchanged refreshes skip Discord. */
const lastRosterWrite = new Map<string, string>();

/** Something else edited this event's roster messages (sync, end, cancel): don't trust what we remember. */
export function forgetRosterWrites(eventId: string): void {
  for (const key of lastRosterWrite.keys()) if (key.startsWith(`${eventId}:`)) lastRosterWrite.delete(key);
}

const imageFilename = (imageUrl: string) => imageUrl.split('/').pop() ?? 'image.jpg';

export async function updateRosterEmbed(eventId: string) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { rsvps: true, waitlist: WAITLIST_ORDER },
  });
  if (!event) return;

  const roles = JSON.parse(event.roles) as EventRole[];
  const guildTagMap = await buildGuildTagMap(roles);
  const serverTags = await buildServerTags(event.id, event.guildId);
  const eventImageUrl = event.imageUrl;
  const filename = eventImageUrl ? imageFilename(eventImageUrl) : undefined;
  const embed = buildRosterEmbed(event, undefined, filename, guildTagMap, serverTags);

  type Components = ReturnType<typeof buildRoleButtons>;

  async function applyEdit(msg: Message, components: Components) {
    let files: AttachmentBuilder[] = [];
    let keepAttachments: { id: string }[] = [];
    let toSend = embed;
    if (eventImageUrl && filename) {
      const attached = [...msg.attachments.values()].find((a) => a.name === filename);
      if (attached) {
        keepAttachments = [{ id: attached.id }]; // same image: keep it, no upload
      } else {
        const image = await fetchImageAttachment(eventImageUrl);
        if (image) {
          files = [image.builder];
        } else {
          // Couldn't load the new image: keep whatever is shown now.
          keepAttachments = [...msg.attachments.values()].map((a) => ({ id: a.id }));
          toSend = EmbedBuilder.from(embed.toJSON());
          const existingImageUrl = msg.embeds[0]?.image?.url;
          if (existingImageUrl) toSend.setImage(existingImageUrl);
          else toSend.setImage(null);
        }
      }
    }
    await msg.edit({ embeds: [toSend], components, files, attachments: keepAttachments });
  }

  // Compared without the embed's timestamp (it's the time of building, which changes every time).
  const { timestamp: _builtAt, ...embedContent } = embed.toJSON();
  const embedJson = JSON.stringify(embedContent);
  const contentHash = (components: Components) =>
    createHash('sha256')
      .update(JSON.stringify([embedJson, components.map((c) => c.toJSON()), filename ?? null]))
      .digest('hex');
  const upToDate = (threadId: string, components: Components) =>
    lastRosterWrite.get(`${eventId}:${threadId}`) === contentHash(components);

  /** Edits one thread's roster message, unless it already shows exactly this. */
  async function refreshThread(
    threadId: string,
    rosterMessageId: string | null,
    components: Components,
    label: string,
  ) {
    const key = `${eventId}:${threadId}`;
    const content = contentHash(components);
    if (lastRosterWrite.get(key) === content) return; // nothing new to show: no Discord call
    try {
      const thread = await client.channels.fetch(threadId).catch(() => null);
      if (!thread?.isThread()) return;
      let msg: Message | null = null;
      if (rosterMessageId) msg = await thread.messages.fetch(rosterMessageId).catch(() => null);
      if (!msg) msg = await thread.fetchStarterMessage().catch(() => null);
      if (!msg) return;
      await applyEdit(msg, components);
      lastRosterWrite.set(key, content);
    } catch (err) {
      console.error(`[updateRosterEmbed] ${label} failed:`, err);
    }
  }

  // Host guild thread
  if (event.threadId) {
    await refreshThread(
      event.threadId,
      event.rosterMessageId,
      buildRoleButtons(event.id, roles, event.rsvps, event.guildId, !!event.briefingPublishedAt),
      'host thread',
    );
  }

  // Alliance guild threads — one after another with a 1 s gap, skipping any already up to date
  const allianceGuilds = await prisma.eventAllianceGuild.findMany({ where: { eventId } });
  let first = true;
  for (const ag of allianceGuilds.filter((ag) => ag.threadId)) {
    const components = buildRoleButtons(event.id, roles, event.rsvps, ag.discordGuildId, !!event.briefingPublishedAt);
    if (upToDate(ag.threadId!, components)) continue;
    if (!first) await sleep(1000);
    first = false;
    await refreshThread(ag.threadId!, ag.rosterMessageId, components, `alliance guild ${ag.discordGuildId}`);
  }
}

// ── Post "event is live" announcement at start time ──────────────────────────

export async function postEventLive(eventId: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event || event.livePosted) return;

  // Mark first to prevent duplicate sends if the cron fires again before the send completes
  await prisma.event.update({ where: { id: eventId }, data: { livePosted: true } });

  const vcIds = JSON.parse(event.vcIds) as string[];
  const vcMentions = vcIds.map((id) => `<#${id}>`).join(' ');

  let content = `🟢 **${event.name}** is now live!`;
  if (vcMentions) content += `\nJoin a voice channel: ${vcMentions}`;
  if (event.musterPoint) content += `\n📍 ${event.musterPoint}`;

  if (event.threadId) {
    try {
      const thread = await client.channels.fetch(event.threadId);
      if (thread?.isThread()) {
        const wasArchived = thread.archived ?? false;
        if (wasArchived) await thread.setArchived(false).catch(() => null);
        await thread.send(content);
      }
    } catch (err) {
      console.error(`[bot] Failed to post live message for event ${eventId}:`, err);
    }
  }

  // Also broadcast to alliance guild threads (without VC mentions — VCs are host-only).
  // Sequential with 500 ms gap to avoid concurrent API bursts hitting the global rate limit.
  const allianceContent = vcMentions ? content.replace(`\nJoin a voice channel: ${vcMentions}`, '') : content;
  const allianceGuilds = await prisma.eventAllianceGuild.findMany({ where: { eventId } });
  for (const ag of allianceGuilds.filter((ag) => ag.threadId)) {
    await sleep(500);
    try {
      const thread = await client.channels.fetch(ag.threadId!).catch(() => null);
      if (!thread?.isThread()) continue;
      const wasArchived = thread.archived ?? false;
      if (wasArchived) await thread.setArchived(false).catch(() => null);
      await thread.send(allianceContent).catch(() => null);
    } catch (err) {
      console.error(`[postEventLive] alliance guild ${ag.discordGuildId} failed:`, err);
    }
  }
}

// ── End event (called by scheduler after status=ENDED is detected) ────────────

// ── Delete VCs for an ended event, skipping any that still have members ────────
// Called by endEvent and by VoiceStateUpdate when the last person leaves.

export async function deleteEventVcs(eventId: string): Promise<void> {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event || event.botCleanedUp) return;

  const vcIds = JSON.parse(event.vcIds) as string[];
  if (vcIds.length === 0) {
    await prisma.event.update({ where: { id: eventId }, data: { botCleanedUp: true } });
    return;
  }

  const keepIds: string[] = [];
  await Promise.allSettled(
    vcIds.map(async (vcId) => {
      const vc = client.channels.cache.get(vcId);
      if (!vc) return; // already gone — skip
      if (vc.type === ChannelType.GuildVoice && vc.members.size > 0) {
        keepIds.push(vcId); // still occupied — wait for last person to leave
        return;
      }
      await vc.delete().catch((err: unknown) => {
        console.error(`[bot] Could not delete VC ${vcId}:`, err instanceof Error ? err.message : err);
        keepIds.push(vcId);
      });
    }),
  );

  await prisma.event.update({
    where: { id: eventId },
    data: { vcIds: JSON.stringify(keepIds), botCleanedUp: keepIds.length === 0 },
  });
}

export async function endEvent(eventId: string) {
  forgetRosterWrites(eventId); // this edits the roster messages too
  // Atomic claim: only the first caller runs the thread/embed work.
  // Subsequent calls (scheduler retries, concurrent triggers) exit immediately.
  const claim = await prisma.event.updateMany({
    where: { id: eventId, botEndedAt: null },
    data: { botEndedAt: new Date() },
  });
  if (claim.count === 0) return;

  const event = await prisma.event.findUniqueOrThrow({
    where: { id: eventId },
    include: { rsvps: true },
  });

  // Collect who was in VCs at the moment the event ended (for vcAttendees record)
  const vcIds = JSON.parse(event.vcIds) as string[];
  const activeUserIds = new Set<string>();

  for (const vcId of vcIds) {
    const vc = client.channels.cache.get(vcId);
    if (vc?.type === ChannelType.GuildVoice) {
      vc.members.forEach((m) => activeUserIds.add(m.id));
    }
  }

  // Delete the Discord Scheduled Event (host guild)
  if (event.discordEventId) {
    try {
      const guild = await client.guilds.fetch(event.guildId);
      await guild.scheduledEvents.delete(event.discordEventId).catch(() => null);
    } catch (err) {
      console.error('[bot] Failed to delete Discord scheduled event:', err);
    }
  }

  // Update embed with VC attendance + remove buttons, then post the loot/no-loot decision prompt.
  // The thread is intentionally left open so the event creator can respond.
  // Alliance guild threads receive a plain "has ended" notice — they are observers,
  // not the decision-makers for loot.
  const endRoles = JSON.parse(event.roles) as EventRole[];
  const guildTagMap = await buildGuildTagMap(endRoles);
  const serverTags = await buildServerTags(event.id, event.guildId);
  const imageAttachment = event.imageUrl ? await fetchImageAttachment(event.imageUrl) : null;
  if (event.threadId) {
    try {
      const thread = await client.channels.fetch(event.threadId);
      if (thread?.isThread()) {
        const rosterMsg = event.rosterMessageId
          ? await thread.messages.fetch(event.rosterMessageId).catch(() => null)
          : await thread.fetchStarterMessage().catch(() => null);
        if (rosterMsg) {
          const updatedEmbed = buildRosterEmbed(
            event,
            activeUserIds,
            imageAttachment?.filename,
            guildTagMap,
            serverTags,
          );
          const files = imageAttachment ? [imageAttachment.builder] : [];
          await rosterMsg.edit({ embeds: [updatedEmbed], components: [], files }).catch(() => null);
        }

        // Loot decision prompt — only posted in the host guild thread.
        // The prompt auto-expires after 2 hours via checkLootPromptTimeout in the scheduler.
        const webUrl = process.env['WEB_URL'] ?? 'http://localhost:5173';
        const lootUrl = `${webUrl}/dashboard/servers/${event.guildId}/events/${eventId}/loot`;
        const promptEmbed = new EmbedBuilder()
          .setTitle(`🏁 ${event.name} has ended`)
          .setDescription(
            '**Will this event have loot to distribute?**\n' +
              `*Only the event creator or officers who can create events can respond. ` +
              `This prompt expires in 2 hours — no response defaults to No Loot.*\n\n` +
              `📋 [Loot dashboard](${lootUrl})`,
          )
          .setColor(0xfee75c);
        const lootRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`event_loot_start:${eventId}`)
            .setLabel('Start Loot')
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`event_loot_none:${eventId}`)
            .setLabel('No Loot')
            .setStyle(ButtonStyle.Secondary),
        );
        await thread.send({ embeds: [promptEmbed], components: [lootRow] });
      }
    } catch (err) {
      console.error('[bot] Failed to post end-event loot prompt:', err);
    }
  }

  // End event in all alliance guild threads — sequential with 500 ms gap to avoid
  // concurrent API bursts across guilds hitting the bot's global rate limit.
  const allianceGuilds = await prisma.eventAllianceGuild.findMany({ where: { eventId } });
  for (const ag of allianceGuilds) {
    await sleep(500);
    try {
      if (ag.discordEventId) {
        const memberGuild = await client.guilds.fetch(ag.discordGuildId).catch(() => null);
        await memberGuild?.scheduledEvents.delete(ag.discordEventId).catch(() => null);
      }
      if (ag.threadId) {
        const thread = await client.channels.fetch(ag.threadId).catch(() => null);
        if (!thread?.isThread()) continue;
        const rosterMsg = ag.rosterMessageId
          ? await thread.messages.fetch(ag.rosterMessageId).catch(() => null)
          : await thread.fetchStarterMessage().catch(() => null);
        if (rosterMsg) {
          const updatedEmbed = buildRosterEmbed(
            event,
            activeUserIds,
            imageAttachment?.filename,
            guildTagMap,
            serverTags,
          );
          const files = imageAttachment ? [imageAttachment.builder] : [];
          await rosterMsg.edit({ embeds: [updatedEmbed], components: [], files }).catch(() => null);
        }
        await thread.send(`🏁 **${event.name}** has ended.`).catch(() => null);
      }
    } catch (err) {
      console.error(`[endEvent] alliance guild ${ag.discordGuildId} failed:`, err);
    }
  }

  await prisma.event.update({
    where: { id: eventId },
    data: { vcAttendees: JSON.stringify([...activeUserIds]) },
  });

  // VC deletion is deferred — the scheduler deletes VCs once they have been
  // empty for 5 continuous minutes (tracked via vcsEmptiedAt in checkEndedEvents).

  if (event.recurType) {
    await spawnNextRecurrence(event.id).catch((err) =>
      console.error(`[bot] spawnNextRecurrence failed for ${event.id}:`, err),
    );
    await prisma.event.update({ where: { id: event.id }, data: { recurType: null } });
  }
}

// ── Cancel an occurrence (e.g. its series was stopped) ───────────────────────
// The API has already set status CANCELLED, removed unsent reminders and
// declined pending shares. This takes the event down in Discord: scheduled
// events (host + alliance guilds), roster buttons, a notice in each thread,
// threads archived, and any voice channels already created.

export async function cancelEvent(eventId: string): Promise<void> {
  forgetRosterWrites(eventId); // this edits the roster messages too
  // Claim it once, like endEvent (scheduler retries / repeated triggers exit here).
  const claim = await prisma.event.updateMany({
    where: { id: eventId, status: 'CANCELLED', botEndedAt: null },
    data: { botEndedAt: new Date() },
  });
  if (claim.count === 0) return;

  const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
  // A one-off event can be cancelled too (the AI assistant, v1.57.0); only a series "will not repeat".
  const notice = `❌ **${event.name}** has been cancelled${event.recurAnchor ? ' and will not repeat' : ''}.`;

  async function takeDownThread(threadId: string | null, rosterMessageId: string | null) {
    if (!threadId) return;
    const thread = await client.channels.fetch(threadId).catch(() => null);
    if (!thread?.isThread()) return;
    if (thread.archived) await thread.setArchived(false).catch(() => null);
    const roster = rosterMessageId
      ? await thread.messages.fetch(rosterMessageId).catch(() => null)
      : await thread.fetchStarterMessage().catch(() => null);
    await roster?.edit({ components: [] }).catch(() => null); // no more RSVP buttons
    await thread.send(notice).catch(() => null);
    await thread.setArchived(true).catch(() => null);
  }

  if (event.discordEventId) {
    const guild = await client.guilds.fetch(event.guildId).catch(() => null);
    await guild?.scheduledEvents.delete(event.discordEventId).catch(() => null);
  }
  await takeDownThread(event.threadId, event.rosterMessageId).catch((err) =>
    console.error(`[cancelEvent] host thread for ${eventId}:`, err),
  );

  const allianceGuilds = await prisma.eventAllianceGuild.findMany({ where: { eventId } });
  for (const ag of allianceGuilds) {
    await sleep(500);
    try {
      if (ag.discordEventId) {
        const memberGuild = await client.guilds.fetch(ag.discordGuildId).catch(() => null);
        await memberGuild?.scheduledEvents.delete(ag.discordEventId).catch(() => null);
      }
      await takeDownThread(ag.threadId, ag.rosterMessageId);
    } catch (err) {
      console.error(`[cancelEvent] alliance guild ${ag.discordGuildId} for ${eventId}:`, err);
    }
  }

  // Voice channels only exist if it was cancelled within 30 minutes of the start.
  await deleteEventVcs(eventId).catch((err) => console.error(`[cancelEvent] VCs for ${eventId}:`, err));
  console.log(`[bot] Cancelled event ${eventId} (${event.name})`);
}

// ── Post-event embed (confirmed attendees + loot) ────────────────────────────

export async function updatePostEventEmbed(eventId: string) {
  forgetRosterWrites(eventId); // this edits the roster messages too
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { rsvps: true },
  });
  if (!event?.threadId) return;

  const confirmedIds: string[] = event.confirmedAttendees ? JSON.parse(event.confirmedAttendees) : [];

  // Build the post-event embed when there are confirmed attendees or after-action notes (v1.19.0)
  let embed: ReturnType<typeof buildPostEventEmbed> | null = null;
  let files: AttachmentBuilder[] = [];
  const afterAction = event.aarOutcome || event.aarNotes ? { outcome: event.aarOutcome, notes: event.aarNotes } : null;

  if (confirmedIds.length > 0 || afterAction) {
    const lootByUser = new Map<string, { name: string; quantity: number }[]>();
    const session = await prisma.lootSession.findUnique({
      where: { eventId },
      include: { items: { include: { assignments: true } } },
    });
    if (session) {
      for (const item of session.items) {
        for (const a of item.assignments) {
          const wins = lootByUser.get(a.userId) ?? [];
          wins.push({ name: item.name, quantity: item.quantity });
          lootByUser.set(a.userId, wins);
        }
      }
    }

    const attendees = confirmedIds.map((userId) => ({
      userId,
      items: lootByUser.get(userId) ?? [],
    }));

    const dkpAward = session?.dkpAward && session.dkpAward > 0 ? session.dkpAward : undefined;
    const dkpLabel = dkpAward ? await getGuildDkpLabel(event.guildId) : undefined;

    const imageAttachment = event.imageUrl ? await fetchImageAttachment(event.imageUrl) : null;
    embed = buildPostEventEmbed(event, attendees, imageAttachment?.filename, dkpAward, dkpLabel, afterAction);
    files = imageAttachment ? [imageAttachment.builder] : [];
  }

  try {
    const thread = await client.channels.fetch(event.threadId);
    if (!thread?.isThread()) return;

    const wasArchived = thread.archived ?? false;
    if (wasArchived) await thread.setArchived(false).catch(() => null);

    if (embed) {
      const rosterMsg = event.rosterMessageId
        ? await thread.messages.fetch(event.rosterMessageId).catch(() => null)
        : await thread.fetchStarterMessage().catch(() => null);

      if (rosterMsg) {
        await rosterMsg.edit({ embeds: [embed], components: [], files });
      }
    }

    // Archive when no loot — loot path archives in announceLootResults after posting results
    if (!event.hadLoot) {
      await thread.setArchived(true).catch(() => null);
    } else if (wasArchived) {
      await thread.setArchived(true).catch(() => null);
    }
  } catch (err) {
    console.error('[bot] Failed to update post-event embed:', err);
  }
}

// ── Recurring event spawning ──────────────────────────────────────────────────

export async function guildTimezone(discordGuildId: string): Promise<string> {
  const g = await prisma.guild.findUnique({
    where: { guildId: discordGuildId },
    select: { settings: { select: { timezone: true } } },
  });
  const tz = g?.settings?.timezone;
  return tz && isValidTimeZone(tz) ? tz : 'UTC';
}

/** A template's briefing → an unpublished draft on a new event (roster groups re-linked by role). */
export async function copyTemplateBriefing(
  templateId: string,
  eventId: string,
  eventRoles: string,
  byDiscordId: string,
): Promise<void> {
  const tmpl = await prisma.eventTemplate.findUnique({
    where: { id: templateId },
    select: { briefing: true, roles: true, isActive: true },
  });
  if (!tmpl?.isActive || !tmpl.briefing) return;
  const roles = (json: string) => {
    try {
      return JSON.parse(json || '[]') as { id: string; name: string }[];
    } catch {
      return [];
    }
  };
  const content = sanitizeBriefing(
    remapBriefingRoles(parseBriefing(tmpl.briefing), roles(tmpl.roles), roles(eventRoles)),
  );
  await prisma.eventBriefing.upsert({
    where: { eventId },
    create: { eventId, content: JSON.stringify(content), updatedBy: byDiscordId },
    update: {},
  });
}

export async function spawnNextRecurrence(eventId: string) {
  const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
  if (!event.recurType) return;
  if (!isRecurType(event.recurType)) {
    console.error(
      `[bot] spawnNextRecurrence: unknown recurType "${event.recurType}" on ${event.id}; series not continued`,
    );
    return;
  }

  // Rules: packages/shared/src/recurrence.ts. The series keeps its first
  // occurrence's local date/time pattern in the organiser's time zone; series
  // from before this existed use this occurrence and the guild's time zone.
  const anchor = event.recurAnchor ?? event.startTime;
  const timeZone =
    event.recurTimezone && isValidTimeZone(event.recurTimezone)
      ? event.recurTimezone
      : await guildTimezone(event.guildId);
  const nextStart = nextOccurrence(event.startTime, { type: event.recurType, anchor, timeZone });
  // Same length as this occurrence (stays right across daylight saving changes).
  const nextEnd = event.endTime
    ? new Date(nextStart.getTime() + (event.endTime.getTime() - event.startTime.getTime()))
    : null;

  // Stop the chain if the next occurrence would fall after the configured end date.
  if (event.recurEndsAt && nextStart > event.recurEndsAt) {
    console.log(
      `[bot] spawnNextRecurrence: recurrence chain for ${event.id} ends — nextStart ${nextStart.toISOString()} is past recurEndsAt ${event.recurEndsAt.toISOString()}`,
    );
    return;
  }
  const now = new Date();

  const next = await prisma.event.create({
    data: {
      guildId: event.guildId,
      name: event.name,
      description: event.description,
      musterPoint: event.musterPoint,
      startTime: nextStart,
      endTime: nextEnd,
      recurType: event.recurType,
      roles: event.roles,
      vcNames: event.vcNames,
      briefingChannel: event.briefingChannel,
      vcPtt: event.vcPtt,
      imageUrl: event.imageUrl,
      pollData: event.pollData ?? null,
      recurEndsAt: event.recurEndsAt ?? null,
      recurAnchor: anchor,
      recurTimezone: timeZone,
      createdById: event.createdById,
      templateId: event.templateId ?? null,
      status: 'PENDING',
    },
  });

  // Made from a template with a briefing (v1.41.0): the next occurrence gets
  // it as a draft too, like any event made from the template.
  if (event.templateId) {
    await copyTemplateBriefing(event.templateId, next.id, next.roles, event.createdById).catch((err) =>
      console.error(`[bot] spawnNextRecurrence: copying the template's briefing to ${next.id} failed:`, err),
    );
  }

  // The next occurrence goes to the servers that accepted this one, if they're
  // still allies (v1.11.0). Each ally's own setting decides: posted straight
  // away, or an invitation to approve. PENDING (never answered) and DECLINED
  // shares don't carry over. Rules: planShares in packages/shared/src/allies.ts.
  await shareNextOccurrence(eventId, next.id, event.guildId).catch((err) =>
    console.error(`[bot] spawnNextRecurrence: sharing ${next.id} with allies failed:`, err),
  );
  // Partner API (v1.80.0): the same partners see (or don't see) the next one.
  await carryPartnerShares(eventId, next.id).catch((err) =>
    console.error(`[bot] spawnNextRecurrence: carrying partner shares to ${next.id} failed:`, err),
  );

  // Build reminder schedule.
  // If the event has a linked template with a custom reminderMinutes array, use that
  // for FORUM reminders. Otherwise fall back to the hardcoded 60 min + 30 min defaults.
  // The 15-min DM reminder is always added regardless — it's the most actionable one.
  let forumReminderMinutes: number[] = [60, 30];
  const template = await prisma.eventTemplate
    .findUnique({ where: { sourceEventId: event.id }, select: { reminderMinutes: true } })
    .catch(() => null);
  if (template) {
    const parsed = JSON.parse(template.reminderMinutes) as number[];
    if (parsed.length > 0) forumReminderMinutes = parsed;
  }

  const reminders = [
    ...forumReminderMinutes.map((m) => ({
      eventId: next.id,
      sendAt: new Date(nextStart.getTime() - m * 60_000),
      type: 'FORUM',
    })),
    { eventId: next.id, sendAt: new Date(nextStart.getTime() - 15 * 60_000), type: 'DM' },
  ].filter((r) => r.sendAt > now);
  if (reminders.length > 0) await prisma.eventReminder.createMany({ data: reminders });
}

/** Shares a new occurrence with the allies that accepted the previous one. Exported for tests. */
export async function shareNextOccurrence(
  previousEventId: string,
  nextEventId: string,
  hostDiscordId: string,
): Promise<void> {
  const accepted = await prisma.eventGuildShare.findMany({
    where: { eventId: previousEventId, status: 'ACCEPTED' },
    select: { guildId: true },
  });
  if (accepted.length === 0) return;
  const host = await prisma.guild.findUnique({ where: { guildId: hostDiscordId }, select: { id: true } });
  if (!host) return;
  const links = await prisma.guildAlly.findMany({
    where: { status: 'ACCEPTED', OR: [{ guildAId: host.id }, { guildBId: host.id }] },
  });
  const plan = planShares(
    host.id,
    accepted.map((s) => s.guildId),
    links,
  );
  const now = new Date();
  await prisma.eventGuildShare.createMany({
    data: [
      ...plan.accepted.map((guildId) => ({
        eventId: nextEventId,
        guildId,
        sourceType: 'DIRECT' as const,
        status: 'ACCEPTED' as const,
        autoAccepted: true,
        respondedAt: now,
      })),
      ...plan.pending.map((guildId) => ({
        eventId: nextEventId,
        guildId,
        sourceType: 'DIRECT' as const,
        status: 'PENDING' as const,
      })),
    ],
    skipDuplicates: true,
  });
  console.log(
    `[bot] shareNextOccurrence: ${nextEventId} posted to ${plan.accepted.length} ally(s), invited ${plan.pending.length}, dropped ${plan.notAllies.length} no longer allied`,
  );
  const shares = await prisma.eventGuildShare.findMany({ where: { eventId: nextEventId } });
  for (const s of shares) {
    if (s.status === 'ACCEPTED') {
      await setupDiscordForShare(s.id).catch((err) =>
        console.error(`[bot] shareNextOccurrence: posting share ${s.id} failed (the scheduler retries):`, err),
      );
    } else if (s.status === 'PENDING') {
      await handleShareNotice({
        event: 'pending',
        shareId: s.id,
        eventId: nextEventId,
        hostGuildId: host.id,
        receiverGuildId: s.guildId,
        actorUserId: null,
        noticeChannelId: null,
        noticeMessageId: null,
      });
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// ── The server's event forum (v1.71.0) ────────────────────────────────────────
// Events used to get no post at all when no forum was chosen (or the chosen one
// was deleted): setup failed on every retry until it gave up. Now the bot uses
// an "events" forum (an existing one by that name, else a new one), saves it as
// the setting and gives waiting events fresh attempts.

/** One lookup per server at a time, so events set up together make one forum. */
const forumInFlight = new Map<string, Promise<ForumChannel | null>>();

/** The server's event forum, made and saved if none is set or the chosen one is gone. Null if it can't be had. */
export function ensureForumChannel(discordGuildId: string): Promise<ForumChannel | null> {
  let pending = forumInFlight.get(discordGuildId);
  if (!pending) {
    pending = findOrCreateForum(discordGuildId).finally(() => forumInFlight.delete(discordGuildId));
    forumInFlight.set(discordGuildId, pending);
  }
  return pending;
}

async function findOrCreateForum(discordGuildId: string): Promise<ForumChannel | null> {
  const guild = client.guilds.cache.get(discordGuildId);
  // Not in that server, or Discord is having an outage there (its channel list can't be trusted).
  if (!guild?.available) return null;
  const row = await prisma.guild.findUnique({
    where: { guildId: discordGuildId },
    select: { id: true, settings: { select: { forumChannelId: true } } },
  });
  if (!row) return null;

  // The chosen forum (or the old FORUM_CHANNEL_ID fallback), looked up in this server's own channels:
  // no call to Discord, and never a forum of another server.
  const chosenId = row.settings?.forumChannelId ?? null;
  for (const id of [chosenId, process.env['FORUM_CHANNEL_ID']]) {
    const ch = id ? guild.channels.cache.get(id) : undefined;
    if (ch?.type === ChannelType.GuildForum) return ch;
  }

  const name = CREATABLE_CHANNELS.forum.name; // "events", the same as the setup checklist's "Create it"
  let forum = guild.channels.cache.find((c): c is ForumChannel => c.type === ChannelType.GuildForum && c.name === name);
  const made = !forum;
  if (!forum) {
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
      console.warn(
        `[ensureForumChannel] No event forum in ${discordGuildId}, and the bot can't make one (Manage Channels)`,
      );
      return null;
    }
    forum = await guild.channels.create({
      name,
      type: ChannelType.GuildForum,
      reason: 'ASOP: events are posted here (no event forum was chosen)',
    });
  }

  await prisma.guildSettings.upsert({
    where: { guildId: row.id },
    update: { forumChannelId: forum.id },
    create: { guildId: row.id, forumChannelId: forum.id },
  });
  // Events that gave up waiting for a forum try again, as when one is chosen in settings (lib/guildSettings.ts),
  // and so do events shared into this server whose copy has no post yet (v1.71.1).
  await prisma.event.updateMany({
    where: { guildId: discordGuildId, status: { in: ['PENDING', 'ACTIVE'] }, threadId: null },
    data: { setupAttempts: 0, nextSetupAt: null },
  });
  await prisma.eventGuildShare.updateMany({
    where: { guildId: row.id, status: 'ACCEPTED', allianceGuild: { is: { threadId: null } } },
    data: { setupAttempts: 0, nextSetupAt: null },
  });
  const why = chosenId ? 'the chosen forum is gone' : 'no forum was chosen';
  const what = made ? `made #${forum.name}` : `is using the existing #${forum.name}`;
  console.log(`[ensureForumChannel] ${discordGuildId}: ${why}, so the bot ${what} (${forum.id})`);
  await prisma.adminLog
    .create({
      data: {
        kind: 'setup.forum',
        guildId: discordGuildId,
        guildName: guild.name,
        summary: `Event forum: ${why}, so the bot ${what}.`,
        details: JSON.stringify({ channelId: forum.id, made, previous: chosenId }),
      },
    })
    .catch((err) => console.error('[ensureForumChannel] Admin log failed:', err));
  return forum;
}

/**
 * An upcoming event's post was deleted in Discord: forget it, so the scheduler's
 * setup pass (checkPendingDiscordSetup) posts a new one within a minute (v1.71.0).
 */
export async function forgetDeletedEventPost(threadId: string): Promise<void> {
  const { count } = await prisma.event.updateMany({
    where: { threadId, status: { in: ['PENDING', 'ACTIVE'] } },
    data: { threadId: null, rosterMessageId: null, setupAttempts: 0, nextSetupAt: null },
  });
  // An ally's copy of a shared event (v1.71.1): checkPendingShareSetup adds a new post.
  const copies = await prisma.eventAllianceGuild.findMany({
    where: { threadId, event: { status: { notIn: ['COMPLETED', 'ENDED', 'CANCELLED'] } } },
    select: { id: true, shareId: true },
  });
  if (copies.length) {
    await prisma.eventAllianceGuild.updateMany({
      where: { id: { in: copies.map((c) => c.id) } },
      data: { threadId: null, rosterMessageId: null },
    });
    const shareIds = copies.flatMap((c) => (c.shareId ? [c.shareId] : []));
    await prisma.eventGuildShare.updateMany({
      where: { id: { in: shareIds } },
      data: { setupAttempts: 0, nextSetupAt: null },
    });
  }
  if (count || copies.length)
    console.log(`[bot] Event post ${threadId} was deleted in Discord; a new one will be posted`);
}

async function postEventLink(discordGuildId: string, scheduledEventId: string): Promise<void> {
  const guildRecord = await prisma.guild
    .findUnique({ where: { guildId: discordGuildId }, include: { settings: true } })
    .catch(() => null);
  const channelId = guildRecord?.settings?.eventChannelId ?? null;
  if (!channelId) return;
  try {
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (ch?.isTextBased() && ch.isSendable()) {
      await ch.send(`https://discord.com/events/${discordGuildId}/${scheduledEventId}`);
    }
  } catch (err) {
    console.error(`[bot] Failed to post event link to channel ${channelId}:`, err);
  }
}

export async function resolveVcCategoryId(discordGuildId: string): Promise<string | null> {
  const guild = await prisma.guild
    .findUnique({ where: { guildId: discordGuildId }, include: { settings: true } })
    .catch(() => null);
  return guild?.settings?.voiceCategoryId ?? process.env['VC_CATEGORY_ID'] ?? null;
}

// ── Image buffer cache ─────────────────────────────────────────────────────────
// Roster embeds are updated on every RSVP change. Without caching, each update
// re-fetches the image from the API even when it hasn't changed. A 60 s TTL
// eliminates redundant fetches during bursts (many RSVPs in a short window)
// while ensuring edits to the event image propagate within a minute.

interface ImageCacheEntry {
  buffer: Buffer;
  filename: string;
  expiresAt: number;
}
const imageCache = new Map<string, ImageCacheEntry>();
const IMAGE_CACHE_TTL_MS = 60_000;

async function fetchImageAttachment(
  imageUrl: string,
): Promise<{ builder: AttachmentBuilder; filename: string } | null> {
  const now = Date.now();
  const cached = imageCache.get(imageUrl);
  if (cached && cached.expiresAt > now) {
    return { builder: new AttachmentBuilder(cached.buffer, { name: cached.filename }), filename: cached.filename };
  }

  const apiBase = (process.env['API_URL'] ?? 'http://localhost:3001').replace(/\/$/, '');
  const fullUrl = `${apiBase}${imageUrl}`;
  try {
    const res = await fetch(fullUrl);
    if (!res.ok) {
      console.error(`[fetchImageAttachment] HTTP ${res.status} fetching ${fullUrl}`);
      return null;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    const filename = imageUrl.split('/').pop() ?? 'image.jpg';
    imageCache.set(imageUrl, { buffer, filename, expiresAt: now + IMAGE_CACHE_TTL_MS });
    return { builder: new AttachmentBuilder(buffer, { name: filename }), filename };
  } catch (err) {
    console.error(`[fetchImageAttachment] Failed to fetch ${fullUrl}:`, err);
    return null;
  }
}

// ── An accepted share ended: clean up the receiving guild's Discord copy ─────
// The host removed the ally, or the ally left (v1.71.0; LEFT / REMOVED), or an
// older host revoke (DECLINED). The API (or the assistant, allyShareEndService.ts)
// has already changed the share and taken the sign-ups off; `ended` says how,
// for the wording, the DMs and the notices. Without it (the scheduler's backstop,
// checkEndedShareCleanup) only the Discord copy is cleaned up.

export async function revokeDiscordShare(shareId: string, ended?: ShareEndedPayload): Promise<void> {
  console.log(`[revokeDiscordShare] start — shareId=${shareId}`);

  const share = await prisma.eventGuildShare.findUnique({
    where: { id: shareId },
    include: { guild: true },
  });

  if (!share) {
    console.error(`[revokeDiscordShare] share ${shareId} not found`);
    return;
  }

  const receivingDiscordGuildId = share.guild.guildId;

  const ag = await prisma.eventAllianceGuild.findUnique({
    where: { eventId_discordGuildId: { eventId: share.eventId, discordGuildId: receivingDiscordGuildId } },
  });

  // Claim the clean-up by removing the record first, so the trigger and the
  // scheduler's backstop never both post in the thread. The receiving guild has
  // no residual access from here on.
  const claimed = ag ? (await prisma.eventAllianceGuild.deleteMany({ where: { id: ag.id } })).count === 1 : false;

  if (ag && claimed) {
    // Delete the Discord scheduled event in the receiving guild
    if (ag.discordEventId) {
      const memberGuild = await client.guilds.fetch(receivingDiscordGuildId).catch(() => null);
      if (memberGuild) {
        await memberGuild.scheduledEvents
          .delete(ag.discordEventId)
          .catch((err: unknown) =>
            console.error(`[revokeDiscordShare] failed to delete scheduled event in ${receivingDiscordGuildId}:`, err),
          );
      }
    }

    // Say what happened in the thread and archive it
    if (ag.threadId) {
      const thread = await client.channels.fetch(ag.threadId).catch(() => null);
      if (thread?.isThread()) {
        if (thread.archived) await thread.setArchived(false).catch(() => null);
        await thread.send(await shareEndedThreadLine(share.eventId, share.guild.name, ended)).catch(() => null);
        await thread.setArchived(true).catch(() => null);
      }
    }
    // The host's roster drops that server's tag and sign-ups (joint ops, v1.20.0).
    forgetRosterWrites(ag.eventId);
    scheduleRosterRefresh(ag.eventId).catch((err) =>
      console.error(`[revokeDiscordShare] Roster refresh failed for ${ag.eventId}:`, err),
    );
  } else {
    console.log(`[revokeDiscordShare] no Discord copy to clean up in ${receivingDiscordGuildId}`);
    if (ended) {
      forgetRosterWrites(share.eventId);
      scheduleRosterRefresh(share.eventId).catch((err) =>
        console.error(`[revokeDiscordShare] Roster refresh failed for ${share.eventId}:`, err),
      );
    }
  }

  // DMs to the people taken off the roster, and the notices to the other org.
  if (ended) await announceShareEnded(share.id, ended);

  console.log(`[revokeDiscordShare] done — shareId=${shareId}, guild=${receivingDiscordGuildId}`);
}

/** The line posted in the ally's own thread before it's archived. */
async function shareEndedThreadLine(eventId: string, allyName: string, ended?: ShareEndedPayload): Promise<string> {
  if (!ended) return '❌ This event is no longer shared with this server.';
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { guildId: true } });
  const host = event
    ? await prisma.guild.findUnique({ where: { guildId: event.guildId }, select: { name: true } })
    : null;
  const hostName = host?.name ?? 'The host';
  const why = ended.alliance ? ' because the alliance ended' : '';
  const what =
    ended.end === 'left'
      ? `**${allyName}** left this event${why}.`
      : `**${hostName}** removed **${allyName}** from this event${why}.`;
  const signUps =
    ended.removedCount > 0
      ? ` Sign-ups from this server were taken off the roster (${ended.removedCount}); they've been told by DM.`
      : '';
  return `❌ ${what}${signUps}`;
}

async function fetchImageAsDataUri(imageUrl: string): Promise<string | undefined> {
  // Reuse the shared image buffer cache — the raw buffer is all we need for both
  // attachment and data URI paths, so a cache hit avoids a second HTTP round-trip.
  const now = Date.now();
  const cached = imageCache.get(imageUrl);
  if (cached && cached.expiresAt > now) {
    const mime = imageUrl.match(/\.png$/i) ? 'image/png' : imageUrl.match(/\.webp$/i) ? 'image/webp' : 'image/jpeg';
    return `data:${mime};base64,${cached.buffer.toString('base64')}`;
  }

  const apiBase = (process.env['API_URL'] ?? 'http://localhost:3001').replace(/\/$/, '');
  const fullUrl = `${apiBase}${imageUrl}`;
  try {
    const res = await fetch(fullUrl);
    if (!res.ok) {
      console.error(`[fetchImageAsDataUri] HTTP ${res.status} fetching ${fullUrl}`);
      return undefined;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    const mime = res.headers.get('content-type') ?? 'image/jpeg';
    const filename = imageUrl.split('/').pop() ?? 'image.jpg';
    imageCache.set(imageUrl, { buffer, filename, expiresAt: now + IMAGE_CACHE_TTL_MS });
    return `data:${mime};base64,${buffer.toString('base64')}`;
  } catch (err) {
    console.error(`[fetchImageAsDataUri] Failed to fetch ${fullUrl}:`, err);
    return undefined;
  }
}

// ── Set up Discord entities for a single accepted share ───────────────────────

const setupShareInFlight = new Set<string>();

export async function setupDiscordForShare(shareId: string): Promise<void> {
  if (setupShareInFlight.has(shareId)) {
    console.log(`[setupDiscordForShare] already in progress — skipping ${shareId}`);
    return;
  }
  setupShareInFlight.add(shareId);
  try {
    await _setupDiscordForShare(shareId);
  } finally {
    setupShareInFlight.delete(shareId);
  }
}

function loadShare(shareId: string) {
  return prisma.eventGuildShare.findUnique({
    where: { id: shareId },
    include: {
      // The roster on the ally's post needs each sign-up's server and maybe, like every other roster.
      event: {
        include: {
          rsvps: { select: { userId: true, role: true, tentative: true, guildId: true } },
          waitlist: WAITLIST_ORDER,
        },
      },
      guild: true,
    },
  });
}
type SharedEvent = NonNullable<Awaited<ReturnType<typeof loadShare>>>['event'];

async function _setupDiscordForShare(shareId: string): Promise<void> {
  console.log(`[setupDiscordForShare] start — shareId=${shareId}`);

  const share = await loadShare(shareId);

  if (!share) {
    console.error(`[setupDiscordForShare] share ${shareId} not found`);
    return;
  }
  if (share.status !== 'ACCEPTED') {
    console.warn(`[setupDiscordForShare] share ${shareId} is not ACCEPTED (status=${share.status})`);
    return;
  }

  const { event, guild } = share;
  const receivingDiscordGuildId = guild.guildId;

  const existing = await prisma.eventAllianceGuild.findUnique({
    where: { eventId_discordGuildId: { eventId: event.id, discordGuildId: receivingDiscordGuildId } },
    include: { share: { select: { status: true } } },
  });
  if (existing) {
    // Detect stale orphan: the linked share ended (DECLINED by an old host revoke, LEFT or
    // REMOVED since v1.71.0) and was accepted again, but revokeDiscordShare crashed before it
    // could delete this row. Treat it as replaceable — delete it and fall through
    // so fresh Discord entities get created for the new acceptance.
    if (existing.shareId && existing.share && existing.share.status !== 'ACCEPTED') {
      console.log(
        `[setupDiscordForShare] stale EventAllianceGuild found for guild ${receivingDiscordGuildId} (linked share ended) — removing and re-creating`,
      );
      await prisma.eventAllianceGuild.delete({ where: { id: existing.id } }).catch(() => null);
      // Fall through to the setup logic below
    } else {
      // Legitimately set up. Backfill shareId on legacy rows that predate the shareId field
      // so they stop appearing as orphaned in the scheduler backstop (checkPendingShareSetup).
      if (!existing.shareId) {
        await prisma.eventAllianceGuild
          .update({
            where: { id: existing.id },
            data: { shareId },
          })
          .catch(() => null); // concurrent update from another tick is fine — same value
      }
      // Set up while the server had no event forum: it has its Discord event but no post (v1.71.1).
      if (!existing.threadId && !['COMPLETED', 'ENDED', 'CANCELLED'].includes(event.status)) {
        await addMissingSharePost(event, receivingDiscordGuildId, existing);
        return;
      }
      console.log(`[setupDiscordForShare] already set up for guild ${receivingDiscordGuildId}, skipping`);
      return;
    }
  }

  const [imageAttachment, imageDataUri] = await Promise.all([
    event.imageUrl ? fetchImageAttachment(event.imageUrl) : Promise.resolve(null),
    event.imageUrl ? fetchImageAsDataUri(event.imageUrl) : Promise.resolve(undefined),
  ]);
  const scheduledEndTime = event.endTime ?? new Date(event.startTime.getTime() + 2 * 60 * 60_000);

  let discordEventId: string | null = null;

  const discordGuild = await client.guilds.fetch(receivingDiscordGuildId);

  const post = await createSharePost(event, receivingDiscordGuildId, imageAttachment);
  const threadId = post?.threadId ?? null;
  const rosterMessageId = post?.rosterMessageId ?? null;

  if (event.startTime > new Date()) {
    const scheduled = await discordGuild.scheduledEvents
      .create({
        name: event.name,
        description: buildScheduledEventDescription(event.description, receivingDiscordGuildId, threadId),
        scheduledStartTime: event.startTime,
        scheduledEndTime,
        privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
        entityType: GuildScheduledEventEntityType.External,
        entityMetadata: { location: event.musterPoint ?? event.name },
        ...(imageDataUri ? { image: imageDataUri } : {}),
      })
      .catch((err) => {
        console.error(`[setupDiscordForShare] failed to create scheduled event in ${receivingDiscordGuildId}:`, err);
        return null;
      });
    discordEventId = scheduled?.id ?? null;
    if (discordEventId) {
      await postEventLink(receivingDiscordGuildId, discordEventId).catch((err) =>
        console.error(`[bot] postEventLink failed for shared guild ${receivingDiscordGuildId}:`, err),
      );
    }
  }

  await prisma.eventAllianceGuild.create({
    data: {
      eventId: event.id,
      discordGuildId: receivingDiscordGuildId,
      threadId,
      rosterMessageId,
      discordEventId,
      shareId, // links this record back to the EventGuildShare that triggered setup
    },
  });
  // Every thread's roster now shows server tags, including this server (joint ops, v1.20.0).
  forgetRosterWrites(event.id);
  scheduleRosterRefresh(event.id).catch((err) =>
    console.error(`[setupDiscordForShare] Roster refresh failed for ${event.id}:`, err),
  );

  console.log(`[setupDiscordForShare] done — shareId=${shareId}, guild=${receivingDiscordGuildId}`);
}

/** The roster post in an accepting server's event forum (made there if it has none, v1.71.0). Null without one. */
async function createSharePost(
  event: SharedEvent,
  receivingDiscordGuildId: string,
  imageAttachment: Awaited<ReturnType<typeof fetchImageAttachment>>,
): Promise<{ threadId: string; rosterMessageId: string | null } | null> {
  const forum = await ensureForumChannel(receivingDiscordGuildId).catch((err) => {
    console.error(`[setupDiscordForShare] Couldn't find or make the event forum in ${receivingDiscordGuildId}:`, err);
    return null;
  });
  if (!forum) return null;
  const roles = JSON.parse(event.roles) as EventRole[];
  const [guildTagMap, serverTags] = await Promise.all([
    buildGuildTagMap(roles),
    buildServerTags(event.id, event.guildId),
  ]);
  const embed = buildRosterEmbed(event, undefined, imageAttachment?.filename, guildTagMap, serverTags);
  const components = buildRoleButtons(
    event.id,
    roles,
    event.rsvps,
    receivingDiscordGuildId,
    !!event.briefingPublishedAt,
  );
  const thread = await forum.threads.create({
    name: event.name,
    message: { embeds: [embed], components, files: imageAttachment ? [imageAttachment.builder] : [] },
  });
  const starter = await thread.fetchStarterMessage().catch(() => null);
  console.log(`[setupDiscordForShare] thread created in ${receivingDiscordGuildId} — ${thread.id}`);
  return { threadId: thread.id, rosterMessageId: starter?.id ?? null };
}

/**
 * An accepted share whose copy has its Discord event but no post: set up while that
 * server had no event forum, or its post was deleted. Adds the post and links it
 * from the server's Discord event (v1.71.1). The scheduler retries it
 * (checkPendingShareSetup) until the copy has a post.
 */
async function addMissingSharePost(
  event: SharedEvent,
  receivingDiscordGuildId: string,
  copy: { id: string; discordEventId: string | null },
): Promise<void> {
  const imageAttachment = event.imageUrl ? await fetchImageAttachment(event.imageUrl) : null;
  const post = await createSharePost(event, receivingDiscordGuildId, imageAttachment);
  if (!post) return;
  const { count } = await prisma.eventAllianceGuild.updateMany({ where: { id: copy.id, threadId: null }, data: post });
  if (!count) {
    // The ally left or was removed meanwhile (revokeDiscordShare took the copy): don't leave a stray post.
    const stray = await client.channels.fetch(post.threadId).catch(() => null);
    await stray
      ?.delete('ASOP: the server is no longer part of this event')
      .catch((err: unknown) =>
        console.warn(`[setupDiscordForShare] Couldn't remove a stray post ${post.threadId}:`, err),
      );
    return;
  }
  // Sign-up changes made while the post was being made skipped it (it wasn't linked yet):
  // redraw it from the roster as it is now, as a new share does.
  forgetRosterWrites(event.id);
  scheduleRosterRefresh(event.id).catch((err) =>
    console.error(`[setupDiscordForShare] Roster refresh failed for ${event.id}:`, err),
  );
  if (copy.discordEventId) {
    const scheduled = await client.guilds.cache
      .get(receivingDiscordGuildId)
      ?.scheduledEvents.fetch(copy.discordEventId)
      .catch(() => null);
    await scheduled
      ?.edit({ description: buildScheduledEventDescription(event.description, receivingDiscordGuildId, post.threadId) })
      .catch((err: unknown) =>
        console.warn(
          `[setupDiscordForShare] Couldn't link the new post from the Discord event in ${receivingDiscordGuildId}:`,
          err,
        ),
      );
  }
  console.log(`[setupDiscordForShare] added the missing post in ${receivingDiscordGuildId} — ${post.threadId}`);
}
