// Parties (v1.75.0): players flying together, made and run from the desktop app
// (docs/features/desktop/parties.md). Rules in packages/shared/src/desktopParty.ts.
//
// - One party per person. Anyone with the code joins (or asks the leader, when
//   private); the leader sets squads and squad leads, hands over the lead, takes
//   people out (the party gets a new code) and can end it.
// - Invites go to people in a server where the inviter is a viewer (Discord's
//   member list, like presence and help calls).
// - Every change runs in one transaction holding one advisory lock for all
//   parties: changes are rare (heartbeats aren't changes), and it keeps sizes,
//   codes and leaders right without lock-order worries.
// - Heartbeats (online state, away, vitals) are raw SQL, so they send no live
//   notice; members see them on their own heartbeat, which answers the state.

import { randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import {
  PARTY_ASK_MS,
  PARTY_BEAT_MS,
  PARTY_LIMITS,
  PARTY_MAX,
  PARTY_EVENT_KEEP_MS,
  PARTY_NOTICE_MS,
  PARTY_SQUADS,
  partyEventReaches,
  createHelpLimiter,
  formatPartyCode,
  newPartyCode,
  nextPartyLeader,
  parsePartyCode,
  partyMemberDropped,
  partyMemberState,
  type DesktopPartyAskDto,
  type DesktopPartyCallDto,
  type DesktopPartyEventDto,
  type PartyEventKind,
  type DesktopPartyDto,
  type DesktopPartyMemberDto,
  type DesktopPartyWriteDto,
  type PartyAskKind,
  type PartySquad,
  type PartyVitals,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { canView, serverAccess } from './desktopHome.js';
import { getGuildMemberList } from './discordRest.js';

type Tx = Prisma.TransactionClient;
type Me = { discordId: string; username: string };

const limits = createHelpLimiter();
/** For tests: forget the rate limits. */
export function resetPartyLimits(): void {
  limits.reset();
}

export class PartyError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const LEADER_ONLY = 'Only the party leader can do that.';
const NOT_IN_PARTY = "They aren't in your party any more.";

function limit(key: keyof typeof PARTY_LIMITS, who: string, now: Date): void {
  if (!limits.allow(`${key}:${who}`, PARTY_LIMITS[key], now.getTime()))
    throw new PartyError(429, 'Too many tries just now. Wait a few minutes.', 'rate_limited');
}

/** Every party change: one transaction, one lock for all parties. */
function change<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parties'))`;
    return fn(tx);
  });
}

const memberOf = (tx: Tx, discordId: string) => tx.partyMember.findUnique({ where: { discordId } });

async function note(tx: Tx, kind: PartyAskKind, from: Me, toId: string, now: Date): Promise<void> {
  await tx.partyAsk.create({
    data: {
      kind,
      fromId: from.discordId,
      fromName: from.username,
      toId,
      at: now,
      expiresAt: new Date(now.getTime() + PARTY_NOTICE_MS),
    },
  });
}

/**
 * Takes someone out of their party. The party ends when nobody is left; a
 * leader who goes hands over to whoever joined first. Returns the party id.
 */
async function leaveTx(tx: Tx, discordId: string): Promise<string | null> {
  const m = await memberOf(tx, discordId);
  if (!m) return null;
  await tx.partyMember.delete({ where: { discordId } });
  await tx.partyAsk.deleteMany({ where: { partyId: m.partyId, kind: 'invite', fromId: discordId } });
  const rest = await tx.partyMember.findMany({ where: { partyId: m.partyId } });
  if (!rest.length) {
    await tx.party.delete({ where: { id: m.partyId } });
    return m.partyId;
  }
  const party = await tx.party.findUniqueOrThrow({ where: { id: m.partyId } });
  if (party.leaderId === discordId)
    await tx.party.update({ where: { id: party.id }, data: { leaderId: nextPartyLeader(rest, null)! } });
  return m.partyId;
}

/** Members gone too long leave; a leader who is no longer a member is replaced. */
async function tidyTx(tx: Tx, partyId: string, now: Date): Promise<void> {
  const members = await tx.partyMember.findMany({ where: { partyId } });
  for (const m of members) if (partyMemberDropped(m, now)) await leaveTx(tx, m.discordId);
  const party = await tx.party.findUnique({ where: { id: partyId }, include: { members: true } });
  if (party && !party.members.some((m) => m.discordId === party.leaderId)) {
    const next = nextPartyLeader(party.members, null);
    if (next) await tx.party.update({ where: { id: partyId }, data: { leaderId: next } });
    else await tx.party.delete({ where: { id: partyId } });
  }
}

async function freeCode(tx: Tx): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const code = newPartyCode(randomInt);
    if (!(await tx.party.findUnique({ where: { code } }))) return code;
  }
  throw new PartyError(503, 'Busy, try again.');
}

async function joinTx(tx: Tx, who: Me, partyId: string, now: Date): Promise<void> {
  await leaveTx(tx, who.discordId);
  await tx.partyAsk.deleteMany({ where: { kind: 'request', fromId: who.discordId } });
  await tx.partyMember.create({
    data: { discordId: who.discordId, partyId, username: who.username, joinedAt: now, lastSeen: now },
  });
}

// ── Reading ───────────────────────────────────────────────────────────────────

const iso = (d: Date) => d.toISOString();

/** The person's party and asks. Notes are sent once: they are deleted as they are read. */
export async function partyStateFor(
  discordId: string,
  now = new Date(),
  since: number | null = null,
): Promise<DesktopPartyDto> {
  const mine = await prisma.partyMember.findUnique({ where: { discordId } });
  if (mine && (await prisma.partyMember.count({ where: { partyId: mine.partyId, lastSeen: { lt: dropLine(now) } } })))
    await change((tx) => tidyTx(tx, mine.partyId, now));
  const party = mine
    ? await prisma.party.findUnique({
        where: { id: mine.partyId },
        include: { members: { orderBy: [{ joinedAt: 'asc' }, { discordId: 'asc' }] } },
      })
    : null;

  let view: DesktopPartyDto['party'] = null;
  if (party && party.members.some((m) => m.discordId === discordId)) {
    const helping = new Set(
      (
        await prisma.helpCall.findMany({
          where: { discordId: { in: party.members.map((m) => m.discordId) }, closedAt: null },
          select: { discordId: true, openedAt: true },
        })
      )
        .filter((c) => now.getTime() - c.openedAt.getTime() < 30 * 60_000)
        .map((c) => c.discordId),
    );
    const members: DesktopPartyMemberDto[] = party.members.map((m) => {
      const state = partyMemberState(m, now);
      const on = state !== 'gone';
      return {
        discordId: m.discordId,
        username: m.username,
        squad: m.squad as PartySquad,
        squadLead: m.squadLead && !!m.squad,
        leader: m.discordId === party.leaderId,
        you: m.discordId === discordId,
        state,
        goneMinutes: on ? null : Math.max(0, Math.floor((now.getTime() - m.lastSeen.getTime()) / 60_000)),
        vitals: on ? ((m.vitals as PartyVitals | null) ?? null) : null,
        vitalsAt: on && m.vitalsAt ? iso(m.vitalsAt) : null,
        help: helping.has(m.discordId),
      };
    });
    const me = members.find((m) => m.you)!;
    view = {
      code: formatPartyCode(party.code),
      private: party.private,
      youLead: party.leaderId === discordId,
      leaderId: party.leaderId,
      leadSquad: me.squadLead ? me.squad : '',
      max: PARTY_MAX,
      squads: PARTY_SQUADS,
      members,
    };
  }

  // Calls, emotes and callouts newer than `since` that reach the reader (last 2 min, since they joined).
  let events: DesktopPartyEventDto[] = [];
  let eventsTop = 0;
  const me = party?.members.find((m) => m.discordId === discordId);
  if (party && me) {
    eventsTop = (await prisma.partyEvent.findFirst({ where: { partyId: party.id }, orderBy: { id: 'desc' } }))?.id ?? 0;
    if (since !== null) {
      const floor = Math.max(now.getTime() - PARTY_EVENT_KEEP_MS, me.joinedAt.getTime());
      events = (
        await prisma.partyEvent.findMany({
          where: { partyId: party.id, id: { gt: since }, at: { gte: new Date(floor) } },
          orderBy: { id: 'asc' },
          take: 30,
        })
      )
        .filter((e) => partyEventReaches(e, me))
        .map((e) => ({
          id: e.id,
          kind: e.kind as PartyEventKind,
          what: e.what,
          fromId: e.fromId,
          fromName: e.fromName,
          you: e.fromId === discordId,
          toId: e.toId,
          toYou: e.toId === discordId,
          toSquad: e.toSquad,
          at: iso(e.at),
        }));
    }
  }

  const leading = view?.youLead ? party!.id : null;
  const asks = await prisma.partyAsk.findMany({
    where: {
      expiresAt: { gt: now },
      OR: [{ toId: discordId, kind: { not: 'request' } }, ...(leading ? [{ partyId: leading, kind: 'request' }] : [])],
    },
    orderBy: { at: 'asc' },
  });
  const notes = asks.filter((a) => a.kind !== 'invite' && a.kind !== 'request').map((a) => a.id);
  if (notes.length) await prisma.partyAsk.deleteMany({ where: { id: { in: notes } } });
  if (Math.random() < 0.05) await prisma.partyAsk.deleteMany({ where: { expiresAt: { lt: now } } });
  return {
    serverNow: iso(now),
    party: view,
    asks: asks.map((a): DesktopPartyAskDto => ({
      id: a.id,
      kind: a.kind as PartyAskKind,
      fromId: a.fromId,
      fromName: a.fromName,
      at: iso(a.at),
      expiresAt: iso(a.expiresAt),
    })),
    beatMs: PARTY_BEAT_MS,
    events,
    eventsTop,
  };
}

const dropLine = (now: Date) => new Date(now.getTime() - 15 * 60_000);

async function answer(me: Me, done: string, now: Date): Promise<DesktopPartyWriteDto> {
  return { done, state: await partyStateFor(me.discordId, now) };
}

// ── Writes ────────────────────────────────────────────────────────────────────

/** A new party with the person as leader (they leave the one they were in). */
export async function createParty(me: Me, isPrivate: boolean, now = new Date()) {
  limit('create', me.discordId, now);
  await change(async (tx) => {
    await leaveTx(tx, me.discordId);
    await tx.partyAsk.deleteMany({ where: { kind: 'request', fromId: me.discordId } });
    const party = await tx.party.create({
      data: { code: await freeCode(tx), leaderId: me.discordId, private: isPrivate, createdAt: now },
    });
    await joinTx(tx, me, party.id, now);
  });
  return answer(me, 'new', now);
}

/** Join by code; for a private party, a request to its leader. */
export async function joinParty(me: Me, typed: unknown, now = new Date()) {
  limit('join', me.discordId, now);
  const code = parsePartyCode(typed);
  if (!code) throw new PartyError(400, "That isn't a party code: 6 letters and numbers, like 7K2-QMX.", 'bad_request');
  const done = await change(async (tx) => {
    const party = await tx.party.findUnique({ where: { code }, include: { members: true } });
    if (!party) throw new PartyError(404, 'No party with that code right now.', 'gone');
    if (party.members.some((m) => m.discordId === me.discordId)) return 'already';
    if (party.members.length >= PARTY_MAX) throw new PartyError(409, `That party is full (${PARTY_MAX} people).`);
    if (party.private) {
      await tx.partyAsk.deleteMany({ where: { kind: 'request', fromId: me.discordId } });
      await tx.partyAsk.create({
        data: {
          partyId: party.id,
          kind: 'request',
          fromId: me.discordId,
          fromName: me.username,
          toId: party.leaderId,
          at: now,
          expiresAt: new Date(now.getTime() + PARTY_ASK_MS),
        },
      });
      return 'asked';
    }
    await joinTx(tx, me, party.id, now);
    return 'joined';
  });
  return answer(me, done, now);
}

/** Leave the party (or take back a request to join one). */
export async function leaveParty(me: Me, now = new Date()) {
  const done = await change(async (tx) => {
    const left = await leaveTx(tx, me.discordId);
    const n = (await tx.partyAsk.deleteMany({ where: { kind: 'request', fromId: me.discordId } })).count;
    return left ? 'left' : n ? 'unasked' : 'none';
  });
  return answer(me, done, now);
}

async function myLedParty(tx: Tx, me: Me) {
  const m = await memberOf(tx, me.discordId);
  const party = m ? await tx.party.findUnique({ where: { id: m.partyId }, include: { members: true } }) : null;
  if (!party || party.leaderId !== me.discordId) throw new PartyError(403, LEADER_ONLY);
  return party;
}

/** The leader ends the party for everyone; each other member gets an "ended" note. */
export async function endParty(me: Me, now = new Date()) {
  await change(async (tx) => {
    const party = await myLedParty(tx, me);
    for (const m of party.members) if (m.discordId !== me.discordId) await note(tx, 'ended', me, m.discordId, now);
    await tx.partyMember.deleteMany({ where: { partyId: party.id } });
    await tx.party.delete({ where: { id: party.id } });
  });
  return answer(me, 'ended', now);
}

/** The leader makes the party private (join by request) or open. */
export async function setPartyPrivate(me: Me, on: boolean, now = new Date()) {
  limit('change', me.discordId, now);
  await change(async (tx) => {
    const party = await myLedParty(tx, me);
    if (party.private !== on) await tx.party.update({ where: { id: party.id }, data: { private: on } });
  });
  return answer(me, on ? 'private' : 'open', now);
}

export interface MemberChange {
  squad?: PartySquad;
  squadLead?: boolean;
  leader?: true;
}

/** The leader's changes to one member: squad (a new squad ends their lead), squad lead (one per squad), the lead. */
export async function changeMember(me: Me, target: string, body: MemberChange, now = new Date()) {
  limit('change', me.discordId, now);
  await change(async (tx) => {
    const party = await myLedParty(tx, me);
    const m = party.members.find((x) => x.discordId === target);
    if (!m) throw new PartyError(404, NOT_IN_PARTY, 'gone');
    let squad = m.squad;
    if (body.squad !== undefined && body.squad !== m.squad) {
      squad = body.squad;
      await tx.partyMember.update({ where: { discordId: target }, data: { squad, squadLead: false } });
    }
    if (body.squadLead !== undefined) {
      if (body.squadLead && !squad)
        throw new PartyError(400, 'Put them in a squad first, then make them its lead.', 'bad_request');
      if (body.squadLead)
        await tx.partyMember.updateMany({
          where: { partyId: party.id, squad, squadLead: true, discordId: { not: target } },
          data: { squadLead: false },
        });
      await tx.partyMember.update({ where: { discordId: target }, data: { squadLead: body.squadLead } });
    }
    if (body.leader && target !== me.discordId)
      await tx.party.update({ where: { id: party.id }, data: { leaderId: target } });
  });
  return answer(me, 'changed', now);
}

/** The leader takes someone out: they get a note, and the party a new code so the old one lets nobody in. */
export async function takeOut(me: Me, target: string, now = new Date()) {
  if (target === me.discordId) throw new PartyError(400, 'To leave the party yourself, use Leave.', 'bad_request');
  await change(async (tx) => {
    const party = await myLedParty(tx, me);
    if (!party.members.some((x) => x.discordId === target)) throw new PartyError(404, NOT_IN_PARTY, 'gone');
    await leaveTx(tx, target);
    await tx.partyAsk.deleteMany({
      where: { partyId: party.id, OR: [{ toId: target }, { fromId: target }] },
    });
    await note(tx, 'out', me, target, now);
    await tx.party.update({ where: { id: party.id }, data: { code: await freeCode(tx) } });
  });
  return answer(me, 'out', now);
}

/** Whether `target` is in a server where the reader is a viewer. */
async function inMyServers(req: Request, target: string): Promise<{ found: boolean; name: string }> {
  const visible = (await serverAccess(req)).servers.filter(canView);
  for (const s of visible) {
    const members = await getGuildMemberList(s.guildId);
    if (members?.has(target)) return { found: true, name: members.get(target)! };
  }
  return { found: false, name: '' };
}

/** Invite someone into your party (a private party: its leader only). */
export async function inviteToParty(req: Request, target: string, now = new Date()) {
  const me: Me = { discordId: req.desktop!.discordId, username: req.desktop!.username };
  if (target === me.discordId) throw new PartyError(400, "You're already in your party.", 'bad_request');
  limit('invite', me.discordId, now);
  // Same answer for someone not in your servers and someone who doesn't exist.
  if (!(await inMyServers(req, target)).found) throw new PartyError(404, "They aren't in your servers.", 'gone');
  const done = await change(async (tx) => {
    const m = await memberOf(tx, me.discordId);
    if (!m) throw new PartyError(400, 'Make a party first, then invite people to it.', 'bad_request');
    const party = await tx.party.findUniqueOrThrow({ where: { id: m.partyId }, include: { members: true } });
    if (party.private && party.leaderId !== me.discordId)
      throw new PartyError(403, 'This party is private: only its leader invites people.');
    if (party.members.some((x) => x.discordId === target)) return 'already';
    if (party.members.length >= PARTY_MAX) throw new PartyError(409, `Your party is full (${PARTY_MAX} people).`);
    await tx.partyAsk.deleteMany({ where: { kind: 'invite', fromId: me.discordId, toId: target } });
    await tx.partyAsk.create({
      data: {
        partyId: party.id,
        kind: 'invite',
        fromId: me.discordId,
        fromName: me.username,
        toId: target,
        at: now,
        expiresAt: new Date(now.getTime() + PARTY_ASK_MS),
      },
    });
    return 'invited';
  });
  return answer(me, done, now);
}

/** Yes / no on an invite to you, or (the leader) on a request to join your party. */
export async function answerAsk(me: Me, id: string, yes: boolean, now = new Date()) {
  const done = await change(async (tx) => {
    const a = await tx.partyAsk.findUnique({ where: { id } });
    const gone = new PartyError(404, 'That has run out: ask them again.', 'gone');
    if (!a || a.expiresAt <= now || !a.partyId) throw gone;
    if (a.kind === 'invite' && a.toId === me.discordId) {
      await tx.partyAsk.delete({ where: { id } });
      if (!yes) return 'no';
      const party = await tx.party.findUnique({ where: { id: a.partyId }, include: { members: true } });
      if (!party) throw new PartyError(404, 'That party has ended.', 'gone');
      if (party.members.length >= PARTY_MAX) throw new PartyError(409, `That party is full (${PARTY_MAX} people).`);
      await joinTx(tx, me, party.id, now);
      return 'joined';
    }
    if (a.kind === 'request') {
      const party = await myLedParty(tx, me);
      if (party.id !== a.partyId) throw new PartyError(403, LEADER_ONLY);
      await tx.partyAsk.delete({ where: { id } });
      if (!yes) {
        await note(tx, 'no', me, a.fromId, now);
        return 'no';
      }
      if (party.members.length >= PARTY_MAX) throw new PartyError(409, `Your party is full (${PARTY_MAX} people).`);
      await joinTx(tx, { discordId: a.fromId, username: a.fromName }, party.id, now);
      await note(tx, 'yes', me, a.fromId, now);
      return 'let-in';
    }
    throw gone;
  });
  return answer(me, done, now);
}

/**
 * The heartbeat while in a party: online, away, and the readings the player
 * shares with their party (a beat without vitals empties them). Raw SQL: no
 * live notice. Answers the state, so members see each other on their own beat.
 */
export async function partyBeat(
  me: Me,
  body: { away: boolean; vitals: PartyVitals | null; since: number | null },
  now = new Date(),
) {
  limit('beat', me.discordId, now);
  const json = body.vitals ? JSON.stringify(body.vitals) : null;
  await prisma.$executeRaw`UPDATE "PartyMember" SET "lastSeen" = ${now}, "away" = ${body.away},
    "vitals" = ${json}::jsonb, "vitalsAt" = ${body.vitals ? now : null} WHERE "discordId" = ${me.discordId}`;
  return partyStateFor(me.discordId, now, body.since);
}

// ── Crew calls, emotes, callouts ──────────────────────────────────────────────

async function sendEvent(
  me: Me,
  data: { kind: PartyEventKind; what: string; toId?: string | null; toSquad?: string | null },
  check: (party: { leaderId: string }, mine: { squad: string; squadLead: boolean }) => void,
  now: Date,
): Promise<DesktopPartyCallDto> {
  const mine = await prisma.partyMember.findUnique({
    where: { discordId: me.discordId },
    include: { party: { include: { members: true } } },
  });
  if (!mine) throw new PartyError(400, 'Calls go to your party: make or join one first.', 'bad_request');
  check(mine.party, mine);
  if (data.toId && !mine.party.members.some((m) => m.discordId === data.toId && m.discordId !== me.discordId))
    throw new PartyError(404, NOT_IN_PARTY, 'gone');
  // Only calls that would be sent count against the limits.
  limit('call', me.discordId, now);
  limit('calls', me.discordId, now);
  const e = await prisma.partyEvent.create({
    data: {
      partyId: mine.partyId,
      kind: data.kind,
      what: data.what,
      fromId: me.discordId,
      fromName: me.username,
      toId: data.toId ?? null,
      toSquad: data.toSquad ?? null,
      at: now,
    },
  });
  // Old calls go now and then, without a live notice (raw SQL).
  if (Math.random() < 0.05)
    await prisma.$executeRaw`DELETE FROM "PartyEvent" WHERE "at" < ${new Date(now.getTime() - PARTY_EVENT_KEEP_MS)}`;
  const heard = mine.party.members.filter(
    (m) => m.discordId !== me.discordId && partyMemberState(m, now) !== 'gone' && partyEventReaches(e, m),
  ).length;
  return { id: e.id, heard };
}

/** A crew call to the party, or an emote to the party or to one member. */
export function partyCall(me: Me, kind: 'call' | 'emote', what: string, toId: string | null, now = new Date()) {
  if (toId && kind !== 'emote') throw new PartyError(400, 'Only an emote goes to one member.', 'bad_request');
  if (toId === me.discordId) throw new PartyError(400, 'Pick someone else in your party.', 'bad_request');
  return sendEvent(me, { kind, what, toId }, () => undefined, now);
}

/** A callout: the leader to everyone or one squad; a squad lead to their own squad only. */
export function partyCallout(me: Me, what: string, toSquad: string, now = new Date()) {
  return sendEvent(
    me,
    { kind: 'callout', what, toSquad },
    (party, mine) => {
      if (party.leaderId === me.discordId) return;
      if (!mine.squadLead || !mine.squad)
        throw new PartyError(403, 'Only the party leader and squad leads send callouts.');
      if (toSquad !== mine.squad)
        throw new PartyError(403, `A squad lead sends callouts to their own squad only (squad ${mine.squad}).`);
    },
    now,
  );
}
