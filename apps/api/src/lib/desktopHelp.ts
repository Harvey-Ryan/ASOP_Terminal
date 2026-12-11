// Help calls (v1.74.0): a player in trouble asks org mates for help from the
// desktop app; mates see the call and say they're on their way
// (docs/features/desktop/help-calls.md). Rules in packages/shared/src/desktopHelp.ts.
//
// - Who sees a call: people who are viewers in a server the caller is in
//   (Discord's member list, like presence), plus anyone already on their way.
// - One open call per person (advisory lock); a second press updates it.
// - The in-game name, game server and live readings are kept only while the
//   call is open: closing (cancel or the 30-minute timeout) wipes them.
// - Live readings and the game server are written without a live notice, so a
//   caller's app sending them doesn't make every helper's app refetch.

import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import {
  HELP_CALL_MS,
  HELP_CLOSED_SHOW_MS,
  HELP_KEEP_MS,
  HELP_LIMITS,
  createHelpLimiter,
  helpCallListed,
  helpCallOpen,
  helpKind,
  type DesktopHelpCallDto,
  type DesktopHelpDto,
  type DesktopHelpOpenDto,
  type HelpBody,
  type HelpVitals,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { canView, serverAccess, type ServerAccess } from './desktopHome.js';
import { getGuildMemberList } from './discordRest.js';

const limits = createHelpLimiter();
/** For tests: forget the rate limits. */
export function resetHelpLimits(): void {
  limits.reset();
}

/** A refusal the route turns into an answer. */
export class HelpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

type CallRow = Prisma.HelpCallGetPayload<{ include: { onIt: true } }>;

/** What closing a call wipes (kept only while it's open). */
const WIPED = { handle: null, shard: null, vitals: Prisma.DbNull, vitalsAt: null } as const;

/** Closes calls past HELP_CALL_MS. Cheap when there are none (one count). */
async function closeTimedOut(now: Date): Promise<void> {
  const where = { closedAt: null, openedAt: { lt: new Date(now.getTime() - HELP_CALL_MS) } };
  if (!(await prisma.helpCall.count({ where }))) return;
  await prisma.helpCall.updateMany({ where, data: { closedAt: now, closedWhy: 'timeout', ...WIPED } });
}

/** Deletes calls closed more than HELP_KEEP_MS ago, now and then on a write. */
async function maybePrune(now: Date): Promise<void> {
  if (Math.random() < 0.05)
    await prisma.helpCall.deleteMany({ where: { closedAt: { lt: new Date(now.getTime() - HELP_KEEP_MS) } } });
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

function toDto(r: CallRow, reader: string, guildTags: string[], now: Date): DesktopHelpCallDto {
  const open = helpCallOpen(r, now);
  return {
    id: r.id,
    discordId: r.discordId,
    username: r.username,
    kind: helpKind(r.kind),
    system: r.system,
    place: r.place,
    ship: r.ship,
    seenAt: iso(r.seenAt),
    handle: open ? r.handle : null,
    shard: open ? r.shard : null,
    vitals: open ? ((r.vitals as HelpVitals | null) ?? null) : null,
    vitalsAt: open ? iso(r.vitalsAt) : null,
    openedAt: r.openedAt.toISOString(),
    expiresAt: new Date(r.openedAt.getTime() + HELP_CALL_MS).toISOString(),
    closedAt: iso(r.closedAt) ?? (open ? null : new Date(r.openedAt.getTime() + HELP_CALL_MS).toISOString()),
    closedWhy: r.closedWhy ?? (open ? null : 'timeout'),
    onIt: [...r.onIt]
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .map((o) => ({ discordId: o.discordId, username: o.username, at: o.at.toISOString() })),
    mine: r.discordId === reader,
    imOnIt: r.onIt.some((o) => o.discordId === reader),
    guildTags,
  };
}

/**
 * Which of `callers` are in the reader's visible servers, with the tags of
 * those servers and their name there. `missing` counts servers whose member
 * list Discord couldn't give.
 */
async function callersInServers(visible: ServerAccess[], callers: Set<string>) {
  const found = new Map<string, { name: string; tags: string[] }>();
  let missing = 0;
  if (!callers.size) return { found, missing };
  for (const s of visible) {
    const members = await getGuildMemberList(s.guildId);
    if (!members) {
      missing++;
      continue;
    }
    for (const id of callers) {
      if (!members.has(id)) continue;
      const f = found.get(id) ?? { name: members.get(id)!, tags: [] };
      f.tags.push(s.tag);
      found.set(id, f);
    }
  }
  return { found, missing };
}

/** GET /desktop/help: the reader's own call and the calls they can see. */
export async function desktopHelpFor(req: Request, now = new Date()): Promise<DesktopHelpDto> {
  await closeTimedOut(now);
  const reader = req.desktop!.discordId;
  const access = await serverAccess(req);
  const visible = access.servers.filter(canView);
  const rows = (
    await prisma.helpCall.findMany({
      where: { OR: [{ closedAt: null }, { closedAt: { gt: new Date(now.getTime() - HELP_CLOSED_SHOW_MS) } }] },
      include: { onIt: true },
      orderBy: { openedAt: 'asc' },
    })
  ).filter((r) => helpCallListed(r, now));

  const others = new Set(rows.filter((r) => r.discordId !== reader).map((r) => r.discordId));
  const { found, missing } = await callersInServers(visible, others);

  const calls: DesktopHelpCallDto[] = [];
  for (const r of rows) {
    const mine = r.discordId === reader;
    const onIt = r.onIt.some((o) => o.discordId === reader);
    const f = found.get(r.discordId);
    if (!mine && !onIt && !f) continue;
    const dto = toDto(r, reader, f?.tags ?? [], now);
    if (f) dto.username = f.name;
    calls.push(dto);
  }
  // Open calls first, then the recently closed ones; each oldest first.
  calls.sort((a, b) => Number(!!a.closedAt) - Number(!!b.closedAt) || a.openedAt.localeCompare(b.openedAt));
  return {
    serverNow: now.toISOString(),
    mine: calls.find((c) => c.mine && !c.closedAt) ?? null,
    calls,
    hiddenGuilds: access.servers.length - visible.length,
    serversUnavailable: access.unavailable || missing > 0,
  };
}

const seenAtOf = (body: HelpBody, now: Date) =>
  body.seenMinutes == null ? null : new Date(now.getTime() - body.seenMinutes * 60_000);

/** The fields of `body` that lists show (a change sends a live notice). */
function shownFields(body: HelpBody, now: Date): Prisma.HelpCallUpdateInput {
  const data: Prisma.HelpCallUpdateInput = {};
  if (body.kind !== undefined) data.kind = body.kind;
  // A place comes with its system, ship and when it was seen, as the app's help button gives them.
  if (body.system || body.place) {
    data.system = body.system ?? '';
    data.place = body.place ?? '';
    data.ship = body.ship ?? '';
    data.seenAt = seenAtOf(body, now);
  }
  if (body.handle !== undefined) data.handle = body.handle;
  return data;
}

/** Live readings and the game server: written without a live notice (raw SQL skips the middleware). */
async function writeQuietly(tx: Prisma.TransactionClient, id: string, body: HelpBody, now: Date): Promise<void> {
  if (body.vitals !== undefined) {
    const json = body.vitals ? JSON.stringify(body.vitals) : null;
    await tx.$executeRaw`UPDATE "HelpCall" SET "vitals" = ${json}::jsonb, "vitalsAt" = ${body.vitals ? now : null} WHERE "id" = ${id}`;
  }
  if (body.shard !== undefined) await tx.$executeRaw`UPDATE "HelpCall" SET "shard" = ${body.shard} WHERE "id" = ${id}`;
}

async function openCallOf(tx: Prisma.TransactionClient, discordId: string, now: Date) {
  const r = await tx.helpCall.findFirst({ where: { discordId, closedAt: null }, orderBy: { openedAt: 'desc' } });
  return r && helpCallOpen(r, now) ? r : null;
}

const lockPerson = (tx: Prisma.TransactionClient, discordId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'help:' + discordId}))`;

async function readCall(id: string, reader: string, now: Date): Promise<DesktopHelpCallDto> {
  const r = await prisma.helpCall.findUniqueOrThrow({ where: { id }, include: { onIt: true } });
  return toDto(r, reader, [], now);
}

/** POST /desktop/help: opens the person's call, or updates the one already open ("again"). */
export async function openHelp(
  me: { discordId: string; username: string },
  body: HelpBody,
  now = new Date(),
): Promise<DesktopHelpOpenDto> {
  await closeTimedOut(now);
  const { id, again } = await prisma.$transaction(async (tx) => {
    await lockPerson(tx, me.discordId);
    const open = await openCallOf(tx, me.discordId, now);
    if (open) {
      const data = shownFields(body, now);
      if (Object.keys(data).length) await tx.helpCall.update({ where: { id: open.id }, data });
      await writeQuietly(tx, open.id, body, now);
      return { id: open.id, again: true };
    }
    if (
      !limits.allow(`open:${me.discordId}`, HELP_LIMITS.open, now.getTime()) ||
      !limits.allow(`day:${me.discordId}`, HELP_LIMITS.openDay, now.getTime())
    )
      throw new HelpError(429, 'One help call per 30 seconds (12 a day): wait a moment.', 'rate_limited');
    const row = await tx.helpCall.create({
      data: {
        discordId: me.discordId,
        username: me.username,
        kind: body.kind ?? '',
        system: body.system ?? '',
        place: body.place ?? '',
        ship: body.ship ?? '',
        seenAt: seenAtOf(body, now),
        handle: body.handle ?? null,
        openedAt: now,
      },
    });
    await writeQuietly(tx, row.id, body, now);
    return { id: row.id, again: false };
  });
  await maybePrune(now);
  return { serverNow: now.toISOString(), again, call: await readCall(id, me.discordId, now) };
}

/** PATCH /desktop/help: live updates of the person's open call. null when they have none. */
export async function updateHelp(discordId: string, body: HelpBody, now = new Date()) {
  if (!limits.allow(`update:${discordId}`, HELP_LIMITS.update, now.getTime()))
    throw new HelpError(429, 'Too many updates: slow down.', 'rate_limited');
  await closeTimedOut(now);
  const id = await prisma.$transaction(async (tx) => {
    await lockPerson(tx, discordId);
    const open = await openCallOf(tx, discordId, now);
    if (!open) return null;
    // Only what changed, so an unchanged place doesn't send a notice.
    const data = shownFields(body, now);
    for (const k of ['kind', 'system', 'place', 'ship', 'handle'] as const)
      if (k in data && data[k] === open[k]) delete data[k];
    if (!('system' in data || 'place' in data || 'ship' in data)) delete data.seenAt;
    if (Object.keys(data).length) await tx.helpCall.update({ where: { id: open.id }, data });
    await writeQuietly(tx, open.id, body, now);
    return open.id;
  });
  return id ? await readCall(id, discordId, now) : null;
}

/** DELETE /desktop/help: cancels the person's open call (wiping what only an open call keeps). */
export async function cancelHelp(discordId: string, now = new Date()): Promise<boolean> {
  await closeTimedOut(now);
  const n = await prisma.helpCall.updateMany({
    where: { discordId, closedAt: null },
    data: { closedAt: now, closedWhy: 'cancelled', ...WIPED },
  });
  return n.count > 0;
}

/** POST /desktop/help/:id/onit: the reader is on their way to someone's open call they can see. */
export async function onItHelp(req: Request, id: string, now = new Date()): Promise<DesktopHelpCallDto> {
  const me = req.desktop!;
  if (!limits.allow(`onit:${me.discordId}`, HELP_LIMITS.onIt, now.getTime()))
    throw new HelpError(429, 'Too many presses: slow down.', 'rate_limited');
  await closeTimedOut(now);
  const call = await prisma.helpCall.findUnique({ where: { id }, include: { onIt: true } });
  if (!call) throw new HelpError(404, 'That help call is gone.', 'gone');
  if (call.discordId === me.discordId) throw new HelpError(400, "That's your own help call.", 'bad_request');
  if (!helpCallOpen(call, now)) throw new HelpError(409, 'That help call has closed.', 'gone');
  if (!call.onIt.some((o) => o.discordId === me.discordId)) {
    const visible = (await serverAccess(req)).servers.filter(canView);
    const { found } = await callersInServers(visible, new Set([call.discordId]));
    // Same answer as a call that doesn't exist: never confirm a call to someone who can't see it.
    if (!found.has(call.discordId)) throw new HelpError(404, 'That help call is gone.', 'gone');
    await prisma.helpOnIt.upsert({
      where: { helpCallId_discordId: { helpCallId: id, discordId: me.discordId } },
      create: { helpCallId: id, discordId: me.discordId, username: me.username, at: now },
      update: {},
    });
  }
  return await readCall(id, me.discordId, now);
}
