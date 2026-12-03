// One login (v1.70.0): a desktop app's "Open on website" lands signed in.
// (docs/features/desktop/desktop-link.md)
//
// The app asks for a one-time code (POST /api/desktop/web-link, scope web:link)
// and opens GET /api/auth/desktop-link?code=… in the browser. That request
// passes the cookie session, so it can start one: the code works once, for
// WEB_LINK_TTL_MS, and only while the device is still signed in. Only the
// code's SHA-256 is stored. Off unless DESKTOP_WEB_LINK=on.

import crypto from 'node:crypto';
import { MAX_WEB_LINKS_PER_DEVICE, WEB_LINK_TTL_MS, DESKTOP_TOKEN_IDLE_MS, safeReturnPath } from '@dem/shared';
import { prisma } from './prisma.js';
import { sha256 } from './desktopAuth.js';

export const WEB_LINK_PREFIX = 'asopw_';
const CODE_PATTERN = /^asopw_[A-Za-z0-9_-]{43}$/;

/** A new one-time code for `tokenId`, landing on `path` (or /dashboard). */
export async function createWebLink(
  tokenId: string,
  path: unknown,
  now = new Date(),
): Promise<{ code: string; path: string; expiresAt: Date }> {
  const landing = safeReturnPath(path) ?? '/dashboard';
  const code = WEB_LINK_PREFIX + crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + WEB_LINK_TTL_MS);
  await prisma.$transaction(async (tx) => {
    // Spent and expired links are no use to anyone: clear this device's.
    await tx.desktopWebLink.deleteMany({
      where: { tokenId, OR: [{ usedAt: { not: null } }, { expiresAt: { lt: now } }] },
    });
    // Keep the newest few unused ones (a double click opens two tabs).
    const live = await tx.desktopWebLink.findMany({
      where: { tokenId },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    const drop = live.slice(MAX_WEB_LINKS_PER_DEVICE - 1).map((l) => l.id);
    if (drop.length) await tx.desktopWebLink.deleteMany({ where: { id: { in: drop } } });
    await tx.desktopWebLink.create({ data: { codeHash: sha256(code), tokenId, path: landing, expiresAt } });
  });
  return { code, path: landing, expiresAt };
}

export type WebLinkResult =
  | { ok: true; userId: string; path: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'used' | 'signed_out'; path: string | null };

/**
 * Spends a code. Succeeds once, inside its time, while its device is still
 * signed in (not revoked, not idle past DESKTOP_TOKEN_IDLE_MS).
 */
export async function redeemWebLink(code: unknown, now = new Date()): Promise<WebLinkResult> {
  if (typeof code !== 'string' || !CODE_PATTERN.test(code)) return { ok: false, reason: 'invalid', path: null };
  const link = await prisma.desktopWebLink.findUnique({
    where: { codeHash: sha256(code) },
    include: { token: { select: { userId: true, revokedAt: true, lastUsedAt: true } } },
  });
  if (!link) return { ok: false, reason: 'invalid', path: null };
  if (link.usedAt) return { ok: false, reason: 'used', path: link.path };
  if (link.expiresAt.getTime() < now.getTime()) return { ok: false, reason: 'expired', path: link.path };
  const t = link.token;
  if (t.revokedAt || now.getTime() - t.lastUsedAt.getTime() > DESKTOP_TOKEN_IDLE_MS) {
    return { ok: false, reason: 'signed_out', path: link.path };
  }
  // Only one request can spend it, however many arrive at once.
  const spent = await prisma.desktopWebLink.updateMany({
    where: { id: link.id, usedAt: null },
    data: { usedAt: now },
  });
  if (spent.count !== 1) return { ok: false, reason: 'used', path: link.path };
  return { ok: true, userId: t.userId, path: link.path };
}
