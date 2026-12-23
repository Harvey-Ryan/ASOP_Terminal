// Overlay Events tab (v1.68.0): the events a desktop app's person sees, worked
// out when asked. Visibility is the website's own rule (assertEventViewer and
// the Event Bot switch, per server), plus the person's own sign-ups wherever
// they are, so the tab never hides an event the "starting" banner alerts on.
// Phases and list rules are in packages/shared/src/desktop.ts.

import type { Request } from 'express';
import {
  DESKTOP_EVENTS_PAST_MS,
  eventAlertVersion,
  eventPhase,
  findRole,
  keepOnOverlay,
  roleKeyOf,
  serverLabel,
  sortOverlayEvents,
  type DesktopEventDto,
  type DesktopEventsDto,
  type EventRole,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { assertEventViewer } from './assertEventViewer.js';
import { assertModuleEnabled } from './assertModuleEnabled.js';
import { getUserGuilds } from './userGuilds.js';

const WEB_URL = () => process.env.WEB_URL ?? 'http://localhost:5173';
const DAY_MS = 24 * 60 * 60_000;

function jsonList<T>(raw: string | null | undefined): T[] {
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** The servers (Discord ids) whose events this person may see and sign up through, by the website's rule. */
async function viewableServers(req: Request): Promise<{
  viewable: Map<string, string>; // Discord id → internal Guild id
  hidden: number;
  unavailable: boolean;
}> {
  const viewable = new Map<string, string>();
  let mine: { id: string }[];
  try {
    mine = await getUserGuilds(req.desktop!.userId, 30 * 60_000);
  } catch {
    return { viewable, hidden: 0, unavailable: true };
  }
  const known = await prisma.guild.findMany({
    where: { guildId: { in: mine.map((g) => g.id) } },
    select: { id: true, guildId: true },
  });
  let hidden = 0;
  for (const g of known) {
    if (!(await assertModuleEnabled(g.guildId, 'eventBotEnabled'))) continue; // no events here at all
    if (await assertEventViewer(req, g.guildId)) viewable.set(g.guildId, g.id);
    else hidden++;
  }
  return { viewable, hidden, unavailable: false };
}

/** Whether a desktop sign-up may go through this server (the website's rule, plus the Event Bot switch). */
export async function canSignUpThrough(req: Request, guildId: string): Promise<boolean> {
  return (await assertModuleEnabled(guildId, 'eventBotEnabled')) && (await assertEventViewer(req, guildId));
}

export async function desktopEventsFor(req: Request, days: number, now = new Date()): Promise<DesktopEventsDto> {
  const me = req.desktop!.discordId;
  const { viewable, hidden, unavailable } = await viewableServers(req);
  const discordIds = [...viewable.keys()];
  const internalIds = [...viewable.values()];
  const t = now.getTime();

  const rows = await prisma.event.findMany({
    where: {
      startTime: { gte: new Date(t - DESKTOP_EVENTS_PAST_MS), lte: new Date(t + days * DAY_MS) },
      OR: [
        { guildId: { in: discordIds } },
        { guildShares: { some: { guildId: { in: internalIds }, status: 'ACCEPTED' } } },
        // Their own sign-ups, wherever they are (the banner alerts on these).
        { rsvps: { some: { userId: me } } },
        { waitlist: { some: { userId: me } } },
      ],
    },
    include: {
      rsvps: { select: { userId: true, role: true, tentative: true, guildId: true } },
      waitlist: { orderBy: { id: 'asc' }, select: { userId: true, role: true } },
      guildShares: { where: { status: 'ACCEPTED' }, select: { guild: { select: { guildId: true } } } },
      allianceGuilds: { select: { discordGuildId: true, threadId: true } },
    },
  });

  const hosts = await prisma.guild.findMany({
    where: { guildId: { in: [...new Set(rows.map((e) => e.guildId))] } },
    select: { guildId: true, name: true, settings: { select: { allianceTag: true } } },
  });
  const hostOf = new Map(hosts.map((g) => [g.guildId, g]));

  const out: DesktopEventDto[] = [];
  for (const e of rows) {
    const rsvp = e.rsvps.find((r) => r.userId === me);
    const line = e.waitlist.find((w) => w.userId === me);
    const signedUp = !!rsvp || !!line;
    const times = { startTime: e.startTime, endTime: e.endTime, status: e.status, endedAt: e.botEndedAt };
    if (!keepOnOverlay(times, now, signedUp)) continue;
    const phase = eventPhase(times, now);

    // The server it's seen in: the host if viewable, else the server they signed up from,
    // else any viewable server it's shared into, else (own sign-up only) where they signed up.
    const shared = e.guildShares.map((s) => s.guild.guildId).filter((g) => viewable.has(g));
    const seenIn = viewable.has(e.guildId)
      ? e.guildId
      : rsvp?.guildId && shared.includes(rsvp.guildId)
        ? rsvp.guildId
        : (shared[0] ?? rsvp?.guildId ?? e.guildId);
    // Every one of the person's servers it shows in on the website (the host's and its
    // accepted allies'), seen-in first, so an app filtering by server finds it in each.
    const guildIds = [seenIn, ...[e.guildId, ...shared].filter((g) => g !== seenIn && viewable.has(g))].filter(
      (g, i, all) => all.indexOf(g) === i,
    );
    const open = phase !== 'ended' && phase !== 'cancelled' && !['ENDED', 'COMPLETED', 'CANCELLED'].includes(e.status);
    const threadId =
      seenIn === e.guildId ? e.threadId : e.allianceGuilds.find((a) => a.discordGuildId === seenIn)?.threadId;

    const roles = jsonList<EventRole>(e.roles);
    const host = hostOf.get(e.guildId);
    const roleName = (key: string | null | undefined) => (key ? (findRole(roles, key)?.name ?? null) : null);
    const web = `${WEB_URL()}/dashboard/servers/${seenIn}`;

    out.push({
      id: e.id,
      name: e.name.slice(0, 120),
      hostGuildId: e.guildId,
      hostName: host?.name ?? 'Unknown server',
      hostTag: serverLabel(host?.settings?.allianceTag, host?.name),
      guildId: seenIn,
      guildIds,
      startTime: e.startTime.toISOString(),
      endTime: e.endTime?.toISOString() ?? null,
      phase,
      startVersion: eventAlertVersion(e.startTime),
      musterPoint: e.musterPoint?.slice(0, 200) || null,
      briefingSummary: e.briefingPublishedAt ? e.briefingSummary?.slice(0, 300) || null : null,
      vcNames: jsonList<unknown>(e.vcNames)
        .filter((v): v is string => typeof v === 'string')
        .slice(0, 10),
      threadUrl: threadId ? `https://discord.com/channels/${seenIn}/${threadId}` : null,
      webUrl: web,
      briefingUrl: e.briefingPublishedAt ? `${web}/events/${e.id}/briefing` : null,
      yes: e.rsvps.filter((r) => !r.tentative).length,
      maybe: e.rsvps.filter((r) => r.tentative).length,
      slots: roles.length ? roles.reduce((n, r) => n + (r.count || 0), 0) : null,
      roles: roles.map((r) => {
        const key = roleKeyOf(r);
        return {
          key,
          name: r.name,
          count: r.count,
          taken: e.rsvps.filter((x) => x.role === key).length,
          waiting: e.waitlist.filter((w) => w.role === key).length,
          forMe: !r.guildId || r.guildId === seenIn,
        };
      }),
      mine: {
        status: !rsvp ? 'none' : rsvp.tentative ? 'maybe' : 'yes',
        role: rsvp?.role ?? null,
        roleName: roleName(rsvp?.role),
        waitlistRole: line?.role ?? null,
        waitlistRoleName: roleName(line?.role),
        waitlistPlace: line
          ? e.waitlist.filter((w) => w.role === line.role).findIndex((w) => w.userId === me) + 1
          : null,
      },
      // The same checks the website's sign-up runs: a viewable server the event is in.
      canChange: open && viewable.has(seenIn) && (seenIn === e.guildId || shared.includes(seenIn)),
    });
  }

  const { events, more } = sortOverlayEvents(out);
  return { serverNow: now.toISOString(), events, more, hiddenServers: hidden, serversUnavailable: unavailable };
}
