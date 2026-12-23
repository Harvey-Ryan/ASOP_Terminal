// Desktop link (v1.66.0): overlay alerts, under /api/desktop (token sign-in).
// GET /alerts lists what to show now; POST /alerts/ack dismisses one on every
// device; GET /alerts/stream says "fetch again" when a loot session changes in
// one of the person's servers, or (v1.68.0) an event or sign-up there. Time-based alerts (an event starting) come from
// the app's regular fetch (every 60 s), not the stream.

import { Router, type Request, type Response } from 'express';
import { HELP_TOPIC, isOverlayAlertId, streamNotice, type ApiResponse, type OverlayAlertDto } from '@dem/shared';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import { ackOverlayAlert, overlayAlertsFor } from '../../lib/overlayAlerts.js';
import { ensureListening, subscribe } from '../../lib/live.js';
import { getUserGuilds } from '../../lib/userGuilds.js';

export const desktopAlertsRouter = Router();

const PING_MS = 25_000;
/** The app reconnects after this; keeps a stream from outliving a revoked token for long. */
const STREAM_MAX_MS = 30 * 60_000;

desktopAlertsRouter.get('/alerts', requireDesktopToken('alerts:read'), async (req: Request, res: Response) => {
  const d = req.desktop!;
  const now = new Date();
  const alerts = await overlayAlertsFor(d.userId, d.discordId, now);
  // serverNow (v1.68.0): ASOP's clock, so the app can correct a PC clock that's off.
  res.json({ success: true, data: alerts, serverNow: now.toISOString() } satisfies ApiResponse<OverlayAlertDto[]> & {
    serverNow: string;
  });
});

desktopAlertsRouter.post('/alerts/ack', requireDesktopToken('alerts:read'), async (req: Request, res: Response) => {
  const id = (req.body as { id?: unknown } | undefined)?.id;
  if (!isOverlayAlertId(id)) {
    res.status(400).json({ success: false, error: 'Send id' } satisfies ApiResponse);
    return;
  }
  await ackOverlayAlert(req.desktop!.discordId, id, req.desktop!.tokenId);
  res.json({ success: true } satisfies ApiResponse);
});

desktopAlertsRouter.get('/alerts/stream', requireDesktopToken('alerts:read'), async (req: Request, res: Response) => {
  let guildIds: string[] = [];
  try {
    guildIds = (await getUserGuilds(req.desktop!.userId, 30 * 60_000)).map((g) => g.id);
  } catch {
    // Discord busy: no server topics now; the app's 60 s fetch still runs.
  }
  if (!(await ensureListening())) {
    res.status(503).json({ success: false, error: 'Live updates are unavailable right now' } satisfies ApiResponse);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 15000\nevent: ready\ndata: {}\n\n');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    clearTimeout(limit);
    unsubscribe();
    res.end();
  };
  // A notice says what changed only by kind (loot, events: v1.72.0), never the data; the app
  // refetches those parts through the normal, checked routes.
  const unsubscribe = subscribe(
    // events-guild (v1.68.0): the Events tab refetches too.
    // help (v1.74.0): every help call change, for tokens that may read help calls; who may see
    // which call is checked when the app refetches.
    [
      ...guildIds.flatMap((g) => [`loot-guild:${g}`, `events-guild:${g}`]),
      ...(req.desktop!.scopes.includes('help:read') ? [HELP_TOPIC] : []),
      // party (v1.75.0): this person's party or an ask for them changed.
      ...(req.desktop!.scopes.includes('party:read') ? [`party-me:${req.desktop!.discordId}`] : []),
    ],
    (topics) => {
      if (!closed) res.write(`data: ${streamNotice(topics)}\n\n`);
    },
    close,
  );
  const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
  const limit = setTimeout(close, STREAM_MAX_MS);
  req.on('close', close);
});
