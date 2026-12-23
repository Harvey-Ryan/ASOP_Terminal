// Overlay Trades tab (GET /api/desktop/trades, GET /api/me/glance/trades):
// requests on my listings and my own requests. Worked out when asked, nothing
// stored; message text is never sent. Access is the website's own rule for
// trades (routes/marketplace.ts): only trades the reader is buyer or seller
// of, signed in, no role or module check, so hiddenGuilds is always 0.
// pendingIncomingCount() and unreadByTrade() are also the website's trade
// badges (GET …/marketplace/trades/pending-count and /unread-count).

import type { Request } from 'express';
import type { Prisma } from '@prisma/client';
import {
  TAB_TRADES_DECIDED_DAYS,
  TAB_TRADES_MAX,
  type DesktopTradeRowDto,
  type DesktopTradeStatus,
  type DesktopTradesTabDto,
} from '@dem/shared';
import { prisma } from '../prisma.js';

const DAY_MS = 24 * 60 * 60_000;
const WEB_URL = () => process.env.WEB_URL ?? 'http://localhost:5173';

/** Trades on the reader's listings (as seller), in one server or all. */
const incomingWhere = (me: string, guildId?: string): Prisma.TradeWhereInput => ({
  inventoryEntry: { userId: me, ...(guildId ? { guildId } : {}) },
});
/** The reader's own requests (as buyer), made from one server or all. */
const outgoingWhere = (me: string, guildId?: string): Prisma.TradeWhereInput => ({
  buyerId: me,
  ...(guildId ? { buyerGuildId: guildId } : {}),
});

/** PENDING requests on the reader's listings (the Trades badge). */
export function pendingIncomingCount(me: string, guildId?: string): Promise<number> {
  return prisma.trade.count({ where: { ...incomingWhere(me, guildId), status: 'PENDING' } });
}

/** Messages from the other party the reader hasn't read yet, per trade id. */
export async function unreadByTrade(me: string, tradeIds: string[]): Promise<Map<string, number>> {
  if (!tradeIds.length) return new Map();
  const reads = await prisma.tradeMessageRead.findMany({ where: { userId: me, tradeId: { in: tradeIds } } });
  const readAt = new Map(reads.map((r) => [r.tradeId, r.lastReadAt]));
  const counts = await Promise.all(
    tradeIds.map((id) =>
      prisma.tradeMessage.count({
        where: {
          tradeId: id,
          senderId: { not: me },
          ...(readAt.has(id) ? { createdAt: { gt: readAt.get(id)! } } : {}),
        },
      }),
    ),
  );
  return new Map(tradeIds.map((id, i) => [id, counts[i]!]));
}

/** Unread messages across all of the reader's trades (as buyer or seller), in one server or all. */
export async function unreadTotal(me: string, guildId?: string): Promise<number> {
  const trades = await prisma.trade.findMany({
    where: { OR: [incomingWhere(me, guildId), outgoingWhere(me, guildId)] },
    select: { id: true },
  });
  let sum = 0;
  for (const n of (
    await unreadByTrade(
      me,
      trades.map((t) => t.id),
    )
  ).values())
    sum += n;
  return sum;
}

const withListing = {
  inventoryEntry: { select: { guildId: true, userId: true, username: true, itemName: true } },
  messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } },
} as const;
type TradeWithListing = Prisma.TradeGetPayload<{ include: typeof withListing }>;

/** No server list is needed (trades aren't filtered by server), so serversUnavailable is always false. */
export async function desktopTradesTab(
  _req: Request,
  discordId: string,
  now = new Date(),
): Promise<DesktopTradesTabDto> {
  // Pending of any age, plus trades decided in the last 7 days
  const recent: Prisma.TradeWhereInput = {
    OR: [{ status: 'PENDING' }, { updatedAt: { gte: new Date(now.getTime() - TAB_TRADES_DECIDED_DAYS * DAY_MS) } }],
  };
  const [incoming, outgoing, pendingIncoming, unread] = await Promise.all([
    prisma.trade.findMany({
      where: { AND: [incomingWhere(discordId), recent] },
      include: withListing,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    }),
    prisma.trade.findMany({
      where: { AND: [outgoingWhere(discordId), recent] },
      include: withListing,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: TAB_TRADES_MAX,
    }),
    pendingIncomingCount(discordId),
    unreadTotal(discordId),
  ]);
  // Requests on my listings: PENDING first, then newest
  const inShown = [...incoming]
    .sort((a, b) => Number(b.status === 'PENDING') - Number(a.status === 'PENDING'))
    .slice(0, TAB_TRADES_MAX);
  const perTrade = await unreadByTrade(
    discordId,
    [...inShown, ...outgoing].map((t) => t.id),
  );

  const row = (t: TradeWithListing, side: 'in' | 'out'): DesktopTradeRowDto => ({
    tradeId: t.id,
    guildId: t.inventoryEntry.guildId,
    itemName: t.inventoryEntry.itemName,
    quantityRequested: t.quantityRequested,
    other:
      side === 'in'
        ? { discordId: t.buyerId, username: t.buyerUsername }
        : { discordId: t.inventoryEntry.userId, username: t.inventoryEntry.username },
    status: t.status as DesktopTradeStatus,
    updatedAt: t.updatedAt.toISOString(),
    unread: perTrade.get(t.id) ?? 0,
    lastMessageAt: t.messages[0]?.createdAt.toISOString() ?? null,
    // Where the website shows it: the seller's trades in the listing's server, the buyer's in the one they asked from
    webUrl: `${WEB_URL()}/dashboard/servers/${side === 'in' ? t.inventoryEntry.guildId : t.buyerGuildId}/marketplace`,
  });

  return {
    serverNow: now.toISOString(),
    serversUnavailable: false,
    hiddenGuilds: 0,
    incoming: inShown.map((t) => row(t, 'in')),
    outgoing: outgoing.map((t) => row(t, 'out')),
    pendingIncoming,
    unreadTotal: unread,
  };
}
