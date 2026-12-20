// The Partner API's change feed (v1.80.0, docs/features/partners/partner-api.md).
//
// One numbered row per change a partner can see (PartnerChange), read by
// GET /api/v1/partner/changes and pushed by webhooks (lib/partnerWebhooks.ts).
// Rows say what changed, never the data: partners fetch that through the
// key-checked routes. Writes to events and rosters come from the API and the
// bot alike, so they're picked up from the live notices both send
// ("pe:<eventId>", "pr:<eventId>", packages/shared/src/live.ts); shares,
// removals and proposal answers are recorded where they happen.

import type { Prisma } from '@prisma/client';
import {
  PARTNER_CALL_KEEP_DAYS,
  PARTNER_CHANGE_KEEP_DAYS,
  PARTNER_IDEMPOTENCY_MS,
  type PartnerChangeDto,
  type PartnerChangeType,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { listenToAllTopics } from './live.js';

type Db = Prisma.TransactionClient | typeof prisma;

/** Adds one change for each partner. Call it after a transaction commits, not inside one (see SETTLE_MS). */
export async function recordPartnerChange(
  db: Db,
  partnerIds: readonly string[],
  type: PartnerChangeType,
  ids: { eventId?: string | null; proposalId?: string | null } = {},
): Promise<void> {
  const unique = [...new Set(partnerIds)];
  if (!unique.length) return;
  await db.partnerChange.createMany({
    data: unique.map((partnerId) => ({
      partnerId,
      type,
      eventId: ids.eventId ?? null,
      proposalId: ids.proposalId ?? null,
    })),
  });
}

/** The active partners that can see an event (AUTO partners of its host unless removed, PICK partners it was shared with). */
export async function partnersSeeingEvent(eventId: string): Promise<{ status: string; partnerIds: string[] } | null> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { guildId: true, status: true, partnerShares: { select: { partnerId: true, status: true } } },
  });
  if (!event) return null;
  const partners = await prisma.partner.findMany({
    where: { status: 'ACTIVE', hostGuild: { guildId: event.guildId } },
    select: { id: true, shareMode: true },
  });
  if (!partners.length) return { status: event.status, partnerIds: [] };
  const shareOf = new Map(event.partnerShares.map((s) => [s.partnerId, s.status]));
  const partnerIds = partners
    .filter((p) => (p.shareMode === 'AUTO' ? shareOf.get(p.id) !== 'REMOVED' : shareOf.get(p.id) === 'ACTIVE'))
    .map((p) => p.id);
  return { status: event.status, partnerIds };
}

// ── From live notices ────────────────────────────────────────────────────────

/**
 * Turns "pe:<eventId>" / "pr:<eventId>" topics into changes for the partners
 * that see those events. Nothing is merged across notices: a notice sent twice
 * (a transaction's follow-up) makes a repeated change, which costs a partner
 * one 304, while merging two real writes close together could hide the second.
 */
export async function changesFromTopics(topics: readonly string[]): Promise<void> {
  const work = new Map<string, boolean>();
  for (const t of topics) {
    const m = /^(pe|pr):(.+)$/.exec(t);
    if (m) work.set(t, m[1] === 'pr');
  }
  for (const [t, roster] of work) {
    const eventId = t.slice(3);
    const seen = await partnersSeeingEvent(eventId);
    if (!seen || !seen.partnerIds.length) continue;
    const type: PartnerChangeType = roster
      ? 'roster.changed'
      : seen.status === 'CANCELLED'
        ? 'event.cancelled'
        : 'event.updated';
    await recordPartnerChange(prisma, seen.partnerIds, type, { eventId });
  }
}

let stopFeed: (() => void) | null = null;
let pruneTimer: ReturnType<typeof setInterval> | null = null;

/** Starts recording changes from live notices, and pruning old feed rows, call logs and idempotency keys hourly. */
export function startPartnerChangeFeed(): void {
  if (stopFeed) return;
  let chain = Promise.resolve();
  stopFeed = listenToAllTopics((topics) => {
    if (!topics.some((t) => t.startsWith('pe:') || t.startsWith('pr:'))) return;
    // One at a time, in the order heard, so the feed's order follows the writes'.
    chain = chain
      .then(() => changesFromTopics(topics))
      .catch((err) => console.warn('[partner] change not recorded:', err));
  });
  pruneTimer = setInterval(
    () => void prunePartnerData().catch((err) => console.warn('[partner] prune failed:', err)),
    3600_000,
  );
  pruneTimer.unref();
}

export function stopPartnerChangeFeed(): void {
  stopFeed?.();
  stopFeed = null;
  if (pruneTimer) clearInterval(pruneTimer);
  pruneTimer = null;
}

// ── Reading the feed ─────────────────────────────────────────────────────────

/** How old a change must be before it's handed out (see partnerChangesAfter). */
export const SETTLE_MS = 2_000;
let settleMs = SETTLE_MS;
/** Tests only. */
export function setPartnerChangeSettleMs(ms: number): void {
  settleMs = ms;
}

const toDto = (c: {
  seq: number;
  type: string;
  eventId: string | null;
  proposalId: string | null;
  createdAt: Date;
}): PartnerChangeDto => ({
  seq: c.seq,
  type: c.type as PartnerChangeType,
  eventId: c.eventId,
  proposalId: c.proposalId,
  at: c.createdAt.toISOString(),
});

/**
 * A partner's changes after `after`, oldest first, at most `limit`. 'expired'
 * when rows after `after` may have been pruned already (the partner resyncs
 * from /events): every seq below the oldest kept row is gone, whoever's it was.
 */
export async function partnerChangesAfter(
  partnerId: string,
  after: number,
  limit: number,
): Promise<{ changes: PartnerChangeDto[]; last: number } | 'expired'> {
  if (after > 0) {
    const oldest = await prisma.partnerChange.findFirst({ orderBy: { seq: 'asc' }, select: { seq: true } });
    if (oldest && after < oldest.seq - 1) return 'expired';
  }
  // Rows a moment old only: two inserts at once can commit out of seq order, and a
  // reader that saw the higher one first would step past the lower one for good.
  // Changes are recorded outside transactions (single quick inserts), so a moment is enough.
  const rows = await prisma.partnerChange.findMany({
    where: { partnerId, seq: { gt: after }, createdAt: { lte: new Date(Date.now() - settleMs) } },
    orderBy: { seq: 'asc' },
    take: limit,
  });
  return { changes: rows.map(toDto), last: rows.length ? rows[rows.length - 1]!.seq : after };
}

/** Old feed rows, call logs and idempotency keys. */
export async function prunePartnerData(now = Date.now()): Promise<void> {
  const day = 86_400_000;
  await prisma.partnerChange.deleteMany({
    where: { createdAt: { lt: new Date(now - PARTNER_CHANGE_KEEP_DAYS * day) } },
  });
  await prisma.partnerCallLog.deleteMany({
    where: { createdAt: { lt: new Date(now - PARTNER_CALL_KEEP_DAYS * day) } },
  });
  await prisma.partnerIdempotency.deleteMany({ where: { createdAt: { lt: new Date(now - PARTNER_IDEMPOTENCY_MS) } } });
}
