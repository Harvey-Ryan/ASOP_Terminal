// A snake-draft pick by the person whose turn it is (website, and later the
// desktop overlay). The assign routes used to take the item id on trust: a
// picker on their turn could "pick" an item someone had already won, which
// deleted that award and gave it to them, again and again, since a re-pick
// doesn't move the turn on. Here the session row is held (FOR UPDATE) while
// we check that the draft is open, it is this person's turn, and the item is
// in this session with no award yet; only then is the award written. Two
// picks at once take turns on the row, so the second sees the first.
//
// Officers (and a standalone session's owner) don't come through here: they
// may still hand out or reassign any item from the loot page.

import { isCommodityItem } from '@dem/shared';
import { prisma } from './prisma.js';

/** Who picks at a given position of a snake draft (0-based; skips count as positions). */
export function snakePick(position: number, order: string[]): string | null {
  if (order.length === 0) return null;
  const n = order.length;
  const round = Math.floor(position / n);
  const pos = position % n;
  return round % 2 === 0 ? order[pos]! : order[n - 1 - pos]!;
}

export type DraftPickRefusal = 'not_open' | 'not_your_turn' | 'not_in_session' | 'already_taken' | 'commodity';

export type DraftPickResult =
  | {
      ok: true;
      /** Gear awards in the session before this pick (the pick's position, without skips). */ prevCount: number;
    }
  | { ok: false; reason: DraftPickRefusal };

/** HTTP status and message the website routes answer for each refusal. */
export const DRAFT_PICK_REFUSALS: Record<DraftPickRefusal, { status: number; error: string }> = {
  not_open: { status: 403, error: 'Forbidden' },
  not_your_turn: { status: 403, error: 'Forbidden' },
  not_in_session: { status: 404, error: 'Item not found' },
  already_taken: { status: 409, error: 'That item has already been picked' },
  commodity: { status: 400, error: 'Commodity lines (with a QL) are handed out by the commodity roll.' },
};

/**
 * Gives `itemId` to `userId` (a Discord id) as their snake-draft pick, if it is
 * their turn in the open draft and the item is still free. Also takes the item
 * out of everyone's draft queue. The auto-pick cascade that follows stays with
 * the caller.
 */
export async function assignDraftPick(
  sessionId: string,
  itemId: string,
  userId: string,
  /** pickNumber 'position': this pick's place in the draft, counted under the lock (the desktop pick) */
  award: { username: string; pickNumber?: number | 'position' },
): Promise<DraftPickResult> {
  return prisma.$transaction(async (tx) => {
    const [session] = await tx.$queryRaw<
      { method: string; status: string; draftOrder: string; skipCount: number }[]
    >`SELECT method, status, "draftOrder", "skipCount" FROM "LootSession" WHERE id = ${sessionId} FOR UPDATE`;
    if (!session || session.method !== 'SNAKE_DRAFT' || session.status !== 'OPEN') {
      return { ok: false, reason: 'not_open' } as const;
    }
    const items = await tx.lootItem.findMany({
      where: { sessionId },
      select: { id: true, qualityLevel: true, _count: { select: { assignments: true } } },
    });
    // Gear picks only: commodity lines go out by the commodity roll, not by turns.
    const prevCount = items.filter((i) => !isCommodityItem(i)).reduce((n, i) => n + i._count.assignments, 0);
    const order = JSON.parse(session.draftOrder) as string[];
    if (snakePick(prevCount + session.skipCount, order) !== userId) {
      return { ok: false, reason: 'not_your_turn' } as const;
    }
    const item = items.find((i) => i.id === itemId);
    if (!item) return { ok: false, reason: 'not_in_session' } as const;
    if (isCommodityItem(item)) return { ok: false, reason: 'commodity' } as const;
    if (item._count.assignments > 0) return { ok: false, reason: 'already_taken' } as const;

    const pickNumber = award.pickNumber === 'position' ? prevCount : award.pickNumber;
    await tx.lootAssignment.create({
      data: { itemId, userId, username: award.username, ...(pickNumber !== undefined ? { pickNumber } : {}) },
    });
    await tx.lootDraftQueue.deleteMany({ where: { itemId, sessionId } });
    return { ok: true, prevCount } as const;
  });
}
