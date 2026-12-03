// Overlay tabs, reads only (docs/features/desktop/overlay-tabs.md): one read per
// area, built in lib/desktopTabs/<area>.ts with the website's own checks.
//   /api/desktop/loot|trades|jobs     desktop token (loot:read, market:read, jobs:read)
//   /api/me/glance/loot|trades|jobs   the website's cookie session
// Both mounts run the same handler and answer the same body. Off unless
// DESKTOP_TABS=on: then 404 { code: 'not_enabled' }, before any sign-in check,
// and the app hides the tab.

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { desktopTabsOn, type ApiResponse, type DesktopScope } from '@dem/shared';
import { prisma } from '../../lib/prisma.js';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { desktopLootTab } from '../../lib/desktopTabs/loot.js';
import { desktopTradesTab } from '../../lib/desktopTabs/trades.js';
import { desktopJobsTab } from '../../lib/desktopTabs/jobs.js';

type Build = (req: Request, discordId: string) => Promise<object>;

const AREAS: { path: string; scope: DesktopScope; build: Build }[] = [
  { path: '/loot', scope: 'loot:read', build: desktopLootTab },
  { path: '/trades', scope: 'market:read', build: desktopTradesTab },
  { path: '/jobs', scope: 'jobs:read', build: desktopJobsTab },
];

function flagOn(_req: Request, res: Response, next: NextFunction): void {
  if (!desktopTabsOn(process.env)) {
    res.status(404).json({ success: false, error: 'Not enabled', code: 'not_enabled' } satisfies ApiResponse & {
      code: string;
    });
    return;
  }
  next();
}

/** One handler for both mounts: the token's person, or the signed-in one. */
function tabHandler(area: string, build: Build): RequestHandler {
  return async (req, res) => {
    try {
      let discordId = req.desktop?.discordId;
      if (!discordId) {
        const u = await prisma.user.findUnique({ where: { id: req.session.userId! }, select: { discordId: true } });
        if (!u) {
          res.status(401).json({ success: false, error: 'Unauthorized' } satisfies ApiResponse);
          return;
        }
        discordId = u.discordId;
      }
      const data = await build(req, discordId);
      res.json({ success: true, data } satisfies ApiResponse);
    } catch (err) {
      console.error(`[GET tabs/${area}] error:`, err);
      res.status(500).json({ success: false, error: 'Internal server error' } satisfies ApiResponse);
    }
  };
}

/** Under /api/desktop (token sign-in). */
export const desktopTabsRouter = Router();
/** Mounted at /api/me/glance (cookie session). */
export const glanceRouter = Router();

for (const a of AREAS) {
  const handler = tabHandler(a.path.slice(1), a.build);
  desktopTabsRouter.get(a.path, flagOn, requireDesktopToken(a.scope), handler);
  glanceRouter.get(a.path, flagOn, requireAuth, handler);
}
