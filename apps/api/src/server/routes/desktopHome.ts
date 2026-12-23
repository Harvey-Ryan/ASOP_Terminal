// Home panels (v1.69.0), under /api/desktop (token sign-in): recent loot rolls
// and who is in game, worked out in lib/desktopHome.ts with the website's own
// checks. PUT /presence is the app's opt-in heartbeat (the one write here).

import { Router, type Request, type Response } from 'express';
import {
  cleanPresenceBody,
  desktopLootDays,
  desktopLootLimit,
  type ApiResponse,
  type DesktopLootRecentDto,
  type DesktopOrgNoticesDto,
  type DesktopPresenceDto,
  type DesktopRolesDto,
} from '@dem/shared';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import {
  desktopLootFor,
  desktopOrgNoticesFor,
  desktopPresenceFor,
  desktopRolesFor,
  writePresence,
} from '../../lib/desktopHome.js';

export const desktopHomeRouter = Router();

const failed = (res: Response, where: string, err: unknown) => {
  console.error(`[${where}] error:`, err);
  res.status(500).json({ success: false, error: 'Internal server error' } satisfies ApiResponse);
};

desktopHomeRouter.get('/loot/recent', requireDesktopToken('loot:read'), async (req: Request, res: Response) => {
  try {
    const data = await desktopLootFor(req, desktopLootDays(req.query['days']), desktopLootLimit(req.query['limit']));
    res.json({ success: true, data } satisfies ApiResponse<DesktopLootRecentDto>);
  } catch (err) {
    failed(res, 'GET desktop/loot/recent', err);
  }
});

desktopHomeRouter.get('/presence', requireDesktopToken('presence:read'), async (req: Request, res: Response) => {
  try {
    const data = await desktopPresenceFor(req);
    res.json({ success: true, data } satisfies ApiResponse<DesktopPresenceDto>);
  } catch (err) {
    failed(res, 'GET desktop/presence', err);
  }
});

// v1.73.0: the person's Discord roles per ASOP server (docs/features/desktop/home-panels.md).
desktopHomeRouter.get('/roles', requireDesktopToken('roles:read'), async (req: Request, res: Response) => {
  try {
    const data = await desktopRolesFor(req);
    res.json({ success: true, data } satisfies ApiResponse<DesktopRolesDto>);
  } catch (err) {
    failed(res, 'GET desktop/roles', err);
  }
});

// v1.77.0: the main-menu notice and hangout of the person's servers (docs/features/desktop/org-notices.md).
desktopHomeRouter.get('/org-notices', requireDesktopToken('events:read'), async (req: Request, res: Response) => {
  try {
    const data = await desktopOrgNoticesFor(req);
    res.json({ success: true, data } satisfies ApiResponse<DesktopOrgNoticesDto>);
  } catch (err) {
    failed(res, 'GET desktop/org-notices', err);
  }
});

desktopHomeRouter.put('/presence', requireDesktopToken('presence:write'), async (req: Request, res: Response) => {
  const body = cleanPresenceBody(req.body);
  if (!body) {
    res.status(400).json({ success: false, error: 'Send inGame and sharing (true or false)' } satisfies ApiResponse);
    return;
  }
  try {
    const now = new Date();
    const r = await writePresence(req.desktop!.discordId, req.desktop!.tokenId, body, now);
    res.json({ success: true, data: { serverNow: now.toISOString(), ...r } } satisfies ApiResponse);
  } catch (err) {
    failed(res, 'PUT desktop/presence', err);
  }
});
