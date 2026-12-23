// Desktop link (v1.66.0): the website's side, on the cookie session.
//   GET  /api/me/devices                 signed-in devices
//   DELETE /api/me/devices/:id           sign one out
//   GET  /api/me/devices/pending/:code   what is asking to sign in (to confirm)
//   POST /api/me/devices/approve         { userCode, approve }
//   GET/PUT /api/me/blueprint-sharing    servers their synced blueprints are hidden from
//   GET/PUT /api/me/overlay-prefs        which overlay alerts they get
//   GET  /api/me/desktop-actions         what their apps did as them (last 20, DesktopActionLog)

import { Router, type Request, type Response } from 'express';
import {
  DESKTOP_ACTIONS_LISTED,
  normalizeUserCode,
  parseScopes,
  type ApiResponse,
  type DesktopActionDto,
  type DesktopDeviceDto,
  type PendingDeviceDto,
} from '@dem/shared';
import { prisma } from '../../lib/prisma.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { hiddenBlueprintGuilds } from '../../lib/ownedBlueprints.js';

export const desktopLinkRouter = Router();

const fail = (res: Response, status: number, error: string) =>
  res.status(status).json({ success: false, error } satisfies ApiResponse);

desktopLinkRouter.get('/me/devices', requireAuth, async (req: Request, res: Response) => {
  const rows = await prisma.desktopToken.findMany({
    where: { userId: req.session.userId!, revokedAt: null },
    orderBy: { lastUsedAt: 'desc' },
  });
  const data: DesktopDeviceDto[] = rows.map((r) => ({
    id: r.id,
    label: r.label,
    appVersion: r.appVersion,
    scopes: parseScopes(r.scopes),
    createdAt: r.createdAt.toISOString(),
    lastUsedAt: r.lastUsedAt.toISOString(),
  }));
  res.json({ success: true, data } satisfies ApiResponse<DesktopDeviceDto[]>);
});

// Recent actions from your apps (overlay writes and sign-ups), newest first, refusals included.
desktopLinkRouter.get('/me/desktop-actions', requireAuth, async (req: Request, res: Response) => {
  const me = await prisma.user.findUnique({ where: { id: req.session.userId! }, select: { discordId: true } });
  if (!me) return fail(res, 401, 'Unauthorized');
  const rows = await prisma.desktopActionLog.findMany({
    where: { discordId: me.discordId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: DESKTOP_ACTIONS_LISTED,
  });
  const devices = await prisma.desktopToken.findMany({
    where: { userId: req.session.userId!, id: { in: [...new Set(rows.map((r) => r.tokenId))] } },
    select: { id: true, label: true },
  });
  const label = new Map(devices.map((d) => [d.id, d.label]));
  const data: DesktopActionDto[] = rows.map((r) => ({
    id: r.id,
    at: r.createdAt.toISOString(),
    action: r.action,
    result: r.result,
    httpStatus: r.httpStatus,
    device: label.get(r.tokenId) ?? null,
    ref: r.ref,
  }));
  res.json({ success: true, data } satisfies ApiResponse<DesktopActionDto[]>);
});

desktopLinkRouter.delete('/me/devices/:id', requireAuth, async (req: Request, res: Response) => {
  const { count } = await prisma.desktopToken.updateMany({
    where: { id: String(req.params['id']), userId: req.session.userId!, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (!count) return fail(res, 404, 'Device not found');
  res.json({ success: true } satisfies ApiResponse);
});

async function pendingByCode(code: unknown) {
  const userCode = normalizeUserCode(code);
  if (!userCode) return null;
  const r = await prisma.deviceAuthRequest.findUnique({ where: { userCode } });
  if (!r || r.status !== 'PENDING' || r.expiresAt.getTime() < Date.now()) return null;
  return r;
}

desktopLinkRouter.get('/me/devices/pending/:code', requireAuth, async (req: Request, res: Response) => {
  const r = await pendingByCode(req.params['code']);
  if (!r) return fail(res, 404, "That code isn't waiting to sign in. Check it, or start again from the app.");
  res.json({
    success: true,
    data: {
      userCode: r.userCode,
      label: r.label,
      appVersion: r.appVersion,
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
    },
  } satisfies ApiResponse<PendingDeviceDto>);
});

desktopLinkRouter.post('/me/devices/approve', requireAuth, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { userCode?: unknown; approve?: unknown };
  if (typeof body.approve !== 'boolean') return fail(res, 400, 'Send approve (true or false)');
  const r = await pendingByCode(body.userCode);
  if (!r) return fail(res, 404, "That code isn't waiting to sign in. Check it, or start again from the app.");
  // Only a still-pending code changes, so two approvals can't race.
  const { count } = await prisma.deviceAuthRequest.updateMany({
    where: { id: r.id, status: 'PENDING' },
    data: { status: body.approve ? 'APPROVED' : 'DENIED', approvedByUserId: req.session.userId! },
  });
  if (!count) return fail(res, 409, 'That code was already answered.');
  res.json({ success: true } satisfies ApiResponse);
});

async function discordIdOf(req: Request): Promise<string> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.session.userId! }, select: { discordId: true } });
  return u.discordId;
}

desktopLinkRouter.get('/me/blueprint-sharing', requireAuth, async (req: Request, res: Response) => {
  const d = await discordIdOf(req);
  const count = await prisma.ownedBlueprint.count({ where: { discordId: d, owned: true } });
  res.json({
    success: true,
    data: { hiddenGuildIds: await hiddenBlueprintGuilds(d), ownedCount: count },
  } satisfies ApiResponse);
});

desktopLinkRouter.put('/me/blueprint-sharing', requireAuth, async (req: Request, res: Response) => {
  const ids = (req.body as { hiddenGuildIds?: unknown } | undefined)?.hiddenGuildIds;
  if (!Array.isArray(ids) || ids.length > 200 || !ids.every((x) => typeof x === 'string' && /^\d{5,25}$/.test(x)))
    return fail(res, 400, 'Send hiddenGuildIds (a list of server ids)');
  const d = await discordIdOf(req);
  const hiddenGuildIds = JSON.stringify([...new Set(ids as string[])]);
  await prisma.blueprintSharing.upsert({
    where: { discordId: d },
    create: { discordId: d, hiddenGuildIds },
    update: { hiddenGuildIds },
  });
  res.json({ success: true } satisfies ApiResponse);
});

const OVERLAY_KEYS = ['overlayEventStarting', 'overlayTradeRequest', 'overlayLootOpen'] as const;

desktopLinkRouter.get('/me/overlay-prefs', requireAuth, async (req: Request, res: Response) => {
  const p = await prisma.userNotificationPrefs.findUnique({ where: { userId: req.session.userId! } });
  res.json({
    success: true,
    data: {
      overlayEventStarting: p?.overlayEventStarting ?? true,
      overlayTradeRequest: p?.overlayTradeRequest ?? false,
      overlayLootOpen: p?.overlayLootOpen ?? false,
    },
  } satisfies ApiResponse);
});

desktopLinkRouter.put('/me/overlay-prefs', requireAuth, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const data: Partial<Record<(typeof OVERLAY_KEYS)[number], boolean>> = {};
  for (const k of OVERLAY_KEYS) if (typeof body[k] === 'boolean') data[k] = body[k] as boolean;
  const userId = req.session.userId!;
  await prisma.userNotificationPrefs.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  res.json({ success: true } satisfies ApiResponse);
});
