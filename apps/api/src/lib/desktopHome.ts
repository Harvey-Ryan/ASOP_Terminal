// Home panels (v1.69.0): what the desktop app's Home shows, worked out when
// asked with the website's own checks (docs/features/desktop/home-panels.md).
//
// - access: the person's standing in each of their ASOP servers (manager,
//   creator, viewer, member) and which of its modules are on;
// - loot: recent awards in the servers where they may see loot (viewer role
//   and Loot on), plus loot of events shared into those servers (lootAccess.ts
//   rules); whether an item was delivered only for the host's creators/officers;
// - presence: who is in game, for players who turned sharing on, in servers
//   where the reader is a viewer. Membership comes from Discord's member list
//   (getGuildMemberList, like the fleet), never from GuildMember.

import type { Request } from 'express';
import {
  PRESENCE_KEEP_MS,
  PRESENCE_MIN_WRITE_MS,
  PRESENCE_TTL_MS,
  presenceLive,
  serverLabel,
  gameNoticeLive,
  type DesktopOrgNoticeDto,
  type DesktopOrgNoticesDto,
  type DesktopAccessDto,
  type DesktopLootRecentDto,
  type DesktopLootRollDto,
  type DesktopPresenceDto,
  type DesktopPresencePlayerDto,
  type DesktopRolesDto,
  type DesktopServerRolesDto,
  memberRoleList,
  type DesktopTier,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { assertGuildManager } from './assertGuildManager.js';
import { assertEventCreator } from './assertEventCreator.js';
import { assertEventViewer } from './assertEventViewer.js';
import { assertModuleEnabled } from './assertModuleEnabled.js';
import { getUserGuilds, GuildsUnavailableError } from './userGuilds.js';
import { cachedDiscordGet, getGuildMember, getGuildMemberList } from './discordRest.js';

const DAY_MS = 24 * 60 * 60_000;

export interface ServerAccess extends DesktopAccessDto {
  /** Internal Guild.id */
  internalId: string;
}

export interface ServerAccessResult {
  servers: ServerAccess[];
  /** Discord couldn't list the person's servers, or couldn't say their roles in some (those are left out) */
  unavailable: boolean;
}

/** Answers kept a short while per person: the app polls presence every 30 s. */
const ACCESS_CACHE_MS = 30_000;
const accessCache = new Map<string, { at: number; value: ServerAccessResult }>();

/** For tests: forget cached tiers. */
export function resetDesktopAccessCache(): void {
  accessCache.clear();
}

/**
 * The person's ASOP servers with their tier in each. A tier is never guessed:
 * when Discord was busy while checking a server's roles (req.discordUnavailable)
 * and the person isn't its manager, the server is left out and `unavailable`
 * is set, so a busy Discord never shows someone as a plain member.
 */
export async function serverAccess(req: Request): Promise<ServerAccessResult> {
  // The desktop token's person, or (the website's /api/me/glance reads) the signed-in one.
  const userId = req.desktop?.userId ?? req.session.userId!;
  const hit = accessCache.get(userId);
  if (hit && Date.now() - hit.at < ACCESS_CACHE_MS) return hit.value;

  let mine: { id: string }[];
  try {
    mine = await getUserGuilds(userId, 30 * 60_000);
  } catch (err) {
    if (err instanceof GuildsUnavailableError) return { servers: [], unavailable: true };
    throw err;
  }
  const known = await prisma.guild.findMany({
    where: { guildId: { in: mine.map((g) => g.id) } },
    select: { id: true, guildId: true, name: true, settings: { select: { allianceTag: true } } },
    orderBy: { name: 'asc' },
  });
  const servers: ServerAccess[] = [];
  let unavailable = false;
  for (const g of known) {
    req.discordUnavailable = false;
    // Highest first; each check also passes for the tiers above it.
    const tier: DesktopTier = (await assertGuildManager(req, g.guildId))
      ? 'manager'
      : (await assertEventCreator(req, g.guildId))
        ? 'creator'
        : (await assertEventViewer(req, g.guildId))
          ? 'viewer'
          : 'member';
    if (req.discordUnavailable && tier !== 'manager') {
      unavailable = true; // a higher tier couldn't be ruled out
      continue;
    }
    servers.push({
      guildId: g.guildId,
      internalId: g.id,
      name: g.name,
      tag: serverLabel(g.settings?.allianceTag, g.name),
      tier,
      modules: {
        events: await assertModuleEnabled(g.guildId, 'eventBotEnabled'),
        loot: await assertModuleEnabled(g.guildId, 'lootEnabled'),
        jobs: await assertModuleEnabled(g.guildId, 'jobsEnabled'),
        market: await assertModuleEnabled(g.guildId, 'exchangeEnabled'),
      },
    });
  }
  req.discordUnavailable = false;
  const value = { servers, unavailable };
  if (!unavailable) accessCache.set(userId, { at: Date.now(), value });
  return value;
}

export const publicAccess = (a: ServerAccess[]): DesktopAccessDto[] =>
  a.map(({ guildId, name, tag, tier, modules }) => ({ guildId, name, tag, tier, modules }));

export const canView = (s: { tier: DesktopTier }) => s.tier !== 'member';
export const canHandOut = (s: { tier: DesktopTier }) => s.tier === 'manager' || s.tier === 'creator';

/**
 * Which RSI handle the reader sees for a player (the maintainer's rule, kept
 * here so it's easy to change): the player's verified handle in a server both
 * share, shown to anyone who can see the list there; never the unverified
 * profile handle (User.rsiHandle). `shared` are servers where the reader is a viewer.
 */
export function rsiHandleFor(
  shared: readonly { internalId: string; tier: DesktopTier }[],
  verified: readonly { guildId: string; rsiHandle: string | null }[],
): string | null {
  for (const s of shared) {
    if (!canView(s)) continue;
    const v = verified.find((m) => m.guildId === s.internalId && m.rsiHandle);
    if (v) return v.rsiHandle;
  }
  return null;
}

// ── Loot ──────────────────────────────────────────────────────────────────────

export async function desktopLootFor(
  req: Request,
  days: number,
  limit: number,
  now = new Date(),
): Promise<DesktopLootRecentDto> {
  const me = req.desktop!.discordId;
  const { servers, unavailable } = await serverAccess(req);
  const visible = servers.filter((s) => canView(s) && s.modules.loot);
  const byDiscord = new Map(visible.map((s) => [s.guildId, s]));
  const byInternal = new Map(visible.map((s) => [s.internalId, s]));
  const base = {
    serverNow: now.toISOString(),
    hiddenGuilds: servers.length - visible.length,
    serversUnavailable: unavailable,
  };
  if (!visible.length) return { ...base, rolls: [] };

  // Events shared into a visible server (accepted): their loot is viewable there (lootAccess.ts).
  const shares = await prisma.eventGuildShare.findMany({
    where: { guildId: { in: [...byInternal.keys()] }, status: 'ACCEPTED' },
    select: { eventId: true, guildId: true },
  });
  const sharedInto = new Map<string, string[]>(); // eventId → Discord ids of visible servers
  for (const s of shares) {
    const g = byInternal.get(s.guildId)!.guildId;
    sharedInto.set(s.eventId, [...(sharedInto.get(s.eventId) ?? []), g]);
  }

  const rows = await prisma.lootAssignment.findMany({
    where: {
      assignedAt: { gte: new Date(now.getTime() - days * DAY_MS), lte: now },
      item: {
        session: {
          OR: [{ guildId: { in: [...byDiscord.keys()] } }, { eventId: { in: [...sharedInto.keys()] } }],
        },
      },
    },
    orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
    take: limit,
    include: {
      item: {
        select: {
          name: true,
          quantity: true,
          session: { select: { id: true, guildId: true, eventId: true, name: true, method: true } },
        },
      },
    },
  });

  const eventIds = [...new Set(rows.map((r) => r.item.session.eventId).filter((e): e is string => !!e))];
  const events = eventIds.length
    ? await prisma.event.findMany({ where: { id: { in: eventIds } }, select: { id: true, name: true, guildId: true } })
    : [];
  const eventOf = new Map(events.map((e) => [e.id, e]));

  const rolls: DesktopLootRollDto[] = [];
  for (const a of rows) {
    const s = a.item.session;
    const ev = s.eventId ? eventOf.get(s.eventId) : undefined;
    // Seen in the host when the reader can see it there, else a server the event is shared into.
    const seenIn = byDiscord.get(s.guildId) ?? (s.eventId ? byDiscord.get(sharedInto.get(s.eventId)?.[0] ?? '') : null);
    if (!seenIn) continue;
    // Handing loot out is the host's job (assertLootCreator): only its creators and officers see delivery.
    const host = seenIn.guildId === s.guildId && (!ev || ev.guildId === s.guildId);
    rolls.push({
      id: a.id,
      guildId: seenIn.guildId,
      guildTag: seenIn.tag,
      sessionId: s.id,
      eventName: ev?.name ?? s.name ?? null,
      itemName: a.item.name,
      quantity: a.item.quantity,
      method: s.method,
      winner: { discordId: a.userId, username: a.username },
      rollValue: a.rollValue,
      dkpSpent: a.dkpSpent,
      assignedAt: a.assignedAt.toISOString(),
      delivered: host && canHandOut(seenIn) ? a.delivered : null,
      mine: a.userId === me,
    });
  }
  return { ...base, rolls };
}

// ── Presence ──────────────────────────────────────────────────────────────────

const meOf = (row: { sharing: boolean; inGame: boolean } | null) => ({
  sharing: row?.sharing ?? false,
  inGame: row?.inGame ?? false,
});

export async function desktopPresenceFor(req: Request, now = new Date()): Promise<DesktopPresenceDto> {
  const access = await serverAccess(req);
  const visible = access.servers.filter(canView);
  const mine = await prisma.desktopPresence.findUnique({ where: { discordId: req.desktop!.discordId } });
  const base = {
    serverNow: now.toISOString(),
    hiddenGuilds: access.servers.length - visible.length,
    serversUnavailable: access.unavailable,
    me: meOf(mine),
  };

  const live = (
    await prisma.desktopPresence.findMany({
      where: { sharing: true, inGame: true, lastSeen: { gt: new Date(now.getTime() - PRESENCE_TTL_MS) } },
    })
  ).filter((r) => presenceLive(r, now));
  if (!live.length || !visible.length) return { ...base, players: [] };

  const liveIds = new Set(live.map((r) => r.discordId));
  const found = new Map<string, { name: string; tags: string[]; servers: ServerAccess[] }>();
  let listsMissing = 0;
  for (const s of visible) {
    // Who is in the server, from Discord (cached 10 min). null = Discord couldn't
    // answer; a list cut short after its first page can't be told apart here.
    const members = await getGuildMemberList(s.guildId);
    if (!members) {
      listsMissing++;
      continue;
    }
    for (const id of liveIds) {
      if (!members.has(id)) continue;
      const f = found.get(id) ?? { name: members.get(id)!, tags: [], servers: [] };
      f.tags.push(s.tag);
      f.servers.push(s);
      found.set(id, f);
    }
  }
  if (listsMissing > 0) base.serversUnavailable = true;
  if (!found.size) return { ...base, players: [] };

  const verified = await prisma.guildMember.findMany({
    where: {
      user: { discordId: { in: [...found.keys()] } },
      guildId: { in: visible.map((s) => s.internalId) },
      rsiVerified: true,
      rsiHandle: { not: null },
    },
    select: { guildId: true, rsiHandle: true, user: { select: { discordId: true } } },
  });

  const players: DesktopPresencePlayerDto[] = live
    .filter((r) => found.has(r.discordId))
    .map((r) => {
      const f = found.get(r.discordId)!;
      return {
        discordId: r.discordId,
        username: f.name,
        rsiHandle: rsiHandleFor(
          f.servers,
          verified.filter((v) => v.user.discordId === r.discordId),
        ),
        guildTags: f.tags,
        since: r.since?.toISOString() ?? null,
        lastSeen: r.lastSeen.toISOString(),
      };
    })
    .sort((a, b) => a.username.localeCompare(b.username) || (a.discordId < b.discordId ? -1 : 1));
  return { ...base, players };
}

/**
 * The app's heartbeat. One row per person. `since` is set when they go in game
 * and cleared when they leave; sharing off stores them as not in game, so they
 * drop off every list at once. A heartbeat that changes nothing within
 * PRESENCE_MIN_WRITE_MS of the last write is not written.
 */
export async function writePresence(
  discordId: string,
  deviceId: string,
  body: { inGame: boolean; sharing: boolean },
  now = new Date(),
): Promise<{ me: { sharing: boolean; inGame: boolean }; written: boolean }> {
  const inGame = body.sharing && body.inGame;
  const prev = await prisma.desktopPresence.findUnique({ where: { discordId } });
  if (
    prev &&
    prev.sharing === body.sharing &&
    prev.inGame === inGame &&
    now.getTime() - prev.lastSeen.getTime() < PRESENCE_MIN_WRITE_MS
  ) {
    return { me: meOf(prev), written: false };
  }
  // Still the same stretch in game only while the last heartbeat is fresh.
  const since = inGame ? (prev && presenceLive(prev, now) && prev.since ? prev.since : now) : null;
  const data = { sharing: body.sharing, inGame, since, lastSeen: now, deviceId };
  const row = await prisma.desktopPresence.upsert({
    where: { discordId },
    create: { discordId, ...data },
    update: data,
  });
  if (Math.random() < 0.05)
    await prisma.desktopPresence.deleteMany({
      where: { lastSeen: { lt: new Date(now.getTime() - PRESENCE_KEEP_MS) } },
    });
  return { me: meOf(row), written: true };
}

// ── Discord roles (v1.73.0) ───────────────────────────────────────────────────

/** A server's role list for /roles, kept 5 minutes (names change rarely). */
const ROLE_LIST_TTL_MS = 5 * 60_000;

/**
 * The person's Discord roles in each of their ASOP servers (the servers /me
 * lists), so the app can map its features to org roles. Worked out when asked,
 * never stored. A server whose member record or role list Discord can't give
 * right now is left out and `serversUnavailable` is set: roles are never guessed.
 */
export async function desktopRolesFor(req: Request, now = new Date()): Promise<DesktopRolesDto> {
  const me = req.desktop!.discordId;
  const access = await serverAccess(req);
  let unavailable = access.unavailable;
  const servers: DesktopServerRolesDto[] = [];
  for (const s of access.servers) {
    const member = await getGuildMember(s.guildId, me);
    if (member.status === 'unavailable') {
      unavailable = true;
      continue;
    }
    if (member.status === 'not-member') {
      servers.push({ guildId: s.guildId, roles: [] });
      continue;
    }
    const list = await cachedDiscordGet<{ id: string; name: string; position: number }[]>(
      `desktop-roles:${s.guildId}`,
      `/guilds/${s.guildId}/roles`,
      `roles:${s.guildId}`,
      ROLE_LIST_TTL_MS,
    );
    if (!list.ok) {
      unavailable = true;
      continue;
    }
    servers.push({ guildId: s.guildId, roles: memberRoleList(s.guildId, member.member.roles, list.data) });
  }
  return { serverNow: now.toISOString(), servers, serversUnavailable: unavailable };
}

// ── Org notices for the game (v1.77.0) ───────────────────────────────────────

/**
 * The main-menu notice and hangout of each server where the person is a viewer
 * and one is set (docs/features/desktop/org-notices.md). A notice past its end
 * is left out; servers with nothing set are left out.
 */
export async function desktopOrgNoticesFor(req: Request, now = new Date()): Promise<DesktopOrgNoticesDto> {
  const access = await serverAccess(req);
  const visible = access.servers.filter(canView);
  const rows = visible.length
    ? await prisma.guildSettings.findMany({
        where: { guildId: { in: visible.map((s) => s.internalId) } },
        select: { guildId: true, gameNotice: true, gameNoticeUntil: true, gameHangout: true },
      })
    : [];
  const byId = new Map(rows.map((r) => [r.guildId, r]));
  const servers: DesktopOrgNoticeDto[] = [];
  for (const s of visible) {
    const r = byId.get(s.internalId);
    if (!r) continue;
    const live = !!r.gameNotice && gameNoticeLive(r.gameNoticeUntil, now);
    if (!live && !r.gameHangout) continue;
    servers.push({
      guildId: s.guildId,
      tag: s.tag,
      name: s.name,
      notice: live ? r.gameNotice : null,
      noticeUntil: live ? (r.gameNoticeUntil?.toISOString() ?? null) : null,
      hangout: r.gameHangout ?? null,
    });
  }
  return { serverNow: now.toISOString(), servers, serversUnavailable: access.unavailable };
}
