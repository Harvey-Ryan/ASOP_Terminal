// Overlay Jobs tab (GET /api/desktop/jobs, GET /api/me/glance/jobs): open
// jobs I can take, the jobs I posted and the jobs I'm crew on. Worked out when
// asked, nothing stored. Access is the website's own rule (routes/jobs.ts):
// per server, assertEventViewer and the Job Board switched on, and a job only
// through a server it is visible to (jobVisibleTo). One row per job, seen
// through one of the reader's servers (its own server first).
// myJobRows() is also the website's GET /:guildId/jobs?view=mine.

import type { Request } from 'express';
import type { Prisma } from '@prisma/client';
import {
  TAB_JOBS_CLOSED_DAYS,
  TAB_MY_JOBS_MAX,
  TAB_OPEN_JOBS_MAX,
  jobTakeProblem,
  jobVisibleTo,
  serverLabel,
  type DesktopJobRowDto,
  type DesktopJobsTabDto,
} from '@dem/shared';
import { prisma } from '../prisma.js';
import { canView, serverAccess, type ServerAccess } from '../desktopHome.js';

const DAY_MS = 24 * 60 * 60_000;
const WEB_URL = () => process.env.WEB_URL ?? 'http://localhost:5173';

export const withCrew = { crew: { orderBy: { id: 'asc' } } } as const;
export type JobWithCrew = Prisma.JobGetPayload<{ include: typeof withCrew }>;

/** Jobs this person posted or is crew on, newest first (the website's "My jobs"). */
export function myJobRows(discordId: string): Promise<JobWithCrew[]> {
  return prisma.job.findMany({
    where: { OR: [{ posterId: discordId }, { crew: { some: { userId: discordId } } }] },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: withCrew,
  });
}

/** OPEN past its expiry reads as EXPIRED (routes/jobs.ts toDtos). */
const statusOf = (j: { status: string; expiresAt: Date }, now: Date) =>
  (j.status === 'OPEN' && j.expiresAt < now ? 'EXPIRED' : j.status) as DesktopJobRowDto['status'];

/** Discord ids of the servers allied with each of these (accepted links). */
async function alliesOf(discordGuildIds: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map(discordGuildIds.map((g) => [g, new Set<string>()]));
  if (!discordGuildIds.length) return out;
  const guilds = await prisma.guild.findMany({
    where: { guildId: { in: discordGuildIds } },
    select: { id: true, guildId: true },
  });
  const byInternal = new Map(guilds.map((g) => [g.id, g.guildId]));
  const links = await prisma.guildAlly.findMany({
    where: {
      status: 'ACCEPTED',
      OR: [{ guildAId: { in: [...byInternal.keys()] } }, { guildBId: { in: [...byInternal.keys()] } }],
    },
    select: { guildAId: true, guildBId: true },
  });
  const otherIds = new Set(links.flatMap((l) => [l.guildAId, l.guildBId]));
  const others = await prisma.guild.findMany({
    where: { id: { in: [...otherIds] } },
    select: { id: true, guildId: true },
  });
  const discordOf = new Map(others.map((g) => [g.id, g.guildId]));
  for (const l of links) {
    const a = discordOf.get(l.guildAId);
    const b = discordOf.get(l.guildBId);
    if (!a || !b) continue;
    out.get(a)?.add(b);
    out.get(b)?.add(a);
  }
  return out;
}

/** One job as a tab row, seen through `via` (a server of the reader's whose board shows it). */
export function toJobRow(
  j: JobWithCrew,
  via: { guildId: string; tag: string },
  discordId: string,
  withCrewNames: boolean,
  now: Date,
): DesktopJobRowDto {
  const mine = j.posterId === discordId ? 'poster' : j.crew.some((c) => c.userId === discordId) ? 'crew' : 'none';
  const status = statusOf(j, now);
  return {
    id: j.id,
    guildId: via.guildId,
    guildTag: via.tag,
    kind: j.kind as DesktopJobRowDto['kind'],
    title: j.title,
    reward: j.reward,
    location: j.location,
    whenText: j.whenText,
    slots: j.slots,
    taken: j.crew.length,
    poster: { discordId: j.posterId, username: j.posterName },
    status,
    expiresAt: j.expiresAt.toISOString(),
    createdAt: j.createdAt.toISOString(),
    crew: withCrewNames ? j.crew.map((c) => ({ discordId: c.userId, username: c.username })) : [],
    mine,
    canTake: jobTakeProblem({ ...j, status }, j.crew, discordId) === null,
    webUrl: `${WEB_URL()}/dashboard/servers/${via.guildId}/jobs`,
  };
}

/**
 * The row a desktop write answers with (take/leave): the job as the tab shows
 * it through the server in the request, crew names when the reader is on it
 * or posted it (as in the tab's Posted and Crewing lists).
 */
export async function desktopJobRow(
  jobId: string,
  guildId: string,
  discordId: string,
  now = new Date(),
): Promise<DesktopJobRowDto | null> {
  const [j, g] = await Promise.all([
    prisma.job.findUnique({ where: { id: jobId }, include: withCrew }),
    prisma.guild.findUnique({
      where: { guildId },
      select: { name: true, settings: { select: { allianceTag: true } } },
    }),
  ]);
  if (!j) return null;
  const mine = j.posterId === discordId || j.crew.some((c) => c.userId === discordId);
  return toJobRow(j, { guildId, tag: serverLabel(g?.settings?.allianceTag, g?.name) }, discordId, mine, now);
}

export async function desktopJobsTab(req: Request, discordId: string, now = new Date()): Promise<DesktopJobsTabDto> {
  const { servers, unavailable } = await serverAccess(req);
  // The website's board: a viewer of the server, with the Job Board on there
  const boards = servers.filter((s) => canView(s) && s.modules.jobs);
  const base = {
    serverNow: now.toISOString(),
    serversUnavailable: unavailable,
    hiddenGuilds: servers.length - boards.length,
  };
  if (!boards.length) return { ...base, open: [], posted: [], crewing: [] };

  const boardAllies = await alliesOf(boards.map((b) => b.guildId));
  const alliedToABoard = new Set([...boardAllies.values()].flatMap((s) => [...s]));
  const [openRows, mineRows] = await Promise.all([
    prisma.job.findMany({
      where: {
        status: 'OPEN',
        expiresAt: { gt: now },
        OR: [
          { guildId: { in: boards.map((b) => b.guildId) } },
          { visibility: 'GLOBAL' },
          { visibility: 'ALLIES', guildId: { in: [...alliedToABoard] } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 200,
      include: withCrew,
    }),
    myJobRows(discordId),
  ]);
  const jobAllies = await alliesOf([...new Set([...openRows, ...mineRows].map((j) => j.guildId))]);

  /** The reader's board this job is seen through (its own server first), or undefined. */
  const seenThrough = (j: JobWithCrew): ServerAccess | undefined => {
    const allies = j.visibility === 'ALLIES' ? (jobAllies.get(j.guildId) ?? new Set<string>()) : new Set<string>();
    const ok = boards.filter((b) => jobVisibleTo(j, b.guildId, allies));
    return ok.find((b) => b.guildId === j.guildId) ?? ok[0];
  };

  const row = (j: JobWithCrew, via: ServerAccess, withCrewNames: boolean) =>
    toJobRow(j, via, discordId, withCrewNames, now);

  // Open jobs I can take: not mine, not full, newest first
  const open: DesktopJobRowDto[] = [];
  for (const j of openRows) {
    if (open.length >= TAB_OPEN_JOBS_MAX) break;
    if (jobTakeProblem(j, j.crew, discordId)) continue; // mine, already on it, or full
    const via = seenThrough(j);
    if (via) open.push(row(j, via, false));
  }

  // Posted: OPEN first (newest first), then closed in the last 7 days. Crewing: OPEN first, then the rest.
  const closedSince = now.getTime() - TAB_JOBS_CLOSED_DAYS * DAY_MS;
  const closedAt = (j: JobWithCrew) =>
    (j.closedAt ?? (statusOf(j, now) === 'EXPIRED' ? j.expiresAt : j.updatedAt)).getTime();
  const isOpen = (j: JobWithCrew) => statusOf(j, now) === 'OPEN';
  const openFirst = (rows: JobWithCrew[]) => [...rows.filter(isOpen), ...rows.filter((j) => !isOpen(j))];
  const posted: DesktopJobRowDto[] = [];
  const crewing: DesktopJobRowDto[] = [];
  for (const j of openFirst(mineRows)) {
    const via = seenThrough(j);
    if (!via) continue;
    if (j.posterId === discordId) {
      if (posted.length < TAB_MY_JOBS_MAX && (isOpen(j) || closedAt(j) >= closedSince)) posted.push(row(j, via, true));
    } else if (crewing.length < TAB_MY_JOBS_MAX) crewing.push(row(j, via, true));
  }
  return { ...base, open, posted, crewing };
}
