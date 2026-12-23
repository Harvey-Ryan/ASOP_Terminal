// Desktop link (v1.66.0): sign-in for desktop apps with a bearer token
// (docs/features/desktop/desktop-link.md).
//
// /api/desktop is mounted before the cookie session, so a desktop request never
// reads or sets a cookie. requireDesktopToken() gives the request a stand-in
// session holding the token's person, so the usual permission checks
// (assertEventViewer, assertModuleEnabled, …) work unchanged. The stand-in is
// never stored.

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  DESKTOP_TOKEN_IDLE_MS,
  DESKTOP_TOKEN_TOUCH_MS,
  parseScopes,
  type ApiResponse,
  type DesktopScope,
} from '@dem/shared';
import { prisma } from './prisma.js';

export const DESKTOP_TOKEN_PREFIX = 'asopd_';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set on /api/desktop requests that carried a valid token. */
      desktop?: { tokenId: string; userId: string; discordId: string; username: string; scopes: DesktopScope[] };
    }
  }
}

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** A new secret: the prefix (so a leaked one is recognisable) and 32 random bytes. */
export function newDesktopSecret(prefix = DESKTOP_TOKEN_PREFIX): string {
  return prefix + crypto.randomBytes(32).toString('base64url');
}

function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  const t = h.slice(7).trim();
  return t.startsWith(DESKTOP_TOKEN_PREFIX) && t.length < 200 ? t : null;
}

/** A session-shaped object for the permission checks; save/regenerate do nothing. */
export function standInSession(userId: string): Request['session'] {
  const s = {
    userId,
    save: (cb?: (err?: unknown) => void) => {
      cb?.();
      return s;
    },
    touch: () => s,
    reload: (cb: (err?: unknown) => void) => {
      cb();
      return s;
    },
    regenerate: (cb: (err?: unknown) => void) => {
      cb();
      return s;
    },
    destroy: (cb?: (err?: unknown) => void) => {
      cb?.();
      return s;
    },
    resetMaxAge: () => s,
    id: 'desktop',
    cookie: {},
  };
  return s as unknown as Request['session'];
}

const deny = (res: Response, status: number, error: string, code?: string) =>
  res
    .status(status)
    .json({ success: false, error, ...(code ? { code } : {}) } satisfies ApiResponse & { code?: string });

/**
 * Accepts only a valid, unrevoked, recently used desktop token that carries
 * every scope in `scopes`. 401 for no or a bad token, 403 for a missing scope.
 */
export function requireDesktopToken(...scopes: DesktopScope[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const secret = bearer(req);
    if (!secret) {
      deny(res, 401, 'Sign in to ASOP from the app first');
      return;
    }
    const row = await prisma.desktopToken.findUnique({
      where: { tokenHash: sha256(secret) },
      include: { user: { select: { discordId: true, username: true, globalName: true } } },
    });
    const now = Date.now();
    if (!row || row.revokedAt || now - row.lastUsedAt.getTime() > DESKTOP_TOKEN_IDLE_MS) {
      deny(res, 401, 'This device is no longer signed in to ASOP. Sign in again from the app.');
      return;
    }
    const granted = parseScopes(row.scopes);
    if (!scopes.every((s) => granted.includes(s))) {
      // `code` lets the app tell "sign in again for the new permission" (v1.68.0) from a refusal.
      deny(res, 403, "This device isn't allowed to do that. Sign in again from the app to allow it.", 'missing_scope');
      return;
    }
    if (now - row.lastUsedAt.getTime() > DESKTOP_TOKEN_TOUCH_MS) {
      await prisma.desktopToken.update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } });
    }
    req.desktop = {
      tokenId: row.id,
      userId: row.userId,
      discordId: row.user.discordId,
      username: row.user.globalName ?? row.user.username,
      scopes: granted,
    };
    (req as { session: Request['session'] }).session = standInSession(row.userId);
    next();
  };
}
