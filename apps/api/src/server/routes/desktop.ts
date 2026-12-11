// Desktop link (v1.66.0): the API desktop apps (Smart Citizen) talk to, at
// /api/desktop. Mounted before the cookie session (server/app.ts): everything
// here is either public (starting a sign-in) or needs a desktop token
// (lib/desktopAuth.ts). The website's side (approving a code, listing and
// signing out devices) is routes/desktopLink.ts, on the cookie session.

import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import {
  DESKTOP_SCOPES,
  DEVICE_CODE_TTL_MS,
  DEVICE_POLL_INTERVAL_S,
  MAX_DESKTOP_DEVICES,
  cleanAppVersion,
  cleanDeviceLabel,
  desktopWebLinkOn,
  userCodeFrom,
  type ApiResponse,
  type DeviceLinkStartDto,
  type DesktopMeDto,
  type DesktopWebLinkDto,
} from '@dem/shared';
import { prisma } from '../../lib/prisma.js';
import { newDesktopSecret, requireDesktopToken, sha256 } from '../../lib/desktopAuth.js';
import { rateLimitKey } from '../app.js';
import { desktopBlueprintsRouter } from './desktopBlueprints.js';
import { desktopAlertsRouter } from './desktopAlerts.js';
import { desktopEventsRouter } from './desktopEvents.js';
import { desktopHomeRouter } from './desktopHome.js';
import { desktopHelpRouter } from './desktopHelp.js';
import { desktopPartyRouter } from './desktopParty.js';
import { desktopModelsRouter } from './desktopModels.js';
import { desktopTabsRouter } from './desktopTabs.js';
import { desktopWritesRouter } from './desktopWrites.js';
import { desktopErrorsRouter } from './desktopErrors.js';
import { publicAccess, serverAccess } from '../../lib/desktopHome.js';
import { createWebLink } from '../../lib/desktopWebLink.js';
import {
  DESKTOP_APPS,
  DESKTOP_APP_CHANNELS,
  desktopAppFeed,
  type DesktopAppChannel,
} from '../../lib/desktopAppFeed.js';

export const desktopRouter = Router();

const fail = (res: Response, status: number, error: string) =>
  res.status(status).json({ success: false, error } satisfies ApiResponse);

// Limits apply in production only, like the rest of the API.
if (process.env.NODE_ENV === 'production') {
  const message = { success: false, error: 'Too many requests, please try again later' };
  // Starting sign-ins and polling for them, by address (nobody is signed in yet).
  desktopRouter.use(
    '/device',
    rateLimit({ windowMs: 15 * 60_000, max: 300, keyGenerator: rateLimitKey, standardHeaders: true, message }),
  );
  // Everything else, per token (falls back to the address).
  desktopRouter.use(
    rateLimit({
      windowMs: 15 * 60_000,
      max: 600,
      keyGenerator: (req) => {
        const h = req.headers.authorization;
        return h?.startsWith('Bearer ') ? `tok:${sha256(h.slice(7))}` : rateLimitKey(req);
      },
      standardHeaders: true,
      message,
    }),
  );
}

const WEB_URL = () => process.env.WEB_URL ?? 'http://localhost:5173';

// ── POST /api/desktop/device/start { label, appVersion } ─────────────────────
// The app shows userCode (and verifyUrl) and keeps deviceCode to poll with.

desktopRouter.post('/device/start', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { label?: unknown; appVersion?: unknown };
  const deviceCode = newDesktopSecret('asopdc_');
  const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_MS);
  // Clear out expired codes now and then (cheap, indexed).
  await prisma.deviceAuthRequest.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  for (let attempt = 0; attempt < 5; attempt++) {
    const userCode = userCodeFrom(crypto.randomBytes(8));
    try {
      await prisma.deviceAuthRequest.create({
        data: {
          deviceCodeHash: sha256(deviceCode),
          userCode,
          label: cleanDeviceLabel(body.label),
          appVersion: cleanAppVersion(body.appVersion),
          expiresAt,
        },
      });
      res.json({
        success: true,
        data: {
          deviceCode,
          userCode,
          verifyUrl: `${WEB_URL()}/dashboard/link?code=${encodeURIComponent(userCode)}`,
          expiresIn: Math.round(DEVICE_CODE_TTL_MS / 1000),
          interval: DEVICE_POLL_INTERVAL_S,
        },
      } satisfies ApiResponse<DeviceLinkStartDto>);
      return;
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2002') throw err; // a code clash: try another
    }
  }
  fail(res, 503, 'Could not make a sign-in code, try again');
});

// ── POST /api/desktop/device/token { deviceCode } ────────────────────────────
// 428 pending (keep polling), 403 denied, 410 expired or already used; 200
// hands over the token once.

desktopRouter.post('/device/token', async (req: Request, res: Response) => {
  const deviceCode = (req.body as { deviceCode?: unknown } | undefined)?.deviceCode;
  if (typeof deviceCode !== 'string' || deviceCode.length > 200) {
    fail(res, 400, 'Send deviceCode');
    return;
  }
  const hash = sha256(deviceCode);
  const result = await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "DeviceAuthRequest" WHERE "deviceCodeHash" = ${hash} FOR UPDATE`;
    if (!row) return { status: 410 as const, error: 'That sign-in code expired. Start again from the app.' };
    const r = await tx.deviceAuthRequest.findUniqueOrThrow({ where: { id: row.id } });
    if (r.expiresAt.getTime() < Date.now() || r.status === 'USED')
      return { status: 410 as const, error: 'That sign-in code expired. Start again from the app.' };
    if (r.status === 'DENIED') return { status: 403 as const, error: 'Sign-in was refused on the ASOP website.' };
    if (r.status !== 'APPROVED' || !r.approvedByUserId) return { status: 428 as const, error: 'authorization_pending' };

    // Oldest devices beyond the limit are signed out.
    const live = await tx.desktopToken.findMany({
      where: { userId: r.approvedByUserId, revokedAt: null },
      orderBy: { lastUsedAt: 'desc' },
      select: { id: true },
    });
    const drop = live.slice(MAX_DESKTOP_DEVICES - 1).map((t) => t.id);
    if (drop.length) await tx.desktopToken.updateMany({ where: { id: { in: drop } }, data: { revokedAt: new Date() } });

    const token = newDesktopSecret();
    const created = await tx.desktopToken.create({
      data: {
        userId: r.approvedByUserId,
        tokenHash: sha256(token),
        scopes: JSON.stringify(DESKTOP_SCOPES),
        label: r.label,
        appVersion: r.appVersion,
      },
      include: { user: { select: { discordId: true, username: true, globalName: true } } },
    });
    await tx.deviceAuthRequest.update({ where: { id: r.id }, data: { status: 'USED' } });
    return {
      status: 200 as const,
      data: {
        token,
        deviceId: created.id,
        scopes: [...DESKTOP_SCOPES],
        discordId: created.user.discordId,
        username: created.user.globalName ?? created.user.username,
      },
    };
  });
  if (result.status !== 200) {
    fail(res, result.status, result.error);
    return;
  }
  res.json({ success: true, data: result.data } satisfies ApiResponse);
});

// ── GET /api/desktop/me ──────────────────────────────────────────────────────
// Since v1.69.0 also `access`: the person's tier and module switches in each of
// their ASOP servers (lib/desktopHome.ts), so the app's Home can say why a
// panel is locked.

desktopRouter.get('/me', requireDesktopToken(), async (req: Request, res: Response) => {
  const d = req.desktop!;
  try {
    const { servers, unavailable } = await serverAccess(req);
    res.json({
      success: true,
      data: {
        discordId: d.discordId,
        username: d.username,
        deviceId: d.tokenId,
        scopes: d.scopes,
        access: publicAccess(servers),
        serversUnavailable: unavailable,
      },
    } satisfies ApiResponse<DesktopMeDto>);
  } catch (err) {
    console.error('[GET desktop/me] error:', err);
    res.status(500).json({ success: false, error: 'Internal server error' } satisfies ApiResponse);
  }
});

// ── POST /api/desktop/sign-out ───────────────────────────────────────────────
// The app's own "Sign out": the token stops working at once.

desktopRouter.post('/sign-out', requireDesktopToken(), async (req: Request, res: Response) => {
  await prisma.desktopToken.update({ where: { id: req.desktop!.tokenId }, data: { revokedAt: new Date() } });
  res.json({ success: true } satisfies ApiResponse);
});

// ── POST /api/desktop/web-link { path } ──────────────────────────────────────
// One login (v1.70.0): a one-time code the app turns into
// <site>/api/auth/desktop-link?code=…, so "Open on website" lands signed in
// (lib/desktopWebLink.ts). The app builds the address; only the code comes
// from here. Off (404 not_enabled) unless DESKTOP_WEB_LINK=on.

desktopRouter.post(
  '/web-link',
  (_req: Request, res: Response, next) => {
    if (desktopWebLinkOn(process.env)) return next();
    res.status(404).json({ success: false, error: 'Not enabled', code: 'not_enabled' } satisfies ApiResponse & {
      code: string;
    });
  },
  requireDesktopToken('web:link'),
  async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { path?: unknown };
      const link = await createWebLink(req.desktop!.tokenId, body.path);
      res.json({
        success: true,
        data: { code: link.code, path: link.path, expiresAt: link.expiresAt.toISOString() },
      } satisfies ApiResponse<DesktopWebLinkDto>);
    } catch (err) {
      console.error('[POST desktop/web-link] error:', err);
      fail(res, 500, 'Internal server error');
    }
  },
);

// ── GET /api/desktop/app/latest?app=asop-overlay&channel=stable ──────────────
// Public: the signed update manifest of the newest published release
// (lib/desktopAppFeed.ts), or { release: null }. The app checks the signature.

desktopRouter.get('/app/latest', async (req: Request, res: Response) => {
  const app = typeof req.query['app'] === 'string' ? req.query['app'] : '';
  const channel = (typeof req.query['channel'] === 'string' ? req.query['channel'] : 'stable') as DesktopAppChannel;
  if (!Object.hasOwn(DESKTOP_APPS, app)) return fail(res, 404, 'Unknown app');
  if (!DESKTOP_APP_CHANNELS.includes(channel)) return fail(res, 400, 'Unknown channel');
  try {
    const answer = await desktopAppFeed(app, channel);
    res.set('Cache-Control', 'public, max-age=300');
    res.json(answer);
  } catch {
    fail(res, 503, 'Update feed unavailable, try again later');
  }
});

desktopRouter.use(desktopBlueprintsRouter);
desktopRouter.use(desktopAlertsRouter);
desktopRouter.use(desktopEventsRouter);
desktopRouter.use(desktopHomeRouter);
desktopRouter.use(desktopHelpRouter);
desktopRouter.use(desktopPartyRouter);
desktopRouter.use(desktopModelsRouter);
desktopRouter.use(desktopTabsRouter);
desktopRouter.use(desktopWritesRouter);
desktopRouter.use(desktopErrorsRouter);

// Anything else under /api/desktop: a JSON 404, never the website.
desktopRouter.use((_req: Request, res: Response) => fail(res, 404, 'Not found'));
