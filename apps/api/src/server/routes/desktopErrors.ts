// POST /api/desktop/errors: errors from the desktop app (v1.71.0).
//
// The app sends only when the player turned error reports on (off by default)
// and is signed in; any valid token may report, so no scope and no new sign-in.
// Stored like the website's reports (source "desktop"), under the person's
// Discord id, so Your data lists and deletes them. Local account names are
// taken out of paths (scrubLocalPaths) and secrets by the recorder.

import { Router, type Request, type Response } from 'express';
import {
  DESKTOP_ERRORS_PER_MINUTE,
  cleanAppVersion,
  scrubLocalPaths,
  type ApiResponse,
  type DesktopErrorReport,
} from '@dem/shared';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import { desktopErrors } from '../../lib/errorLog.js';

export const desktopErrorsRouter = Router();

const recent = new Map<string, { start: number; count: number }>();

function allowed(key: string): boolean {
  const now = Date.now();
  const w = recent.get(key);
  if (!w || now - w.start > 60_000) {
    if (recent.size > 10_000) recent.clear();
    recent.set(key, { start: now, count: 1 });
    return true;
  }
  return ++w.count <= DESKTOP_ERRORS_PER_MINUTE;
}

const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() ? scrubLocalPaths(v).slice(0, max) : null;

desktopErrorsRouter.post('/errors', requireDesktopToken(), (req: Request, res: Response) => {
  const d = req.desktop!;
  const body = (req.body ?? {}) as Partial<DesktopErrorReport>;
  const message = str(body.message, 2_000);
  if (!message) {
    res.status(400).json({ success: false, error: 'message is required' } satisfies ApiResponse);
    return;
  }
  if (!allowed(d.tokenId)) {
    res.status(429).json({ success: false, error: 'Too many reports' } satisfies ApiResponse);
    return;
  }
  const kind = str(body.kind, 40) ?? 'error';
  desktopErrors.record({
    level: kind === 'warning' ? 'warn' : 'error',
    message,
    stack: str(body.stack, 8_000),
    ref: typeof body.ref === 'string' && /^[A-Za-z0-9-]{1,12}$/.test(body.ref) ? body.ref : null,
    userId: d.discordId,
    context: {
      kind,
      version: cleanAppVersion(body.version),
      device: d.tokenId,
      userAgent: str(req.get('user-agent'), 300),
    },
  });
  res.status(202).json({ success: true, data: null } satisfies ApiResponse);
});
