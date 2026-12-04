// Ending a share from Discord (v1.71.0): the AI assistant's "stop sharing" (the
// host removes an ally) and "leave" (an ally leaves an event shared with it).
// The same as the API's endShare (apps/api/src/lib/allyShares.ts): keep the two
// in step. Rules: shareEndDecision in packages/shared/src/allies.ts.

import {
  SHARE_END_DM_MAX,
  shareEndDecision,
  shareEndStatus,
  signUpsFromServer,
  type ShareEnd,
  type ShareEndRefusal,
  type ShareEndedPayload,
} from '@dem/shared';
import { prisma } from '../db.js';
import { fillFromWaitlist, lockEvent, notifyWaitlistMoves } from './waitlistService.js';
import { revokeDiscordShare } from './eventService.js';

/**
 * In one transaction holding the event row: the share becomes LEFT or REMOVED,
 * the sign-ups made from the ally's server come off the roster and the waitlist
 * moves up. Then the Discord copy is cleaned up, the people taken off are DMed
 * and the other org is told (revokeDiscordShare).
 */
export async function endShareFromDiscord(
  shareId: string,
  end: ShareEnd,
  actorUserId: string,
): Promise<{ ok: true; removedCount: number } | { ok: false; refusal: ShareEndRefusal | 'not-found' }> {
  const found = await prisma.eventGuildShare.findUnique({ where: { id: shareId }, select: { eventId: true } });
  if (!found) return { ok: false, refusal: 'not-found' };
  const eventId = found.eventId;

  const result = await prisma.$transaction(async (tx) => {
    const locked = await lockEvent(tx, eventId);
    const share = await tx.eventGuildShare.findUnique({
      where: { id: shareId },
      include: { guild: { select: { guildId: true } }, event: { select: { status: true, startTime: true } } },
    });
    if (!share || !locked) return { ok: false as const, refusal: 'not-found' as const };
    const d = shareEndDecision(share, share.event, new Date());
    if (!d.ok) return d;
    await tx.eventGuildShare.update({
      where: { id: share.id },
      data: {
        status: shareEndStatus(end),
        respondedAt: new Date(),
        respondedBy: actorUserId,
        setupAttempts: 0,
        nextSetupAt: null,
      },
    });
    const rsvps = await tx.eventRsvp.findMany({ where: { eventId }, select: { userId: true, guildId: true } });
    const removed = signUpsFromServer(rsvps, share.guild.guildId).map((r) => r.userId);
    if (removed.length) await tx.eventRsvp.deleteMany({ where: { eventId, userId: { in: removed } } });
    const moves = await fillFromWaitlist(tx, eventId, locked);
    return { ok: true as const, removed, moves };
  });
  if (!result.ok) return result;

  const ended: ShareEndedPayload = {
    end,
    alliance: false,
    actorUserId,
    removedUserIds: result.removed.slice(0, SHARE_END_DM_MAX),
    removedCount: result.removed.length,
  };
  // Clean up and tell people in the background: the member gets their answer now.
  void (async () => {
    await revokeDiscordShare(shareId, ended).catch((err) =>
      console.error(
        `[shares] Cleaning up ended share ${shareId} failed (the scheduler retries the Discord part):`,
        err,
      ),
    );
    await notifyWaitlistMoves(eventId, result.moves).catch((err) =>
      console.error(`[shares] Waitlist DMs for ${eventId} failed:`, err),
    );
  })();
  return { ok: true, removedCount: result.removed.length };
}
