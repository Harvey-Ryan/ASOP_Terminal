// Help calls (v1.74.0), under /api/desktop (token sign-in), built in
// lib/desktopHelp.ts (docs/features/desktop/help-calls.md). Off unless
// DESKTOP_HELP=on: then 404 { code: 'not_enabled' }, before any sign-in check,
// and the app hides help calls.

import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  cleanHelpBody,
  desktopHelpOn,
  type ApiResponse,
  type DesktopHelpCallDto,
  type DesktopHelpDto,
  type DesktopHelpOpenDto,
} from '@dem/shared';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import { HelpError, cancelHelp, desktopHelpFor, onItHelp, openHelp, updateHelp } from '../../lib/desktopHelp.js';

export const desktopHelpRouter = Router();

type Coded = ApiResponse & { code?: string };

function flagOn(_req: Request, res: Response, next: NextFunction): void {
  if (!desktopHelpOn(process.env)) {
    res.status(404).json({ success: false, error: 'Not enabled', code: 'not_enabled' } satisfies Coded);
    return;
  }
  next();
}

const failed = (res: Response, where: string, err: unknown) => {
  if (err instanceof HelpError) {
    res.status(err.status).json({ success: false, error: err.message, code: err.code } satisfies Coded);
    return;
  }
  console.error(`[${where}] error:`, err);
  res.status(500).json({ success: false, error: 'Internal server error' } satisfies ApiResponse);
};

const badBody = (res: Response) =>
  res.status(400).json({ success: false, error: 'Send a JSON object' } satisfies ApiResponse);

desktopHelpRouter.get('/help', flagOn, requireDesktopToken('help:read'), async (req: Request, res: Response) => {
  try {
    const data = await desktopHelpFor(req);
    res.json({ success: true, data } satisfies ApiResponse<DesktopHelpDto>);
  } catch (err) {
    failed(res, 'GET desktop/help', err);
  }
});

desktopHelpRouter.post('/help', flagOn, requireDesktopToken('help:write'), async (req: Request, res: Response) => {
  const body = cleanHelpBody(req.body ?? {});
  if (!body) return void badBody(res);
  try {
    const d = req.desktop!;
    const data = await openHelp({ discordId: d.discordId, username: d.username }, body);
    res.json({ success: true, data } satisfies ApiResponse<DesktopHelpOpenDto>);
  } catch (err) {
    failed(res, 'POST desktop/help', err);
  }
});

desktopHelpRouter.patch('/help', flagOn, requireDesktopToken('help:write'), async (req: Request, res: Response) => {
  const body = cleanHelpBody(req.body ?? {});
  if (!body) return void badBody(res);
  try {
    const now = new Date();
    const call = await updateHelp(req.desktop!.discordId, body, now);
    res.json({ success: true, data: { serverNow: now.toISOString(), call } } satisfies ApiResponse<{
      serverNow: string;
      call: DesktopHelpCallDto | null;
    }>);
  } catch (err) {
    failed(res, 'PATCH desktop/help', err);
  }
});

desktopHelpRouter.delete('/help', flagOn, requireDesktopToken('help:write'), async (req: Request, res: Response) => {
  try {
    const cancelled = await cancelHelp(req.desktop!.discordId);
    res.json({ success: true, data: { cancelled } } satisfies ApiResponse<{ cancelled: boolean }>);
  } catch (err) {
    failed(res, 'DELETE desktop/help', err);
  }
});

desktopHelpRouter.post(
  '/help/:id/onit',
  flagOn,
  requireDesktopToken('help:write'),
  async (req: Request, res: Response) => {
    try {
      const data = await onItHelp(req, String(req.params['id']));
      res.json({ success: true, data } satisfies ApiResponse<DesktopHelpCallDto>);
    } catch (err) {
      failed(res, 'POST desktop/help/onit', err);
    }
  },
);
