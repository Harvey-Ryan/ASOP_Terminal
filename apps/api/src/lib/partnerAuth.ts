// Partner API keys (v1.80.0, docs/features/partners/partner-api.md).
//
// /api/v1/partner is mounted before the cookie session, so a partner request
// never reads or sets a cookie and a partner key works nowhere else. A key
// belongs to one Partner, which belongs to one host server: routes never take a
// server id, they use req.partner. Only the key's SHA-256 is stored.

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  PARTNER_KEY_PREFIX,
  PARTNER_RATE_LIMITS,
  parsePartnerScopes,
  partnerApiOn,
  serverLabel,
  type PartnerErrorCode,
  type PartnerScope,
} from '@dem/shared';
import { prisma } from './prisma.js';

export interface PartnerContext {
  keyId: string;
  scopes: PartnerScope[];
  key: { label: string; prefix: string; expiresAt: Date | null };
  partner: {
    id: string;
    name: string;
    tag: string;
    discordGuildId: string | null;
    shareMode: 'AUTO' | 'PICK';
  };
  host: { id: string; discordId: string; name: string; tag: string };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set on /api/v1/partner requests that carried a valid partner key. */
      partner?: PartnerContext;
    }
  }
}

export const sha256 = (s: string): string => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/** A new key: the prefix (so a leaked one is recognisable) and 32 random bytes. */
export function newPartnerKey(): { secret: string; prefix: string; hash: string } {
  const secret = PARTNER_KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
  return {
    secret,
    prefix: secret.slice(PARTNER_KEY_PREFIX.length, PARTNER_KEY_PREFIX.length + 8),
    hash: sha256(secret),
  };
}

/** `{ success: false, error, code }`, the Partner API's one error shape. */
export function partnerError(res: Response, status: number, code: PartnerErrorCode, error: string): void {
  res.status(status).json({ success: false, error, code });
}

function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  const t = h.slice(7).trim();
  return t.startsWith(PARTNER_KEY_PREFIX) && t.length < 200 ? t : null;
}

// ── Rate limits, per key, in memory (one API process) ────────────────────────

const windows = new Map<string, { start: number; read: number; write: number }>();

/** Counts the call; false (and the 429 answered) when the key is over its limit. */
function underLimit(keyId: string, write: boolean, res: Response): boolean {
  const now = Date.now();
  let w = windows.get(keyId);
  if (!w || now - w.start >= PARTNER_RATE_LIMITS.windowMs) {
    w = { start: now, read: 0, write: 0 };
    windows.set(keyId, w);
    if (windows.size > 10_000)
      for (const [k, v] of windows) if (now - v.start >= PARTNER_RATE_LIMITS.windowMs) windows.delete(k);
  }
  const kind = write ? 'write' : 'read';
  const limit = PARTNER_RATE_LIMITS[kind];
  const resetS = Math.max(1, Math.ceil((w.start + PARTNER_RATE_LIMITS.windowMs - now) / 1000));
  res.setHeader('RateLimit-Limit', String(limit));
  res.setHeader('RateLimit-Reset', String(resetS));
  if (w[kind] >= limit) {
    res.setHeader('RateLimit-Remaining', '0');
    res.setHeader('Retry-After', String(resetS));
    partnerError(res, 429, 'rate_limited', `Too many ${kind}s for this key; try again in ${resetS} s.`);
    return false;
  }
  w[kind]++;
  res.setHeader('RateLimit-Remaining', String(limit - w[kind]));
  return true;
}

/** Tests only. */
export function resetPartnerRateLimits(): void {
  windows.clear();
  badKeys.clear();
}

// ── Call log ─────────────────────────────────────────────────────────────────

/** The path as logged: no query, Discord ids in sign-up paths masked (it says who signed up). */
export function partnerLogPath(originalUrl: string): string {
  return originalUrl
    .split('?')[0]!
    .replace(/\/signups\/[^/]+/, '/signups/:discordId')
    .slice(0, 200);
}

const TOUCH_MS = 60_000;

// Requests without a valid key, per address: a key-guessing script is cut off early.
const BAD_KEYS_PER_MINUTE = 30;
const badKeys = new Map<string, { start: number; n: number }>();
function tooManyBadKeys(ip: string, now: number): boolean {
  const b = badKeys.get(ip);
  if (!b || now - b.start >= 60_000) return false;
  return b.n >= BAD_KEYS_PER_MINUTE;
}
function countBadKey(ip: string, now: number): void {
  const b = badKeys.get(ip);
  if (!b || now - b.start >= 60_000) badKeys.set(ip, { start: now, n: 1 });
  else b.n++;
  if (badKeys.size > 10_000) for (const [k, v] of badKeys) if (now - v.start >= 60_000) badKeys.delete(k);
}

/**
 * The Partner API's front door: off unless PARTNER_API_ENABLED=on (404 before
 * any key check), then a valid, unrevoked, unexpired key of an active partner
 * (401 otherwise, the same answer for every reason), then the key's rate limit.
 * Every call with a valid key is logged for the host's admins.
 */
export async function partnerAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!partnerApiOn(process.env)) {
    partnerError(res, 404, 'not_enabled', 'The Partner API is not enabled.');
    return;
  }
  const ip = req.ip ?? '';
  if (tooManyBadKeys(ip, Date.now())) {
    res.setHeader('Retry-After', '60');
    partnerError(res, 429, 'rate_limited', 'Too many requests without a valid key; try again in a minute.');
    return;
  }
  const secret = bearer(req);
  const row = secret
    ? await prisma.partnerKey.findUnique({
        where: { tokenHash: sha256(secret) },
        include: {
          partner: {
            include: {
              hostGuild: {
                select: { id: true, guildId: true, name: true, settings: { select: { allianceTag: true } } },
              },
            },
          },
        },
      })
    : null;
  const now = Date.now();
  if (!row || row.revokedAt || (row.expiresAt && row.expiresAt.getTime() <= now) || row.partner.status !== 'ACTIVE') {
    countBadKey(ip, now);
    partnerError(res, 401, 'unauthorized', 'Send a valid partner key: Authorization: Bearer asop_pk_…');
    return;
  }

  const started = now;
  res.on('finish', () => {
    prisma.partnerCallLog
      .create({
        data: {
          partnerId: row.partnerId,
          keyId: row.id,
          method: req.method,
          path: partnerLogPath(req.originalUrl),
          statusCode: res.statusCode,
          durationMs: Date.now() - started,
        },
      })
      .catch((err) => console.warn('[partner] call not logged:', err));
  });

  if (!underLimit(row.id, req.method !== 'GET' && req.method !== 'HEAD', res)) return;

  if (!row.lastUsedAt || now - row.lastUsedAt.getTime() > TOUCH_MS) {
    await prisma.partnerKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } });
  }
  const p = row.partner;
  req.partner = {
    keyId: row.id,
    scopes: parsePartnerScopes(row.scopes),
    key: { label: row.label, prefix: row.prefix, expiresAt: row.expiresAt },
    partner: { id: p.id, name: p.name, tag: p.tag, discordGuildId: p.discordGuildId, shareMode: p.shareMode },
    host: {
      id: p.hostGuild.id,
      discordId: p.hostGuild.guildId,
      name: p.hostGuild.name,
      tag: serverLabel(p.hostGuild.settings?.allianceTag, p.hostGuild.name),
    },
  };
  next();
}

/** 403 forbidden_scope unless the key carries `scope`. */
export function needScope(scope: PartnerScope) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.partner?.scopes.includes(scope)) {
      partnerError(res, 403, 'forbidden_scope', `This key doesn't have the ${scope} scope.`);
      return;
    }
    next();
  };
}
