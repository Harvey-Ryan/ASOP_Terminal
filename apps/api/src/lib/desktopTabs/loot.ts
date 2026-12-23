// Overlay Loot tab (GET /api/desktop/loot, GET /api/me/glance/loot): my snake
// drafts, what I won this week, the last op's loot and (officers) what is not
// delivered yet. Worked out when asked, nothing stored. Access is the
// website's own rule (docs/features/desktop/overlay-tabs.md):
//   - an event's loot: a viewer of the host or of a server that accepted the
//     share (assertLootViewer), the current snake picker, or a confirmed
//     attendee (routes/loot.ts GET event loot); a standalone session: the
//     host's managers, its owner, or someone in its draft order (GET
//     standalone session);
//   - and Loot switched on (the viewer's server, else the host).
// mySnakeDrafts() is also the snake part of the website's GET /loot/my-picks.

import type { Request } from 'express';
import type { Prisma } from '@prisma/client';
import {
  EVENT_DRAFT_ROUNDS,
  gearPickCount,
  isCommodityItem,
  TAB_DRAFTS_MAX,
  TAB_DRAFT_ITEMS_MAX,
  TAB_LOOT_DAYS,
  TAB_LOOT_ROWS_MAX,
  TAB_UNDELIVERED_MAX,
  TAB_WINS_MAX,
  serverLabel,
  sortTabDrafts,
  type DesktopDraftDto,
  type DesktopLootOpDto,
  type DesktopLootRowDto,
  type DesktopLootTabDto,
  type DesktopLootWinDto,
  type DesktopUndeliveredDto,
} from '@dem/shared';
import { prisma } from '../prisma.js';
import { assertModuleEnabled } from '../assertModuleEnabled.js';
import { canHandOut, canView, serverAccess, type ServerAccess } from '../desktopHome.js';
import { snakePick } from '../lootDraftPick.js';

const DAY_MS = 24 * 60 * 60_000;

type SessionWithItems = Prisma.LootSessionGetPayload<{
  include: { items: { include: { assignments: true } } };
}>;

function jsonList(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Gear awards made so far plus skipped turns: the draft position now (commodity lines go out by the roll). */
const positionOf = (s: { skipCount: number; items: { qualityLevel: number | null; assignments: unknown[] }[] }) =>
  gearPickCount(s.items) + s.skipCount;

/** The person whose turn it is in a snake draft (routes/loot.ts currentSnakePicker). */
export function currentPicker(s: SessionWithItems): string | null {
  return snakePick(positionOf(s), jsonList(s.draftOrder));
}

export interface SnakeDraftState {
  session: SessionWithItems;
  myTurn: boolean;
  picksBeforeMe: number | null;
  round: number;
  totalRounds: number;
  /** Unassigned gear items, in the session's order (commodity lines go out by the roll) */
  itemsLeft: SessionWithItems['items'];
}

/**
 * Every OPEN snake draft whose draft order includes this person and that still
 * has an item to pick (or no items yet). No access check: GET /loot/my-picks
 * lists them all; the tab filters them by the loot rule.
 */
export async function mySnakeDrafts(discordId: string): Promise<SnakeDraftState[]> {
  const sessions = await prisma.lootSession.findMany({
    where: { method: 'SNAKE_DRAFT', status: 'OPEN' },
    include: { items: { include: { assignments: true } } },
  });
  const out: SnakeDraftState[] = [];
  for (const session of sessions) {
    const order = jsonList(session.draftOrder);
    if (!order.includes(discordId)) continue;
    const itemsLeft = [...session.items]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .filter((i) => i.assignments.length === 0 && !isCommodityItem(i));
    if (session.items.some((i) => !isCommodityItem(i)) && itemsLeft.length === 0) continue;

    const n = order.length;
    const position = positionOf(session);
    // Event drafts end after draftOrder.length × 2 picks (routes/loot.ts); standalone ones after totalRounds.
    const totalRounds = session.eventId ? EVENT_DRAFT_ROUNDS : Math.max(1, session.totalRounds ?? 1);
    const myTurn = snakePick(position, order) === discordId;
    let picksBeforeMe: number | null = null;
    if (session.draftStarted) {
      for (let p = position; p < n * totalRounds; p++) {
        if (snakePick(p, order) === discordId) {
          picksBeforeMe = p - position;
          break;
        }
      }
    }
    out.push({
      session,
      myTurn,
      picksBeforeMe,
      round: Math.min(Math.floor(position / n) + 1, totalRounds),
      totalRounds,
      itemsLeft,
    });
  }
  return out;
}

// ── Who may see a session's loot ──────────────────────────────────────────────

interface SessionFacts {
  id: string;
  guildId: string;
  eventId: string | null;
  name: string | null;
  method: string;
  status: string;
  draftOrder: string;
  skipCount: number;
  ownerId: string | null;
  items: { qualityLevel: number | null; assignments: unknown[] }[];
}

class LootAccess {
  private readonly lootOn = new Map<string, boolean>();
  private readonly labels = new Map<string, string>();
  private events = new Map<string, { name: string; guildId: string; confirmed: string[]; sharedInto: string[] }>();

  constructor(
    readonly me: string,
    /** The reader's servers with a known tier */
    readonly servers: ServerAccess[],
  ) {}

  /** Servers where the reader may see loot: a viewer role and Loot on. */
  get visible(): ServerAccess[] {
    return this.servers.filter((s) => canView(s) && s.modules.loot);
  }

  private server(guildId: string) {
    return this.servers.find((s) => s.guildId === guildId);
  }

  /** Load the events behind these sessions (names, confirmed attendees, accepted shares). */
  async loadEvents(eventIds: string[]): Promise<void> {
    const want = [...new Set(eventIds)].filter((id) => !this.events.has(id));
    if (!want.length) return;
    const rows = await prisma.event.findMany({
      where: { id: { in: want } },
      select: {
        id: true,
        name: true,
        guildId: true,
        confirmedAttendees: true,
        guildShares: { where: { status: 'ACCEPTED' }, select: { guild: { select: { guildId: true } } } },
      },
    });
    for (const e of rows)
      this.events.set(e.id, {
        name: e.name,
        guildId: e.guildId,
        confirmed: jsonList(e.confirmedAttendees),
        sharedInto: e.guildShares.map((s) => s.guild.guildId),
      });
  }

  eventOf(eventId: string | null) {
    return eventId ? this.events.get(eventId) : undefined;
  }

  private async lootEnabled(guildId: string): Promise<boolean> {
    if (!this.lootOn.has(guildId)) this.lootOn.set(guildId, await assertModuleEnabled(guildId, 'lootEnabled'));
    return this.lootOn.get(guildId)!;
  }

  async label(guildId: string): Promise<string> {
    const known = this.server(guildId);
    if (known) return known.tag;
    if (!this.labels.has(guildId)) {
      const g = await prisma.guild.findUnique({
        where: { guildId },
        select: { name: true, settings: { select: { allianceTag: true } } },
      });
      this.labels.set(guildId, serverLabel(g?.settings?.allianceTag, g?.name));
    }
    return this.labels.get(guildId)!;
  }

  /**
   * Where the reader sees this session's loot (the host, else a server it was
   * shared into), or null when the website wouldn't show it to them. Call
   * loadEvents first.
   */
  async seenIn(s: SessionFacts): Promise<{ guildId: string; tag: string; host: string } | null> {
    const ev = this.eventOf(s.eventId);
    const host = ev?.guildId ?? s.guildId;
    const where = async (guildId: string) => ({ guildId, tag: await this.label(guildId), host });
    if (s.eventId) {
      if (!ev) return null;
      // assertLootViewer: a viewer of the host or of a server that accepted the share (with Loot on there)
      for (const g of [host, ...ev.sharedInto]) {
        const v = this.visible.find((x) => x.guildId === g);
        if (v) return where(v.guildId);
      }
      if (!(await this.lootEnabled(host))) return null;
      const picker =
        s.method === 'SNAKE_DRAFT' &&
        s.status === 'OPEN' &&
        snakePick(positionOf(s), jsonList(s.draftOrder)) === this.me;
      return picker || ev.confirmed.includes(this.me) ? where(host) : null;
    }
    // Standalone session: the host's managers, its owner, or someone in its draft order
    if (!(await this.lootEnabled(host))) return null;
    const manager = this.server(host)?.tier === 'manager';
    return manager || s.ownerId === this.me || jsonList(s.draftOrder).includes(this.me) ? where(host) : null;
  }

  /** Delivery is the host's job (assertLootCreator): only its event creators and managers see it. */
  seesDelivery(host: string): boolean {
    const s = this.server(host);
    return !!s && canHandOut(s);
  }
}

// ── The tab ───────────────────────────────────────────────────────────────────

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
const sessionName = (ev: { name: string } | undefined, s: { name: string | null }) => ev?.name ?? s.name ?? null;

/** One of my drafts as a tab row. */
function toDraftDto(d: SnakeDraftState, guildTag: string, eventName: string | null): DesktopDraftDto {
  const s = d.session;
  return {
    sessionId: s.id,
    guildId: s.guildId,
    guildTag,
    eventId: s.eventId,
    eventName,
    myTurn: d.myTurn,
    picksBeforeMe: d.picksBeforeMe,
    round: d.round,
    totalRounds: d.totalRounds,
    itemsLeftCount: d.itemsLeft.length,
    itemsLeft: d.itemsLeft.slice(0, TAB_DRAFT_ITEMS_MAX).map((i) => ({
      itemId: i.id,
      name: i.name,
      quantity: i.quantity,
      qualityLevel: i.qualityLevel ?? null,
    })),
    pickPath: `guilds/${s.guildId}/loot/sessions/${s.id}/pick`,
  };
}

/**
 * The draft a desktop pick answers with: this session as the tab's Drafts list
 * shows it to the person after the pick, or null once it is no longer one of
 * their drafts (completed, or nothing left to pick). The person just picked in
 * it, so the tab's access rule (the current picker / draft order) is met.
 */
export async function desktopDraftFor(discordId: string, sessionId: string): Promise<DesktopDraftDto | null> {
  const d = (await mySnakeDrafts(discordId)).find((x) => x.session.id === sessionId);
  if (!d) return null;
  const s = d.session;
  const [g, ev] = await Promise.all([
    prisma.guild.findUnique({
      where: { guildId: s.guildId },
      select: { name: true, settings: { select: { allianceTag: true } } },
    }),
    s.eventId ? prisma.event.findUnique({ where: { id: s.eventId }, select: { name: true } }) : null,
  ]);
  return toDraftDto(d, serverLabel(g?.settings?.allianceTag, g?.name), sessionName(ev ?? undefined, s));
}

export async function desktopLootTab(req: Request, discordId: string, now = new Date()): Promise<DesktopLootTabDto> {
  const { servers, unavailable } = await serverAccess(req);
  const access = new LootAccess(discordId, servers);
  const since = new Date(now.getTime() - TAB_LOOT_DAYS * DAY_MS);

  // 1. My drafts
  const states = await mySnakeDrafts(discordId);
  await access.loadEvents(states.map((d) => d.session.eventId).filter((e): e is string => !!e));
  const drafts: DesktopDraftDto[] = [];
  for (const d of states) {
    const s = d.session;
    const seen = await access.seenIn(s);
    if (!seen) continue;
    drafts.push(toDraftDto(d, await access.label(s.guildId), sessionName(access.eventOf(s.eventId), s)));
  }

  // 2. What I won this week
  const won = await prisma.lootAssignment.findMany({
    where: { userId: discordId, assignedAt: { gte: since } },
    orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
    take: 100,
    include: {
      item: { include: { session: { include: { items: { select: { qualityLevel: true, assignments: true } } } } } },
    },
  });
  await access.loadEvents(won.map((a) => a.item.session.eventId).filter((e): e is string => !!e));
  const wins: DesktopLootWinDto[] = [];
  for (const a of won) {
    if (wins.length >= TAB_WINS_MAX) break;
    const s = a.item.session;
    const seen = await access.seenIn(s);
    if (!seen) continue;
    wins.push({
      itemName: a.item.name,
      quantity: a.item.quantity,
      winner: { discordId: a.userId, username: a.username },
      mine: true,
      delivered: seen.guildId === seen.host && access.seesDelivery(seen.host) ? a.delivered : null,
      assignedAt: a.assignedAt.toISOString(),
      guildTag: seen.tag,
      eventName: sessionName(access.eventOf(s.eventId), s),
    });
  }

  // 3. The last op: newest session (7 days) of an event I said yes to, or a draft I'm in
  const recentEventSessions = await prisma.lootSession.findMany({
    where: { createdAt: { gte: since }, eventId: { not: null } },
    select: { eventId: true },
  });
  const yes = await prisma.eventRsvp.findMany({
    where: {
      userId: discordId,
      tentative: false,
      eventId: { in: recentEventSessions.map((r) => r.eventId!) },
    },
    select: { eventId: true },
  });
  const candidates = await prisma.lootSession.findMany({
    where: {
      createdAt: { gte: since },
      OR: [{ eventId: { in: yes.map((r) => r.eventId) } }, { draftOrder: { contains: JSON.stringify(discordId) } }],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: 20,
    include: { items: { include: { assignments: { orderBy: { assignedAt: 'asc' } } } } },
  });
  await access.loadEvents(candidates.map((s) => s.eventId).filter((e): e is string => !!e));
  let lastOp: DesktopLootOpDto | null = null;
  for (const s of candidates) {
    if (s.eventId === null && !jsonList(s.draftOrder).includes(discordId)) continue;
    const seen = await access.seenIn(s);
    if (!seen) continue;
    const delivery = seen.guildId === seen.host && access.seesDelivery(seen.host);
    const rows: DesktopLootRowDto[] = [];
    for (const item of [...s.items].sort((a, b) => a.sortOrder - b.sortOrder)) {
      if (!item.assignments.length)
        rows.push({
          itemName: item.name,
          quantity: item.quantity,
          winner: null,
          mine: false,
          delivered: null,
          assignedAt: null,
        });
      for (const a of item.assignments)
        rows.push({
          itemName: item.name,
          quantity: item.quantity,
          winner: { discordId: a.userId, username: a.username },
          mine: a.userId === discordId,
          delivered: delivery ? a.delivered : null,
          assignedAt: a.assignedAt.toISOString(),
        });
    }
    lastOp = {
      sessionId: s.id,
      guildId: seen.guildId,
      guildTag: seen.tag,
      eventId: s.eventId,
      eventName: sessionName(access.eventOf(s.eventId), s),
      status: s.status === 'COMPLETED' ? 'COMPLETED' : 'OPEN',
      completedAt: iso(s.completedAt),
      rows: rows.slice(0, TAB_LOOT_ROWS_MAX),
      more: Math.max(0, rows.length - TAB_LOOT_ROWS_MAX),
    };
    break;
  }

  // 4. Not delivered: awards in servers where I hand loot out (event creator or manager, Loot on)
  const handsOut = servers.filter((s) => canHandOut(s) && s.modules.loot);
  const undelivered: DesktopUndeliveredDto[] = [];
  if (handsOut.length) {
    const rows = await prisma.lootAssignment.findMany({
      where: { delivered: false, item: { session: { guildId: { in: handsOut.map((s) => s.guildId) } } } },
      orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
      take: TAB_UNDELIVERED_MAX * 2,
      include: {
        item: {
          select: {
            name: true,
            quantity: true,
            session: { select: { id: true, guildId: true, eventId: true, name: true } },
          },
        },
      },
    });
    await access.loadEvents(rows.map((a) => a.item.session.eventId).filter((e): e is string => !!e));
    for (const a of rows) {
      if (undelivered.length >= TAB_UNDELIVERED_MAX) break;
      const s = a.item.session;
      const ev = access.eventOf(s.eventId);
      // An event's loot is handed out by the event's host (session and event share the server)
      if (ev && ev.guildId !== s.guildId) continue;
      undelivered.push({
        guildId: s.guildId,
        guildTag: await access.label(s.guildId),
        sessionId: s.id,
        eventName: sessionName(ev, s),
        itemName: a.item.name,
        quantity: a.item.quantity,
        winner: { discordId: a.userId, username: a.username },
        assignedAt: a.assignedAt.toISOString(),
      });
    }
  }

  return {
    serverNow: now.toISOString(),
    serversUnavailable: unavailable,
    hiddenGuilds: servers.length - access.visible.length,
    drafts: sortTabDrafts(drafts).slice(0, TAB_DRAFTS_MAX),
    wins,
    lastOp,
    undelivered,
    canSeeUndelivered: handsOut.length > 0,
  };
}
