// Desktop link (v1.66.0): alerts for a person's desktop overlay, worked out
// when asked (nothing is queued). Ids, lead times and expiries are in
// packages/shared/src/desktop.ts. An alert the person dismissed on any device
// (OverlayAlertAck) is left out, and so is a kind they switched off.

import {
  ALERT_ACK_KEEP_MS,
  EVENT_ALERT_AFTER_MS,
  EVENT_ALERT_LEAD_MS,
  LOOT_ALERT_TTL_MS,
  OVERLAY_PREF_FOR,
  TRADE_ALERT_TTL_MS,
  eventAlertDue,
  eventAlertExpiresAt,
  eventAlertVersion,
  overlayAlertId,
  type OverlayAlertDto,
  type OverlayAlertKind,
} from '@dem/shared';
import { prisma } from './prisma.js';

const WEB_URL = () => process.env.WEB_URL ?? 'http://localhost:5173';

type Prefs = Record<(typeof OVERLAY_PREF_FOR)[OverlayAlertKind], boolean>;

async function overlayPrefs(userId: string): Promise<Prefs> {
  const p = await prisma.userNotificationPrefs.findUnique({ where: { userId } });
  // Defaults match the schema's: event reminders on, the rest off.
  return {
    overlayEventStarting: p?.overlayEventStarting ?? true,
    overlayTradeRequest: p?.overlayTradeRequest ?? false,
    overlayLootOpen: p?.overlayLootOpen ?? false,
  };
}

/** Every alert the person should see now, oldest first. */
export async function overlayAlertsFor(
  userId: string,
  discordId: string,
  now = new Date(),
): Promise<OverlayAlertDto[]> {
  const prefs = await overlayPrefs(userId);
  const out: OverlayAlertDto[] = [];
  const t = now.getTime();

  if (prefs.overlayEventStarting) {
    // Events they said yes to (not maybe), starting within the lead time or just started.
    const rsvps = await prisma.eventRsvp.findMany({
      where: {
        userId: discordId,
        tentative: false,
        event: {
          startTime: { gte: new Date(t - EVENT_ALERT_AFTER_MS), lte: new Date(t + EVENT_ALERT_LEAD_MS) },
          status: { notIn: ['COMPLETED', 'CANCELLED', 'ENDED'] },
        },
      },
      select: {
        event: { select: { id: true, name: true, guildId: true, startTime: true, endTime: true, status: true } },
      },
    });
    // The same phase rule as the Events tab (eventPhase, v1.68.0), so the two never disagree.
    for (const { event: e } of rsvps) {
      if (!eventAlertDue(e, now)) continue;
      out.push({
        id: overlayAlertId('event.starting', e.id, eventAlertVersion(e.startTime)),
        kind: 'event.starting',
        title: e.name.slice(0, 120),
        body: 'Starts soon',
        guildId: e.guildId,
        at: e.startTime.toISOString(),
        expiresAt: new Date(eventAlertExpiresAt(e)).toISOString(),
        url: `${WEB_URL()}/dashboard/servers/${e.guildId}`,
      });
    }
  }

  if (prefs.overlayTradeRequest) {
    const trades = await prisma.trade.findMany({
      where: {
        status: 'PENDING',
        createdAt: { gte: new Date(t - TRADE_ALERT_TTL_MS) },
        inventoryEntry: { userId: discordId },
      },
      select: {
        id: true,
        createdAt: true,
        buyerUsername: true,
        buyerGuildId: true,
        inventoryEntry: { select: { itemName: true } },
      },
    });
    for (const tr of trades) {
      out.push({
        id: overlayAlertId('trade.request', tr.id, '1'),
        kind: 'trade.request',
        title: `Trade request: ${tr.inventoryEntry.itemName}`.slice(0, 120),
        body: `From ${tr.buyerUsername}`.slice(0, 120),
        guildId: tr.buyerGuildId,
        at: tr.createdAt.toISOString(),
        expiresAt: new Date(tr.createdAt.getTime() + TRADE_ALERT_TTL_MS).toISOString(),
        url: `${WEB_URL()}/dashboard/servers/${tr.buyerGuildId}/marketplace`,
      });
    }
  }

  if (prefs.overlayLootOpen) {
    // Open loot sessions of events they said yes to, opened in the last two hours.
    const sessions = await prisma.lootSession.findMany({
      where: { status: 'OPEN', eventId: { not: null }, createdAt: { gte: new Date(t - LOOT_ALERT_TTL_MS) } },
      select: { id: true, eventId: true, guildId: true, createdAt: true },
    });
    if (sessions.length) {
      const mine = await prisma.eventRsvp.findMany({
        where: { userId: discordId, tentative: false, eventId: { in: sessions.map((s) => s.eventId!) } },
        select: { eventId: true, event: { select: { name: true } } },
      });
      const names = new Map(mine.map((m) => [m.eventId, m.event.name]));
      for (const s of sessions) {
        const name = names.get(s.eventId!);
        if (name === undefined) continue;
        out.push({
          id: overlayAlertId('loot.open', s.id, '1'),
          kind: 'loot.open',
          title: `Loot is open: ${name}`.slice(0, 120),
          body: 'Pick or roll on the website',
          guildId: s.guildId,
          at: s.createdAt.toISOString(),
          expiresAt: new Date(s.createdAt.getTime() + LOOT_ALERT_TTL_MS).toISOString(),
          url: `${WEB_URL()}/dashboard/servers/${s.guildId}/events/${s.eventId}/loot`,
        });
      }
    }
  }

  const acked = new Set(
    (
      await prisma.overlayAlertAck.findMany({
        where: { discordId, alertId: { in: out.map((a) => a.id) } },
        select: { alertId: true },
      })
    ).map((a) => a.alertId),
  );
  return out
    .filter((a) => !acked.has(a.id) && Date.parse(a.expiresAt) > t)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Dismisses an alert on every device. Acks older than any alert can live are cleared now and then. */
export async function ackOverlayAlert(discordId: string, alertId: string, deviceId: string | null): Promise<void> {
  await prisma.overlayAlertAck.upsert({
    where: { discordId_alertId: { discordId, alertId } },
    create: { discordId, alertId, deviceId },
    update: {},
  });
  if (Math.random() < 0.05)
    await prisma.overlayAlertAck.deleteMany({ where: { ackedAt: { lt: new Date(Date.now() - ALERT_ACK_KEEP_MS) } } });
}
