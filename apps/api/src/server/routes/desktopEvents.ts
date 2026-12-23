// Overlay Events tab (v1.68.0), under /api/desktop (token sign-in).
// GET /events lists what the person sees (lib/desktopEvents.ts). Signing up,
// maybe, leaving and waitlists run the website's own handlers
// (routes/events.ts), at the same paths under /api/desktop/guilds/…, so the
// roster rules, row locks, waitlist moves and bot notices are one piece of code.

import { Router, type NextFunction, type Request, type Response } from 'express';
import { desktopEventDays, type ApiResponse, type DesktopEventsDto } from '@dem/shared';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import { auditDesktopCall } from '../../lib/desktopWrites.js';
import { assertModuleEnabled } from '../../lib/assertModuleEnabled.js';
import { desktopEventsFor } from '../../lib/desktopEvents.js';
import { deleteRsvp, deleteWaitlist, putRsvp, putWaitlist } from './events.js';

export const desktopEventsRouter = Router();

desktopEventsRouter.get('/events', requireDesktopToken('events:read'), async (req: Request, res: Response) => {
  try {
    const data = await desktopEventsFor(req, desktopEventDays(req.query['days']));
    res.json({ success: true, data } satisfies ApiResponse<DesktopEventsDto>);
  } catch (err) {
    console.error('[GET desktop/events] error:', err);
    res.status(500).json({ success: false, error: 'Internal server error' } satisfies ApiResponse);
  }
});

/** The website's handlers check who may see the event; this adds the server's Event Bot switch. */
async function eventsModuleOn(req: Request, res: Response, next: NextFunction): Promise<void> {
  const { guildId } = req.params as { guildId: string };
  if (!(await assertModuleEnabled(guildId, 'eventBotEnabled'))) {
    res.status(404).json({ success: false, error: 'Events are off in that server' } satisfies ApiResponse);
    return;
  }
  next();
}

// Each attempt is also written to DesktopActionLog (overlay-tabs.md "Writes"), answers unchanged.
const write = (action: string) => [
  requireDesktopToken('events:write'),
  auditDesktopCall(action, 'event', 'eventId'),
  eventsModuleOn,
];
desktopEventsRouter.put('/guilds/:guildId/events/:eventId/rsvp', ...write('event.rsvp.put'), putRsvp);
desktopEventsRouter.delete('/guilds/:guildId/events/:eventId/rsvp', ...write('event.rsvp.delete'), deleteRsvp);
desktopEventsRouter.put('/guilds/:guildId/events/:eventId/waitlist', ...write('event.waitlist.put'), putWaitlist);
desktopEventsRouter.delete(
  '/guilds/:guildId/events/:eventId/waitlist',
  ...write('event.waitlist.delete'),
  deleteWaitlist,
);
