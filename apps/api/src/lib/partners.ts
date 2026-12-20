// Partner API (v1.80.0), database side: which events a partner sees, the
// event and roster answers, partner sign-ups, sharing events with partners and
// proposals. Rules and shapes: packages/shared/src/partner.ts; design:
// docs/features/partners/partner-api.md.

import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  PARTNER_PROPOSALS_OPEN_MAX,
  findRole,
  partnerEventStatus,
  partnerSignupStatus,
  partnerSignupsOpen,
  roleKeyOf,
  roleSignupProblem,
  serverLabel,
  waitlistProblem,
  type EventRole,
  type PartnerEventDto,
  type PartnerEventStatus,
  type PartnerProposalDto,
  type PartnerRosterEntryDto,
  type ProposalInput,
  type WaitlistMove,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { announceWaitlistMoves, fillFromWaitlist, lockEvent } from './waitlist.js';
import { triggerBot } from './triggerBot.js';
import { recordPartnerChange } from './partnerChanges.js';

/** The partner side of a request: who the partner is and whose events it sees. */
export interface PartnerView {
  partner: { id: string; tag: string; discordGuildId: string | null; shareMode: 'AUTO' | 'PICK' };
  host: { discordId: string; name: string; tag: string };
}

const WEB_URL = () => process.env.WEB_URL ?? 'http://localhost:5173';

/** The events a partner may see: its host's own, all of them (AUTO, minus removed ones) or the shared ones (PICK). */
export function visibleEventWhere(v: PartnerView): Prisma.EventWhereInput {
  return v.partner.shareMode === 'AUTO'
    ? { guildId: v.host.discordId, NOT: { partnerShares: { some: { partnerId: v.partner.id, status: 'REMOVED' } } } }
    : { guildId: v.host.discordId, partnerShares: { some: { partnerId: v.partner.id, status: 'ACTIVE' } } };
}

export const PARTNER_EVENT_INCLUDE = {
  rsvps: { orderBy: { id: 'asc' } },
  waitlist: { orderBy: { id: 'asc' } },
} satisfies Prisma.EventInclude;
export type PartnerEventRow = Prisma.EventGetPayload<{ include: typeof PARTNER_EVENT_INCLUDE }>;

const jsonRoles = (raw: string): EventRole[] => {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v as EventRole[]) : [];
  } catch {
    return [];
  }
};

/** Each sign-up's status, from its row and whether it's in a line. */
function statusesOf(e: PartnerEventRow) {
  const waiting = new Map(e.waitlist.map((w) => [w.userId, w.role]));
  return e.rsvps.map((r) => ({
    r,
    waitingFor: waiting.get(r.userId) ?? null,
    status: partnerSignupStatus(r, waiting.has(r.userId)),
  }));
}

export function toPartnerEvent(e: PartnerEventRow, v: PartnerView, now: Date | number = Date.now()): PartnerEventDto {
  const roles = jsonRoles(e.roles);
  const rows = statusesOf(e);
  return {
    id: e.id,
    name: e.name,
    description: e.description,
    musterPoint: e.musterPoint,
    startTime: e.startTime.toISOString(),
    endTime: e.endTime?.toISOString() ?? null,
    status: partnerEventStatus({ ...e, endedAt: e.botEndedAt }, now),
    recurring: !!e.recurType,
    host: { name: v.host.name, tag: v.host.tag },
    roles: roles.map((role) => {
      const key = roleKeyOf(role);
      return {
        id: key,
        name: role.name,
        slots: role.count,
        filled: e.rsvps.filter((r) => r.role === key).length,
        waitlisted: e.waitlist.filter((w) => w.role === key).length,
        restricted: !!role.guildId && role.guildId !== v.partner.discordGuildId,
      };
    }),
    signups: {
      total: rows.length,
      confirmed: rows.filter((x) => x.status === 'confirmed').length,
      maybe: rows.filter((x) => x.status === 'maybe').length,
      waitlisted: rows.filter((x) => x.status === 'waitlisted').length,
    },
    briefingSummary: e.briefingPublishedAt ? e.briefingSummary : null,
    url: `${WEB_URL()}/dashboard/servers/${e.guildId}`,
    updatedAt: e.updatedAt.toISOString(),
  };
}

/** Org tags for a roster: partners by id, ASOP servers by Discord id. */
async function rosterTags(rows: { guildId: string | null; partnerId: string | null }[]) {
  const partnerIds = [...new Set(rows.map((r) => r.partnerId).filter((x): x is string => !!x))];
  const guildIds = [...new Set(rows.map((r) => r.guildId).filter((x): x is string => !!x))];
  const [partners, guilds] = await Promise.all([
    partnerIds.length
      ? prisma.partner.findMany({ where: { id: { in: partnerIds } }, select: { id: true, tag: true } })
      : Promise.resolve([]),
    guildIds.length
      ? prisma.guild.findMany({
          where: { guildId: { in: guildIds } },
          select: { guildId: true, name: true, settings: { select: { allianceTag: true } } },
        })
      : Promise.resolve([]),
  ]);
  return {
    partner: new Map(partners.map((p) => [p.id, p.tag])),
    guild: new Map(guilds.map((g) => [g.guildId, serverLabel(g.settings?.allianceTag, g.name)])),
  };
}

/** The roster as a partner sees it: everyone's name, role and org; Discord ids only for its own members. */
export async function partnerRoster(e: PartnerEventRow, v: PartnerView): Promise<PartnerRosterEntryDto[]> {
  const roles = jsonRoles(e.roles);
  const order = new Map(roles.map((r, i) => [roleKeyOf(r), i]));
  const tags = await rosterTags(e.rsvps);
  const ref = (key: string | null) => {
    if (!key) return null;
    const role = findRole(roles, key);
    return role ? { id: roleKeyOf(role), name: role.name } : null;
  };
  const rank = (x: { r: { role: string | null }; status: string }) =>
    x.status === 'maybe'
      ? roles.length + 2
      : x.r.role === null
        ? roles.length + 1
        : (order.get(x.r.role) ?? roles.length);
  return statusesOf(e)
    .sort((a, b) => rank(a) - rank(b))
    .map(({ r, waitingFor, status }) => {
      const fromHost = !r.guildId || r.guildId === e.guildId;
      const mine =
        r.partnerId === v.partner.id || (!!v.partner.discordGuildId && r.guildId === v.partner.discordGuildId);
      const tag = r.partnerId
        ? (tags.partner.get(r.partnerId) ?? '?')
        : fromHost
          ? v.host.tag
          : (tags.guild.get(r.guildId!) ?? (r.guildId === v.partner.discordGuildId ? v.partner.tag : '?'));
      return {
        displayName: r.username,
        role: ref(r.role),
        status,
        waitingFor: ref(waitingFor),
        org: { tag },
        source: r.partnerId ? 'partner' : fromHost ? 'host' : 'ally',
        mine,
        ...(mine ? { discordId: r.userId } : {}),
        updatedAt: r.updatedAt.toISOString(),
      } satisfies PartnerRosterEntryDto;
    });
}

// ── Listing ──────────────────────────────────────────────────────────────────

const ASOP_STATUSES: Record<PartnerEventStatus, Prisma.EventWhereInput> = {
  scheduled: { status: { in: ['PENDING', 'ACTIVE'] } },
  live: { status: { in: ['PENDING', 'ACTIVE'] } },
  ended: { status: { in: ['PENDING', 'ACTIVE', 'ENDED', 'COMPLETED'] } },
  cancelled: { status: 'CANCELLED' },
};

export interface PartnerEventQuery {
  from?: Date;
  to?: Date;
  status?: PartnerEventStatus;
  updatedSince?: Date;
  cursor?: { startTime: Date; id: string };
  limit: number;
}

/** A page of the events a partner sees, by start time. `next` is the last row's position when there may be more. */
export async function listPartnerEvents(
  v: PartnerView,
  q: PartnerEventQuery,
  now = Date.now(),
): Promise<{ events: PartnerEventDto[]; next: { startTime: Date; id: string } | null }> {
  const and: Prisma.EventWhereInput[] = [visibleEventWhere(v)];
  const from = q.from ?? (q.updatedSince ? undefined : new Date(now - 86_400_000));
  if (from) and.push({ startTime: { gte: from } });
  if (q.to) and.push({ startTime: { lte: q.to } });
  if (q.status) and.push(ASOP_STATUSES[q.status]);
  if (q.updatedSince) {
    const since = q.updatedSince;
    and.push({
      OR: [
        { updatedAt: { gte: since } },
        { rsvps: { some: { updatedAt: { gte: since } } } },
        { waitlist: { some: { createdAt: { gte: since } } } },
        { partnerShares: { some: { partnerId: v.partner.id, updatedAt: { gte: since } } } },
      ],
    });
  }
  if (q.cursor) {
    const c = q.cursor;
    and.push({ OR: [{ startTime: { gt: c.startTime } }, { startTime: c.startTime, id: { gt: c.id } }] });
  }
  const rows = await prisma.event.findMany({
    where: { AND: and },
    orderBy: [{ startTime: 'asc' }, { id: 'asc' }],
    take: q.limit,
    include: PARTNER_EVENT_INCLUDE,
  });
  const last = rows[rows.length - 1];
  return {
    // The database filter is broad for times (an event "live" by its status may be over by the clock): the status here is the answer's.
    events: rows.map((e) => toPartnerEvent(e, v, now)).filter((e) => !q.status || e.status === q.status),
    next: rows.length === q.limit && last ? { startTime: last.startTime, id: last.id } : null,
  };
}

export async function findPartnerEvent(v: PartnerView, eventId: string): Promise<PartnerEventRow | null> {
  return prisma.event.findFirst({
    where: { AND: [{ id: eventId }, visibleEventWhere(v)] },
    include: PARTNER_EVENT_INCLUDE,
  });
}

// ── Sign-ups ─────────────────────────────────────────────────────────────────

export type SignupRefusal =
  | { status: 404; code: 'not_found'; error: string }
  | { status: 409; code: 'signups_closed' | 'already_signed_up'; error: string }
  | { status: 403; code: 'not_your_signup' | 'role_restricted'; error: string }
  | { status: 400; code: 'unknown_role' | 'bad_request'; error: string }
  | { status: 404; code: 'not_signed_up'; error: string };

/** The server id a partner signs up "from": its own Discord server, else a stand-in that matches no server's roles. */
const viewingGuildOf = (v: PartnerView) => v.partner.discordGuildId ?? `partner:${v.partner.id}`;

const refusal = <T extends SignupRefusal>(r: T) => ({ ok: false as const, refusal: r });

/**
 * Signs someone up through a partner, or changes their sign-up. Same rules as
 * the website and the Discord buttons: role limits and per-server roles checked
 * with the event row held, maybes take no slot, a full role puts them in line.
 * A person already on the roster from anywhere else is refused: a partner only
 * changes sign-ups it made.
 */
export async function partnerSignup(
  v: PartnerView,
  eventId: string,
  discordId: string,
  body: { displayName?: unknown; roleId?: unknown; tentative?: unknown },
): Promise<{ ok: true; created: boolean; entry: PartnerRosterEntryDto } | { ok: false; refusal: SignupRefusal }> {
  const roleId = body.roleId === undefined || body.roleId === null ? null : body.roleId;
  if (roleId !== null && (typeof roleId !== 'string' || !roleId || roleId.length > 100))
    return refusal({ status: 400, code: 'bad_request', error: 'roleId must be a role id from the event, or null' });
  if (body.tentative !== undefined && typeof body.tentative !== 'boolean')
    return refusal({ status: 400, code: 'bad_request', error: 'tentative must be true or false' });
  // Shown on the roster in Discord: no control characters, and @everyone / @here can't be spelled out.
  const name =
    typeof body.displayName === 'string'
      ? body.displayName
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .replace(/@(everyone|here)\b/gi, '$1')
          .trim()
      : undefined;
  if (body.displayName !== undefined && (!name || name.length > 64))
    return refusal({ status: 400, code: 'bad_request', error: 'displayName must be 1 to 64 characters' });
  const tentative = roleId === null && body.tentative === true;
  if (roleId !== null && body.tentative === true)
    return refusal({ status: 400, code: 'bad_request', error: 'A maybe has no role: send roleId null with tentative' });

  const event = await prisma.event.findFirst({
    where: { AND: [{ id: eventId }, visibleEventWhere(v)] },
    select: { id: true },
  });
  if (!event) return refusal({ status: 404, code: 'not_found', error: 'No such event shared with this partner' });

  const viewing = viewingGuildOf(v);
  type Done = { created: boolean; moves: WaitlistMove[] } | { refusal: SignupRefusal };
  const done: Done = await prisma.$transaction(async (tx) => {
    const locked = await lockEvent(tx, eventId);
    if (!locked || !partnerSignupsOpen(locked.status))
      return { refusal: { status: 409, code: 'signups_closed', error: 'Sign-ups for this event are closed' } as const };
    const existing = await tx.eventRsvp.findUnique({ where: { eventId_userId: { eventId, userId: discordId } } });
    if (existing && existing.partnerId !== v.partner.id)
      return {
        refusal: {
          status: 409,
          code: 'already_signed_up',
          error: 'That person is already signed up from somewhere else; only they or that org can change it',
        } as const,
      };
    if (!existing && !name)
      return {
        refusal: { status: 400, code: 'bad_request', error: 'displayName is required for a new sign-up' } as const,
      };
    const username = name ?? existing!.username;
    const roles = JSON.parse(locked.roles) as EventRole[];
    const rsvps = await tx.eventRsvp.findMany({ where: { eventId }, select: { userId: true, role: true } });

    let role: string | null = null;
    let waitFor: string | null = null;
    if (roleId !== null) {
      const why = roleSignupProblem(roles, rsvps, roleId, discordId, viewing);
      if (why === 'unknown')
        return {
          refusal: { status: 400, code: 'unknown_role', error: 'That role is no longer on this event' } as const,
        };
      if (why === 'other-server')
        return {
          refusal: {
            status: 403,
            code: 'role_restricted',
            error: 'That role is only for members of another server',
          } as const,
        };
      const key = roleKeyOf(findRole(roles, roleId)!);
      if (why === 'full') {
        // In line for it, keeping whatever role they hold now (a newcomer waits Unassigned).
        if (waitlistProblem(roles, rsvps, roleId, discordId, viewing) === null) waitFor = key;
        role = existing?.role ?? null;
      } else role = key;
    }

    await tx.eventRsvp.upsert({
      where: { eventId_userId: { eventId, userId: discordId } },
      create: {
        eventId,
        userId: discordId,
        username,
        role,
        tentative,
        guildId: v.partner.discordGuildId,
        partnerId: v.partner.id,
      },
      update: { username, role, tentative },
    });
    const line = await tx.eventWaitlist.findUnique({ where: { eventId_userId: { eventId, userId: discordId } } });
    if (waitFor) {
      if (line?.role !== waitFor) {
        if (line) await tx.eventWaitlist.delete({ where: { id: line.id } });
        await tx.eventWaitlist.create({
          data: { eventId, userId: discordId, role: waitFor, guildId: viewing, partnerId: v.partner.id },
        });
      }
    } else if (line) {
      // A new choice that isn't "wait for a full role" leaves the line (as picking a role on the website does).
      await tx.eventWaitlist.delete({ where: { id: line.id } });
    }
    return { created: !existing, moves: await fillFromWaitlist(tx, eventId, locked) };
  });
  if ('refusal' in done) return { ok: false, refusal: done.refusal };

  announceWaitlistMoves(eventId, done.moves);
  triggerBot(`/trigger/rsvp/${eventId}`);
  const row = await findPartnerEvent(v, eventId);
  const entry = row ? (await partnerRoster(row, v)).find((x) => x.discordId === discordId) : undefined;
  return { ok: true, created: done.created, entry: entry! };
}

/** Takes off a sign-up this partner made (and its place in line); the line moves up. */
export async function partnerSignupDelete(
  v: PartnerView,
  eventId: string,
  discordId: string,
): Promise<{ ok: true } | { ok: false; refusal: SignupRefusal }> {
  const event = await prisma.event.findFirst({
    where: { AND: [{ id: eventId }, visibleEventWhere(v)] },
    select: { id: true },
  });
  if (!event) return refusal({ status: 404, code: 'not_found', error: 'No such event shared with this partner' });
  const done = await prisma.$transaction(async (tx) => {
    const locked = await lockEvent(tx, eventId);
    if (!locked || !partnerSignupsOpen(locked.status))
      return { refusal: { status: 409, code: 'signups_closed', error: 'Sign-ups for this event are closed' } as const };
    const existing = await tx.eventRsvp.findUnique({ where: { eventId_userId: { eventId, userId: discordId } } });
    if (!existing)
      return { refusal: { status: 404, code: 'not_signed_up', error: "That person isn't signed up" } as const };
    if (existing.partnerId !== v.partner.id)
      return {
        refusal: {
          status: 403,
          code: 'not_your_signup',
          error: 'Only the org that made a sign-up can remove it',
        } as const,
      };
    await tx.eventWaitlist.deleteMany({ where: { eventId, userId: discordId } });
    await tx.eventRsvp.delete({ where: { id: existing.id } });
    return { moves: await fillFromWaitlist(tx, eventId, locked) };
  });
  if ('refusal' in done) return { ok: false, refusal: done.refusal! };
  announceWaitlistMoves(eventId, done.moves);
  triggerBot(`/trigger/rsvp/${eventId}`);
  return { ok: true };
}

// ── Sharing (host side) ──────────────────────────────────────────────────────

/** Before start: still pending, start ahead (the ally rule, shareEndDecision). */
const notStarted = (e: { status: string; startTime: Date }) =>
  e.status === 'PENDING' && e.startTime.getTime() > Date.now();

export type ShareRefusal = { status: 404 | 409; error: string };

/** Shares one of the host's open events with a partner (PICK), or undoes a removal (AUTO). */
export async function sharePartnerEvent(
  partnerId: string,
  hostDiscordId: string,
  eventId: string,
  byDiscordId: string,
): Promise<{ ok: true; changed: boolean } | { ok: false; refusal: ShareRefusal }> {
  const event = await prisma.event.findFirst({
    where: { id: eventId, guildId: hostDiscordId },
    select: { id: true, status: true },
  });
  if (!event) return { ok: false, refusal: { status: 404, error: 'Event not found' } };
  if (!partnerSignupsOpen(event.status))
    return { ok: false, refusal: { status: 409, error: 'Only open events can be shared' } };
  const before = await prisma.partnerEventShare.findUnique({ where: { eventId_partnerId: { eventId, partnerId } } });
  if (before?.status === 'ACTIVE') return { ok: true, changed: false };
  await prisma.partnerEventShare.upsert({
    where: { eventId_partnerId: { eventId, partnerId } },
    create: { eventId, partnerId, status: 'ACTIVE', changedById: byDiscordId },
    update: { status: 'ACTIVE', changedById: byDiscordId },
  });
  await recordPartnerChange(prisma, [partnerId], 'event.shared', { eventId });
  return { ok: true, changed: true };
}

/**
 * Takes an event from a partner before it starts: its sign-ups made through the
 * partner come off (the line moves up), and the partner is told (event.unshared).
 * The REMOVED row also keeps it off in AUTO mode and carries over to the series' next occurrence.
 */
export async function unsharePartnerEvent(
  partner: { id: string; shareMode: 'AUTO' | 'PICK' },
  hostDiscordId: string,
  eventId: string,
  byDiscordId: string,
): Promise<{ ok: true; removedSignups: number } | { ok: false; refusal: ShareRefusal }> {
  const event = await prisma.event.findFirst({
    where: { id: eventId, guildId: hostDiscordId },
    select: { id: true, status: true, startTime: true, partnerShares: { where: { partnerId: partner.id } } },
  });
  if (!event) return { ok: false, refusal: { status: 404, error: 'Event not found' } };
  const share = event.partnerShares[0];
  const seen = partner.shareMode === 'AUTO' ? share?.status !== 'REMOVED' : share?.status === 'ACTIVE';
  if (!seen) return { ok: false, refusal: { status: 404, error: "This event isn't shared with that partner" } };
  if (!notStarted(event))
    return { ok: false, refusal: { status: 409, error: 'An event can only be taken back before it starts' } };

  const { moves, removed } = await prisma.$transaction(async (tx) => {
    const locked = await lockEvent(tx, eventId);
    await tx.partnerEventShare.upsert({
      where: { eventId_partnerId: { eventId, partnerId: partner.id } },
      create: { eventId, partnerId: partner.id, status: 'REMOVED', changedById: byDiscordId },
      update: { status: 'REMOVED', changedById: byDiscordId },
    });
    const mine = await tx.eventRsvp.findMany({ where: { eventId, partnerId: partner.id }, select: { userId: true } });
    const ids = mine.map((r) => r.userId);
    if (ids.length) {
      await tx.eventWaitlist.deleteMany({ where: { eventId, userId: { in: ids } } });
      await tx.eventRsvp.deleteMany({ where: { eventId, userId: { in: ids } } });
    }
    return { moves: locked ? await fillFromWaitlist(tx, eventId, locked) : [], removed: ids.length };
  });
  await recordPartnerChange(prisma, [partner.id], 'event.unshared', { eventId });
  announceWaitlistMoves(eventId, moves);
  if (removed) triggerBot(`/trigger/rsvp/${eventId}`);
  return { ok: true, removedSignups: removed };
}

/** Before a partner is deleted: its sign-ups on open events come off, and the lines move up. */
export async function removePartnerSignups(partnerId: string): Promise<number> {
  const rows = await prisma.eventRsvp.findMany({
    where: { partnerId, event: { status: { in: ['PENDING', 'ACTIVE'] } } },
    select: { eventId: true },
    distinct: ['eventId'],
  });
  let count = 0;
  for (const { eventId } of rows) {
    const moves = await prisma.$transaction(async (tx) => {
      const locked = await lockEvent(tx, eventId);
      const ids = (await tx.eventRsvp.findMany({ where: { eventId, partnerId }, select: { userId: true } })).map(
        (r) => r.userId,
      );
      count += ids.length;
      await tx.eventWaitlist.deleteMany({ where: { eventId, userId: { in: ids } } });
      await tx.eventRsvp.deleteMany({ where: { eventId, userId: { in: ids } } });
      return locked ? fillFromWaitlist(tx, eventId, locked) : [];
    });
    announceWaitlistMoves(eventId, moves);
    triggerBot(`/trigger/rsvp/${eventId}`);
  }
  return count;
}

// ── Proposals ────────────────────────────────────────────────────────────────

type ProposalRow = Prisma.PartnerProposalGetPayload<object>;

export function toProposalDto(p: ProposalRow): PartnerProposalDto {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    musterPoint: p.musterPoint,
    startTime: p.startTime.toISOString(),
    endTime: p.endTime?.toISOString() ?? null,
    roles: JSON.parse(p.roles) as { name: string; count: number }[],
    note: p.note,
    status: p.status.toLowerCase() as PartnerProposalDto['status'],
    eventId: p.eventId,
    reason: p.reason,
    createdAt: p.createdAt.toISOString(),
    reviewedAt: p.reviewedAt?.toISOString() ?? null,
  };
}

export async function createProposal(
  partnerId: string,
  input: ProposalInput,
): Promise<{ ok: true; proposal: PartnerProposalDto } | { ok: false; error: string }> {
  const open = await prisma.partnerProposal.count({ where: { partnerId, status: 'PENDING' } });
  if (open >= PARTNER_PROPOSALS_OPEN_MAX)
    return { ok: false, error: `At most ${PARTNER_PROPOSALS_OPEN_MAX} proposals can wait for an answer at once` };
  const row = await prisma.partnerProposal.create({
    data: {
      partnerId,
      name: input.name,
      description: input.description,
      musterPoint: input.musterPoint,
      startTime: input.startTime,
      endTime: input.endTime,
      roles: JSON.stringify(input.roles),
      note: input.note,
    },
  });
  return { ok: true, proposal: toProposalDto(row) };
}

/**
 * An officer's answer to a proposal. Approving makes the event in the host
 * server (as the officer, PENDING, so the bot posts it like any new event) and
 * shares it with the partner; `changes` lets the officer adjust it first.
 */
export async function reviewProposal(
  hostDiscordId: string,
  proposalId: string,
  byDiscordId: string,
  answer: { approve: true; changes?: Partial<ProposalInput> } | { approve: false; reason: string | null },
): Promise<{ ok: true; proposal: PartnerProposalDto } | { ok: false; status: 404 | 409; error: string }> {
  const p = await prisma.partnerProposal.findFirst({
    where: { id: proposalId, partner: { hostGuild: { guildId: hostDiscordId } } },
  });
  if (!p) return { ok: false, status: 404, error: 'Proposal not found' };
  if (p.status !== 'PENDING') return { ok: false, status: 409, error: 'This proposal was already answered' };

  if (!answer.approve) {
    const claimed = await prisma.partnerProposal.updateMany({
      where: { id: p.id, status: 'PENDING' },
      data: { status: 'REJECTED', reason: answer.reason, reviewedById: byDiscordId, reviewedAt: new Date() },
    });
    if (!claimed.count) return { ok: false, status: 409, error: 'This proposal was already answered' };
    await recordPartnerChange(prisma, [p.partnerId], 'proposal.reviewed', { proposalId: p.id });
    return {
      ok: true,
      proposal: toProposalDto(await prisma.partnerProposal.findUniqueOrThrow({ where: { id: p.id } })),
    };
  }

  const c = answer.changes ?? {};
  const startTime = c.startTime ?? p.startTime;
  if (startTime.getTime() <= Date.now()) return { ok: false, status: 409, error: 'The proposed start time has passed' };
  const roles = (c.roles ?? (JSON.parse(p.roles) as { name: string; count: number }[])).map((r) => ({
    id: randomUUID(),
    name: r.name,
    count: r.count,
  }));
  const eventId = await prisma.$transaction(async (tx) => {
    const claimed = await tx.partnerProposal.updateMany({
      where: { id: p.id, status: 'PENDING' },
      data: { status: 'APPROVED', reviewedById: byDiscordId, reviewedAt: new Date() },
    });
    if (!claimed.count) return null;
    const event = await tx.event.create({
      data: {
        guildId: hostDiscordId,
        name: c.name ?? p.name,
        description: c.description !== undefined ? c.description : p.description,
        musterPoint: c.musterPoint !== undefined ? c.musterPoint : p.musterPoint,
        startTime,
        endTime: c.endTime !== undefined ? c.endTime : p.endTime,
        roles: JSON.stringify(roles),
        createdById: byDiscordId,
        status: 'PENDING',
      },
    });
    const now = Date.now();
    const reminders = [
      { sendAt: new Date(startTime.getTime() - 60 * 60_000), type: 'FORUM' },
      { sendAt: new Date(startTime.getTime() - 30 * 60_000), type: 'FORUM' },
      { sendAt: new Date(startTime.getTime() - 15 * 60_000), type: 'DM' },
    ].filter((r) => r.sendAt.getTime() > now);
    if (reminders.length)
      await tx.eventReminder.createMany({ data: reminders.map((r) => ({ ...r, eventId: event.id })) });
    await tx.partnerEventShare.create({
      data: { eventId: event.id, partnerId: p.partnerId, status: 'ACTIVE', changedById: byDiscordId },
    });
    await tx.partnerProposal.update({ where: { id: p.id }, data: { eventId: event.id } });
    return event.id;
  });
  if (!eventId) return { ok: false, status: 409, error: 'This proposal was already answered' };
  await recordPartnerChange(prisma, [p.partnerId], 'proposal.reviewed', { proposalId: p.id, eventId });
  await recordPartnerChange(prisma, [p.partnerId], 'event.shared', { eventId });
  triggerBot(`/trigger/event/${eventId}`);
  return { ok: true, proposal: toProposalDto(await prisma.partnerProposal.findUniqueOrThrow({ where: { id: p.id } })) };
}
