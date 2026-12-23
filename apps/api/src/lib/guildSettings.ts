// A server's settings: validating a change and saving it, used by the
// server's own settings pages (routes/settings.ts) and by the admin panel
// (routes/admin.ts), so both follow exactly the same rules and side effects.
// Moved out of routes/settings.ts unchanged in v1.13.0.

import { prisma } from './prisma.js';
import { triggerBot } from './triggerBot.js';
import { optStr, optStrArr, optBool, optNonNegInt, requireStr, ValidationError } from './validate.js';
import {
  GAME_NOTICE_MAX_DAYS,
  PTT_CHANNELS_MAX,
  PTT_THRESHOLD_DEFAULT,
  PTT_THRESHOLD_MAX,
  PTT_THRESHOLD_MIN,
  gameNoticeText,
  hangoutStation,
  parsePttChannelIds,
  safeImageUrl,
} from '@dem/shared';

/** The server's briefing logo (v1.36.0): an uploaded image or an https link; '' or null clears it. */
function optLogo(v: unknown): string | null {
  if (v === null || v === '') return null;
  const url = safeImageUrl(v);
  if (!url) throw new ValidationError('logoUrl must be an uploaded image or an https link');
  return url;
}

/** The game notice's words (v1.77.0), cleaned for the game; '' or null clears it. */
function optGameNotice(v: unknown): string | null {
  if (v === null || v === '') return null;
  if (typeof v !== 'string') throw new ValidationError('gameNotice must be text');
  const text = gameNoticeText(v);
  if (!text) throw new ValidationError('That notice has no letters the game can show. Try plain words.');
  return text;
}

/** When the game notice ends (v1.77.0): a time within the next 30 days, or null. */
function optGameNoticeUntil(v: unknown): Date | null {
  if (v === null || v === '') return null;
  const d = typeof v === 'string' ? new Date(v) : null;
  const max = Date.now() + (GAME_NOTICE_MAX_DAYS + 1) * 86_400_000;
  if (!d || Number.isNaN(d.getTime()) || d.getTime() > max)
    throw new ValidationError(`gameNoticeUntil must be a time within the next ${GAME_NOTICE_MAX_DAYS} days`);
  return d;
}

/** The org's hangout (v1.77.0): one of HANGOUT_STATIONS, or null. */
function optHangout(v: unknown): string | null {
  if (v === null || v === '') return null;
  const st = hangoutStation(v);
  if (!st) throw new ValidationError('Pick the hangout from the list of stations');
  return st;
}

/** People in a voice channel before it's push-to-talk (v1.84.0). */
function optPttThreshold(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < PTT_THRESHOLD_MIN || v > PTT_THRESHOLD_MAX)
    throw new ValidationError(`pttThreshold must be a whole number from ${PTT_THRESHOLD_MIN} to ${PTT_THRESHOLD_MAX}`);
  return v;
}

/** The voice channels that go push-to-talk by themselves (v1.84.0): Discord ids, each once. */
function optPttChannels(v: unknown): string[] {
  const ids = optStrArr(v, 'pttChannelIds', PTT_CHANNELS_MAX, 30) ?? [];
  if (ids.some((id) => !/^\d{5,25}$/.test(id))) throw new ValidationError('pttChannelIds must be Discord channel ids');
  return [...new Set(ids)];
}

export type SettingsPatch = {
  forumChannelId?: string | null;
  eventChannelId?: string | null;
  voiceCategoryId?: string | null;
  lootChannelId?: string | null;
  dkpAnnouncementChannelId?: string | null;
  timezone?: string;
  eventCreatorRoles?: string[];
  moduleEditorRoles?: string[];
  viewerRoles?: string[];
  dkpLabel?: string;
  lootDraftCreatorRoles?: string[];
  allianceManagerRoles?: string[];
  eventBotEnabled?: boolean;
  dkpEnabled?: boolean;
  lootEnabled?: boolean;
  exchangeEnabled?: boolean;
  fleetEnabled?: boolean;
  blueprintsEnabled?: boolean;
  craftingEnabled?: boolean;
  wikeloEnabled?: boolean;
  activityEnabled?: boolean;
  activityHeatmapPublic?: boolean;
  tournamentsEnabled?: boolean;
  tournamentHideElo?: boolean;
  tournamentChannelId?: string | null;
  h2hChannelId?: string | null;
  statusChannelId?: string | null;
  starStringsChannelId?: string | null;
  allyNoticeChannelId?: string | null;
  jobsEnabled?: boolean;
  jobsChannelId?: string | null;
  dkpDefaultAuctionDuration?: number;
  dkpMinBid?: number;
  lootDefaultMethod?: string;
  rsiOrgTag?: string | null;
  logoUrl?: string | null;
  gameNotice?: string | null;
  gameNoticeUntil?: Date | null;
  gameHangout?: string | null;
  allianceTag?: string | null;
  pttAutoEnabled?: boolean;
  pttThreshold?: number;
  pttChannelIds?: string[];
  pttEventVcs?: boolean;
};

/** Validates a settings change from a request body (throws ValidationError). Unknown keys are ignored. */
export function parseSettingsPatch(raw: Record<string, unknown>): SettingsPatch {
  const rawDur =
    raw.dkpDefaultAuctionDuration !== undefined
      ? optNonNegInt(raw.dkpDefaultAuctionDuration, 'dkpDefaultAuctionDuration')
      : undefined;
  const rawMin = raw.dkpMinBid !== undefined ? optNonNegInt(raw.dkpMinBid, 'dkpMinBid') : undefined;
  const LOOT_METHODS = ['RANDOM_ROLL', 'DKP', 'SNAKE_DRAFT'] as const;
  return {
    forumChannelId: raw.forumChannelId !== undefined ? optStr(raw.forumChannelId, 'forumChannelId', 30) : undefined,
    eventChannelId: raw.eventChannelId !== undefined ? optStr(raw.eventChannelId, 'eventChannelId', 30) : undefined,
    voiceCategoryId: raw.voiceCategoryId !== undefined ? optStr(raw.voiceCategoryId, 'voiceCategoryId', 30) : undefined,
    lootChannelId: raw.lootChannelId !== undefined ? optStr(raw.lootChannelId, 'lootChannelId', 30) : undefined,
    dkpAnnouncementChannelId:
      raw.dkpAnnouncementChannelId !== undefined
        ? optStr(raw.dkpAnnouncementChannelId, 'dkpAnnouncementChannelId', 30)
        : undefined,
    timezone: raw.timezone !== undefined ? requireStr(raw.timezone, 'timezone', 60) : undefined,
    eventCreatorRoles:
      raw.eventCreatorRoles !== undefined ? optStrArr(raw.eventCreatorRoles, 'eventCreatorRoles', 100, 30) : undefined,
    moduleEditorRoles:
      raw.moduleEditorRoles !== undefined ? optStrArr(raw.moduleEditorRoles, 'moduleEditorRoles', 100, 30) : undefined,
    viewerRoles: raw.viewerRoles !== undefined ? optStrArr(raw.viewerRoles, 'viewerRoles', 100, 30) : undefined,
    dkpLabel: raw.dkpLabel !== undefined ? requireStr(raw.dkpLabel, 'dkpLabel', 30) : undefined,
    lootDraftCreatorRoles:
      raw.lootDraftCreatorRoles !== undefined
        ? optStrArr(raw.lootDraftCreatorRoles, 'lootDraftCreatorRoles', 100, 30)
        : undefined,
    allianceManagerRoles:
      raw.allianceManagerRoles !== undefined
        ? optStrArr(raw.allianceManagerRoles, 'allianceManagerRoles', 100, 30)
        : undefined,
    eventBotEnabled: raw.eventBotEnabled !== undefined ? optBool(raw.eventBotEnabled, 'eventBotEnabled') : undefined,
    dkpEnabled: raw.dkpEnabled !== undefined ? optBool(raw.dkpEnabled, 'dkpEnabled') : undefined,
    lootEnabled: raw.lootEnabled !== undefined ? optBool(raw.lootEnabled, 'lootEnabled') : undefined,
    exchangeEnabled: raw.exchangeEnabled !== undefined ? optBool(raw.exchangeEnabled, 'exchangeEnabled') : undefined,
    fleetEnabled: raw.fleetEnabled !== undefined ? optBool(raw.fleetEnabled, 'fleetEnabled') : undefined,
    blueprintsEnabled:
      raw.blueprintsEnabled !== undefined ? optBool(raw.blueprintsEnabled, 'blueprintsEnabled') : undefined,
    craftingEnabled: raw.craftingEnabled !== undefined ? optBool(raw.craftingEnabled, 'craftingEnabled') : undefined,
    wikeloEnabled: raw.wikeloEnabled !== undefined ? optBool(raw.wikeloEnabled, 'wikeloEnabled') : undefined,
    activityEnabled: raw.activityEnabled !== undefined ? optBool(raw.activityEnabled, 'activityEnabled') : undefined,
    activityHeatmapPublic:
      raw.activityHeatmapPublic !== undefined ? optBool(raw.activityHeatmapPublic, 'activityHeatmapPublic') : undefined,
    tournamentsEnabled:
      raw.tournamentsEnabled !== undefined ? optBool(raw.tournamentsEnabled, 'tournamentsEnabled') : undefined,
    tournamentHideElo:
      raw.tournamentHideElo !== undefined ? optBool(raw.tournamentHideElo, 'tournamentHideElo') : undefined,
    tournamentChannelId:
      raw.tournamentChannelId !== undefined ? optStr(raw.tournamentChannelId, 'tournamentChannelId', 30) : undefined,
    h2hChannelId: raw.h2hChannelId !== undefined ? optStr(raw.h2hChannelId, 'h2hChannelId', 30) : undefined,
    statusChannelId: raw.statusChannelId !== undefined ? optStr(raw.statusChannelId, 'statusChannelId', 30) : undefined,
    starStringsChannelId:
      raw.starStringsChannelId !== undefined ? optStr(raw.starStringsChannelId, 'starStringsChannelId', 30) : undefined,
    allyNoticeChannelId:
      raw.allyNoticeChannelId !== undefined ? optStr(raw.allyNoticeChannelId, 'allyNoticeChannelId', 30) : undefined,
    jobsEnabled: raw.jobsEnabled !== undefined ? optBool(raw.jobsEnabled, 'jobsEnabled') : undefined,
    jobsChannelId: raw.jobsChannelId !== undefined ? optStr(raw.jobsChannelId, 'jobsChannelId', 30) : undefined,
    dkpDefaultAuctionDuration: rawDur !== undefined ? Math.min(168, Math.max(1, rawDur)) : undefined,
    dkpMinBid: rawMin !== undefined ? Math.max(0, rawMin) : undefined,
    lootDefaultMethod:
      raw.lootDefaultMethod !== undefined &&
      LOOT_METHODS.includes(raw.lootDefaultMethod as (typeof LOOT_METHODS)[number])
        ? (raw.lootDefaultMethod as string)
        : undefined,
    rsiOrgTag: raw.rsiOrgTag !== undefined ? optStr(raw.rsiOrgTag, 'rsiOrgTag', 20) : undefined,
    logoUrl: raw.logoUrl !== undefined ? optLogo(raw.logoUrl) : undefined,
    gameNotice: raw.gameNotice !== undefined ? optGameNotice(raw.gameNotice) : undefined,
    gameNoticeUntil: raw.gameNoticeUntil !== undefined ? optGameNoticeUntil(raw.gameNoticeUntil) : undefined,
    gameHangout: raw.gameHangout !== undefined ? optHangout(raw.gameHangout) : undefined,
    allianceTag: raw.allianceTag !== undefined ? optStr(raw.allianceTag, 'allianceTag', 4) : undefined,
    pttAutoEnabled: raw.pttAutoEnabled !== undefined ? optBool(raw.pttAutoEnabled, 'pttAutoEnabled') : undefined,
    pttThreshold: raw.pttThreshold !== undefined ? optPttThreshold(raw.pttThreshold) : undefined,
    pttChannelIds: raw.pttChannelIds !== undefined ? optPttChannels(raw.pttChannelIds) : undefined,
    pttEventVcs: raw.pttEventVcs !== undefined ? optBool(raw.pttEventVcs, 'pttEventVcs') : undefined,
  };
}

function patchTouchesPtt(patch: SettingsPatch): boolean {
  return (
    patch.pttAutoEnabled !== undefined ||
    patch.pttThreshold !== undefined ||
    patch.pttChannelIds !== undefined ||
    patch.pttEventVcs !== undefined
  );
}

/** Module toggles, roles, the currency label…: only the server's managers may change these. */
export function patchNeedsManager(patch: SettingsPatch): boolean {
  return (
    patch.moduleEditorRoles !== undefined ||
    patch.viewerRoles !== undefined ||
    patch.dkpLabel !== undefined ||
    patch.lootDraftCreatorRoles !== undefined ||
    patch.allianceManagerRoles !== undefined ||
    patch.eventBotEnabled !== undefined ||
    patch.dkpEnabled !== undefined ||
    patch.lootEnabled !== undefined ||
    patch.exchangeEnabled !== undefined ||
    patch.fleetEnabled !== undefined ||
    patch.blueprintsEnabled !== undefined ||
    patch.craftingEnabled !== undefined ||
    patch.wikeloEnabled !== undefined ||
    patch.activityEnabled !== undefined ||
    patch.activityHeatmapPublic !== undefined ||
    patch.tournamentsEnabled !== undefined ||
    patch.jobsEnabled !== undefined ||
    // Org notices for the game (v1.77.0): words every member's game shows, like Toad Uplink's /ingame.
    patch.gameNotice !== undefined ||
    patch.gameNoticeUntil !== undefined ||
    patch.gameHangout !== undefined ||
    patchTouchesPtt(patch) // changes channel permissions in Discord (v1.84.0)
  );
}

export interface PermissionFields {
  eventCreatorRoles: string[];
  moduleEditorRoles: string[];
  viewerRoles: string[];
}

export async function readPermissionFields(
  settingsId: string,
): Promise<PermissionFields & { dkpLabel: string; lootDraftCreatorRoles: string[]; allianceManagerRoles: string[] }> {
  const settings = await prisma.guildSettings.findUnique({
    where: { id: settingsId },
    select: {
      eventCreatorRoles: true,
      moduleEditorRoles: true,
      viewerRoles: true,
      dkpLabel: true,
      lootDraftCreatorRoles: true,
      allianceManagerRoles: true,
    } as Record<string, boolean>,
  });
  const s = settings as unknown as Record<string, string | undefined>;
  return {
    eventCreatorRoles: JSON.parse(s['eventCreatorRoles'] ?? '[]') as string[],
    moduleEditorRoles: JSON.parse(s['moduleEditorRoles'] ?? '[]') as string[],
    viewerRoles: JSON.parse(s['viewerRoles'] ?? '[]') as string[],
    dkpLabel: s['dkpLabel'] ?? 'DKP',
    lootDraftCreatorRoles: JSON.parse(s['lootDraftCreatorRoles'] ?? '[]') as string[],
    allianceManagerRoles: JSON.parse(s['allianceManagerRoles'] ?? '[]') as string[],
  };
}

/** Saves a validated change for a server (Discord id) and runs its side effects. Null if the bot isn't in that server. */
export async function applySettingsPatch(guildId: string, patch: SettingsPatch) {
  const guild = await prisma.guild.findUnique({ where: { guildId } });
  if (!guild) return null;

  const s = await prisma.guildSettings.upsert({
    where: { guildId: guild.id },
    update: {
      ...(patch.forumChannelId !== undefined ? { forumChannelId: patch.forumChannelId } : {}),
      ...(patch.eventChannelId !== undefined ? { eventChannelId: patch.eventChannelId } : {}),
      ...(patch.voiceCategoryId !== undefined ? { voiceCategoryId: patch.voiceCategoryId } : {}),
      ...(patch.lootChannelId !== undefined ? { lootChannelId: patch.lootChannelId } : {}),
      ...(patch.dkpAnnouncementChannelId !== undefined
        ? { dkpAnnouncementChannelId: patch.dkpAnnouncementChannelId }
        : {}),
      ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
      ...(patch.eventCreatorRoles !== undefined ? { eventCreatorRoles: JSON.stringify(patch.eventCreatorRoles) } : {}),
      ...(patch.moduleEditorRoles !== undefined ? { moduleEditorRoles: JSON.stringify(patch.moduleEditorRoles) } : {}),
      ...(patch.viewerRoles !== undefined ? { viewerRoles: JSON.stringify(patch.viewerRoles) } : {}),
      ...(patch.dkpLabel !== undefined ? { dkpLabel: patch.dkpLabel } : {}),
      ...(patch.lootDraftCreatorRoles !== undefined
        ? { lootDraftCreatorRoles: JSON.stringify(patch.lootDraftCreatorRoles) }
        : {}),
      ...(patch.allianceManagerRoles !== undefined
        ? { allianceManagerRoles: JSON.stringify(patch.allianceManagerRoles) }
        : {}),
      ...(patch.eventBotEnabled !== undefined ? { eventBotEnabled: patch.eventBotEnabled } : {}),
      ...(patch.dkpEnabled !== undefined ? { dkpEnabled: patch.dkpEnabled } : {}),
      ...(patch.lootEnabled !== undefined ? { lootEnabled: patch.lootEnabled } : {}),
      ...(patch.exchangeEnabled !== undefined ? { exchangeEnabled: patch.exchangeEnabled } : {}),
      ...(patch.fleetEnabled !== undefined ? { fleetEnabled: patch.fleetEnabled } : {}),
      ...(patch.blueprintsEnabled !== undefined ? { blueprintsEnabled: patch.blueprintsEnabled } : {}),
      ...(patch.craftingEnabled !== undefined ? { craftingEnabled: patch.craftingEnabled } : {}),
      ...(patch.wikeloEnabled !== undefined ? { wikeloEnabled: patch.wikeloEnabled } : {}),
      ...(patch.activityEnabled !== undefined ? { activityEnabled: patch.activityEnabled } : {}),
      ...(patch.activityHeatmapPublic !== undefined ? { activityHeatmapPublic: patch.activityHeatmapPublic } : {}),
      ...(patch.tournamentsEnabled !== undefined ? { tournamentsEnabled: patch.tournamentsEnabled } : {}),
      ...(patch.tournamentHideElo !== undefined ? { tournamentHideElo: patch.tournamentHideElo } : {}),
      ...(patch.tournamentChannelId !== undefined ? { tournamentChannelId: patch.tournamentChannelId } : {}),
      ...(patch.h2hChannelId !== undefined ? { h2hChannelId: patch.h2hChannelId } : {}),
      ...(patch.statusChannelId !== undefined ? { statusChannelId: patch.statusChannelId } : {}),
      ...(patch.starStringsChannelId !== undefined ? { starStringsChannelId: patch.starStringsChannelId } : {}),
      ...(patch.allyNoticeChannelId !== undefined ? { allyNoticeChannelId: patch.allyNoticeChannelId } : {}),
      ...(patch.jobsEnabled !== undefined ? { jobsEnabled: patch.jobsEnabled } : {}),
      ...(patch.jobsChannelId !== undefined ? { jobsChannelId: patch.jobsChannelId } : {}),
      ...(patch.dkpDefaultAuctionDuration !== undefined
        ? { dkpDefaultAuctionDuration: patch.dkpDefaultAuctionDuration }
        : {}),
      ...(patch.dkpMinBid !== undefined ? { dkpMinBid: patch.dkpMinBid } : {}),
      ...(patch.lootDefaultMethod !== undefined ? { lootDefaultMethod: patch.lootDefaultMethod } : {}),
      ...(patch.rsiOrgTag !== undefined ? { rsiOrgTag: patch.rsiOrgTag } : {}),
      ...(patch.logoUrl !== undefined ? { logoUrl: patch.logoUrl } : {}),
      ...(patch.gameNotice !== undefined ? { gameNotice: patch.gameNotice } : {}),
      ...(patch.gameNoticeUntil !== undefined ? { gameNoticeUntil: patch.gameNoticeUntil } : {}),
      ...(patch.gameHangout !== undefined ? { gameHangout: patch.gameHangout } : {}),
      ...(patch.allianceTag !== undefined ? { allianceTag: patch.allianceTag } : {}),
      ...(patch.pttAutoEnabled !== undefined ? { pttAutoEnabled: patch.pttAutoEnabled } : {}),
      ...(patch.pttThreshold !== undefined ? { pttThreshold: patch.pttThreshold } : {}),
      ...(patch.pttChannelIds !== undefined ? { pttChannelIds: JSON.stringify(patch.pttChannelIds) } : {}),
      ...(patch.pttEventVcs !== undefined ? { pttEventVcs: patch.pttEventVcs } : {}),
    },
    create: {
      guildId: guild.id,
      forumChannelId: patch.forumChannelId ?? null,
      eventChannelId: patch.eventChannelId ?? null,
      voiceCategoryId: patch.voiceCategoryId ?? null,
      lootChannelId: patch.lootChannelId ?? null,
      dkpAnnouncementChannelId: patch.dkpAnnouncementChannelId ?? null,
      timezone: patch.timezone ?? 'UTC',
      eventCreatorRoles: JSON.stringify(patch.eventCreatorRoles ?? []),
      moduleEditorRoles: JSON.stringify(patch.moduleEditorRoles ?? []),
      viewerRoles: JSON.stringify(patch.viewerRoles ?? []),
      dkpLabel: patch.dkpLabel ?? 'DKP',
      lootDraftCreatorRoles: JSON.stringify(patch.lootDraftCreatorRoles ?? []),
      allianceManagerRoles: JSON.stringify(patch.allianceManagerRoles ?? []),
      eventBotEnabled: patch.eventBotEnabled ?? true,
      dkpEnabled: patch.dkpEnabled ?? true,
      lootEnabled: patch.lootEnabled ?? true,
      exchangeEnabled: patch.exchangeEnabled ?? true,
      fleetEnabled: patch.fleetEnabled ?? true,
      blueprintsEnabled: patch.blueprintsEnabled ?? true,
      craftingEnabled: patch.craftingEnabled ?? true,
      wikeloEnabled: patch.wikeloEnabled ?? true,
      activityEnabled: patch.activityEnabled ?? true,
      activityHeatmapPublic: patch.activityHeatmapPublic ?? true,
      tournamentsEnabled: patch.tournamentsEnabled ?? true,
      tournamentHideElo: patch.tournamentHideElo ?? false,
      tournamentChannelId: patch.tournamentChannelId ?? null,
      h2hChannelId: patch.h2hChannelId ?? null,
      statusChannelId: patch.statusChannelId ?? null,
      starStringsChannelId: patch.starStringsChannelId ?? null,
      allyNoticeChannelId: patch.allyNoticeChannelId ?? null,
      jobsEnabled: patch.jobsEnabled ?? true,
      jobsChannelId: patch.jobsChannelId ?? null,
      dkpDefaultAuctionDuration: patch.dkpDefaultAuctionDuration ?? 24,
      dkpMinBid: patch.dkpMinBid ?? 0,
      lootDefaultMethod: patch.lootDefaultMethod ?? 'RANDOM_ROLL',
      rsiOrgTag: patch.rsiOrgTag ?? null,
      logoUrl: patch.logoUrl ?? null,
      gameNotice: patch.gameNotice ?? null,
      gameNoticeUntil: patch.gameNoticeUntil ?? null,
      gameHangout: patch.gameHangout ?? null,
      allianceTag: patch.allianceTag ?? null,
      pttAutoEnabled: patch.pttAutoEnabled ?? false,
      pttThreshold: patch.pttThreshold ?? PTT_THRESHOLD_DEFAULT,
      pttChannelIds: JSON.stringify(patch.pttChannelIds ?? []),
      pttEventVcs: patch.pttEventVcs ?? false,
    },
  });

  const { eventCreatorRoles, moduleEditorRoles, viewerRoles, dkpLabel, lootDraftCreatorRoles, allianceManagerRoles } =
    await readPermissionFields(s.id);
  // The bot keeps the status channel settings in memory; tell it when one changes.
  if (patch.statusChannelId !== undefined) triggerBot('/trigger/status');
  // A StarStrings channel was chosen: the bot posts the current build there now (v1.35.0).
  if (patch.starStringsChannelId) triggerBot('/trigger/starstrings');
  // Push-to-talk settings (v1.84.0): channels that are busy right now follow at once.
  if (patchTouchesPtt(patch)) triggerBot(`/trigger/ptt/${guildId}`);
  // A new forum channel: events still waiting for their thread get a fresh set of setup attempts (v1.11.1),
  // and so do events shared into this server whose copy has no post yet (v1.71.1).
  if (patch.forumChannelId !== undefined) {
    await prisma.event.updateMany({
      where: { guildId, status: { in: ['PENDING', 'ACTIVE'] }, threadId: null },
      data: { setupAttempts: 0, nextSetupAt: null },
    });
    await prisma.eventGuildShare.updateMany({
      where: { guildId: guild.id, status: 'ACCEPTED', allianceGuild: { is: { threadId: null } } },
      data: { setupAttempts: 0, nextSetupAt: null },
    });
  }

  return {
    forumChannelId: s.forumChannelId ?? null,
    eventChannelId: s.eventChannelId ?? null,
    voiceCategoryId: s.voiceCategoryId ?? null,
    lootChannelId: s.lootChannelId ?? null,
    dkpAnnouncementChannelId: s.dkpAnnouncementChannelId ?? null,
    timezone: s.timezone ?? 'UTC',
    eventCreatorRoles,
    moduleEditorRoles,
    viewerRoles,
    dkpLabel,
    lootDraftCreatorRoles,
    allianceManagerRoles,
    eventBotEnabled: s.eventBotEnabled ?? true,
    dkpEnabled: s.dkpEnabled ?? true,
    lootEnabled: s.lootEnabled ?? true,
    exchangeEnabled: s.exchangeEnabled ?? true,
    fleetEnabled: s.fleetEnabled ?? true,
    blueprintsEnabled: s.blueprintsEnabled ?? true,
    craftingEnabled: s.craftingEnabled ?? true,
    wikeloEnabled: s.wikeloEnabled ?? true,
    activityEnabled: s.activityEnabled ?? true,
    activityHeatmapPublic: s.activityHeatmapPublic ?? true,
    tournamentsEnabled: s.tournamentsEnabled ?? true,
    tournamentHideElo: s.tournamentHideElo ?? false,
    tournamentChannelId: s.tournamentChannelId ?? null,
    h2hChannelId: s.h2hChannelId ?? null,
    statusChannelId: s.statusChannelId ?? null,
    starStringsChannelId: s.starStringsChannelId ?? null,
    allyNoticeChannelId: s.allyNoticeChannelId ?? null,
    dkpDefaultAuctionDuration: s.dkpDefaultAuctionDuration ?? 24,
    dkpMinBid: s.dkpMinBid ?? 0,
    lootDefaultMethod: s.lootDefaultMethod ?? 'RANDOM_ROLL',
    rsiOrgTag: s.rsiOrgTag ?? null,
    logoUrl: s.logoUrl ?? null,
    gameNotice: s.gameNotice ?? null,
    gameNoticeUntil: s.gameNoticeUntil?.toISOString() ?? null,
    gameHangout: s.gameHangout ?? null,
    allianceTag: s.allianceTag ?? null,
    pttAutoEnabled: s.pttAutoEnabled,
    pttThreshold: s.pttThreshold,
    pttChannelIds: parsePttChannelIds(s.pttChannelIds),
    pttEventVcs: s.pttEventVcs,
  };
}

export type GuildSettingsView = NonNullable<Awaited<ReturnType<typeof applySettingsPatch>>>;
