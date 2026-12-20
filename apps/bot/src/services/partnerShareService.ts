// Partner API (v1.80.0): a repeating event's next occurrence keeps the
// previous one's partner shares, both kinds: shared (PICK partners keep
// seeing the series) and removed (a partner taken off stays off for the rest
// of the series, in AUTO mode too). Rules: docs/features/partners/partner-api.md.

import { prisma } from '../db.js';

export async function carryPartnerShares(previousEventId: string, nextEventId: string): Promise<number> {
  const shares = await prisma.partnerEventShare.findMany({
    where: { eventId: previousEventId, partner: { status: 'ACTIVE' } },
    select: { partnerId: true, status: true },
  });
  if (!shares.length) return 0;
  const made = await prisma.partnerEventShare.createMany({
    data: shares.map((s) => ({ eventId: nextEventId, partnerId: s.partnerId, status: s.status })),
    skipDuplicates: true,
  });
  return made.count;
}
