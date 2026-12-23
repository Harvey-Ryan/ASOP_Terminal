// Claude connector sign-in (v1.83.0, docs/features/connector/claude-connector.md).
//
// OAuth 2.1 for one public client (Claude) with PKCE: Claude sends the person to
// /api/oauth/authorize, they approve on the website (their normal Discord
// sign-in), and Claude trades the code for an access and a refresh token. Every
// secret is stored as SHA-256 only. /api/mcp is mounted before the cookie
// session, so a token works nowhere else and a cookie never works there.

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  CONNECTOR_ACCESS_MS,
  CONNECTOR_CODE_MS,
  CONNECTOR_IDLE_MS,
  CONNECTOR_MAX_GRANTS,
  CONNECTOR_REFRESH_GRACE_MS,
  CONNECTOR_REQUEST_MS,
  CONNECTOR_SCOPE,
  connectorOn,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { newDesktopSecret, sha256, standInSession } from './desktopAuth.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set on /api/mcp requests that carried a valid connector token. */
      connector?: { grantId: string; userId: string; discordId: string };
    }
  }
}

/** The website's own address: never taken from the request. */
export const siteUrl = (): string => (process.env.WEB_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
export const connectorResource = (): string => `${siteUrl()}/api/mcp`;
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource/api/mcp';

/** Off unless CLAUDE_CONNECTOR_ENABLED=on: 404 before anything else is looked at. */
export function connectorSwitch(_req: Request, res: Response, next: NextFunction): void {
  if (connectorOn(process.env)) next();
  else res.status(404).json({ success: false, error: 'Not found' });
}

// ── A sign-in on its way ─────────────────────────────────────────────────────

export async function startAuth(p: {
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
}): Promise<string> {
  await prisma.connectorAuth.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 24 * 3600_000) } } });
  const request = newDesktopSecret('asopcq_');
  await prisma.connectorAuth.create({
    data: { ...p, requestHash: sha256(request), expiresAt: new Date(Date.now() + CONNECTOR_REQUEST_MS) },
  });
  return request;
}

/** A sign-in still waiting for an answer. */
export const pendingAuth = (request: string) =>
  prisma.connectorAuth.findFirst({
    where: { requestHash: sha256(request), codeHash: null, usedAt: null, expiresAt: { gt: new Date() } },
  });

/** The person's answer, once. Gives the address to send their browser to, or null if it was answered or ran out. */
export async function answerAuth(request: string, userId: string, approve: boolean): Promise<string | null> {
  const row = await pendingAuth(request);
  if (!row) return null;
  const code = newDesktopSecret('asopcc_');
  const now = Date.now();
  const { count } = await prisma.connectorAuth.updateMany({
    where: { id: row.id, codeHash: null, usedAt: null },
    data: approve
      ? { userId, codeHash: sha256(code), expiresAt: new Date(now + CONNECTOR_CODE_MS) }
      : { usedAt: new Date(now) },
  });
  if (count !== 1) return null;
  const to = new URL(row.redirectUri);
  if (approve) to.searchParams.set('code', code);
  else to.searchParams.set('error', 'access_denied');
  if (row.state !== null) to.searchParams.set('state', row.state);
  return to.toString();
}

// ── Tokens ───────────────────────────────────────────────────────────────────

function newTokens() {
  const access = newDesktopSecret('asopca_');
  const refresh = newDesktopSecret('asopcr_');
  return {
    columns: {
      accessHash: sha256(access),
      refreshHash: sha256(refresh),
      accessExpiresAt: new Date(Date.now() + CONNECTOR_ACCESS_MS),
      lastUsedAt: new Date(),
    },
    answer: {
      access_token: access,
      token_type: 'Bearer',
      expires_in: CONNECTOR_ACCESS_MS / 1000,
      refresh_token: refresh,
      scope: CONNECTOR_SCOPE,
    },
  };
}
export type TokenAnswer = ReturnType<typeof newTokens>['answer'];

const challengeOf = (verifier: string) => crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');

/** Code → tokens, once. A code that turns up a second time signs out what it gave. */
export async function redeemCode(p: {
  code: string;
  redirectUri: string;
  verifier: string;
}): Promise<TokenAnswer | null> {
  const row = await prisma.connectorAuth.findUnique({ where: { codeHash: sha256(p.code) } });
  if (!row?.userId) return null;
  if (row.usedAt) {
    if (row.grantId) await revoke(row.grantId);
    return null;
  }
  if (row.expiresAt.getTime() <= Date.now() || row.redirectUri !== p.redirectUri) return null;
  if (!/^[\w.~-]{43,128}$/.test(p.verifier) || challengeOf(p.verifier) !== row.codeChallenge) return null;

  const userId = row.userId;
  const t = newTokens();
  const grantId = await prisma.$transaction(async (tx) => {
    const { count } = await tx.connectorAuth.updateMany({
      where: { id: row.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (count !== 1) return null;
    const g = await tx.connectorGrant.create({ data: { userId, ...t.columns } });
    await tx.connectorAuth.update({ where: { id: row.id }, data: { grantId: g.id } });
    return g.id;
  });
  if (!grantId) return null;
  // The oldest connections beyond the limit are signed out.
  const extra = await prisma.connectorGrant.findMany({
    where: { userId, revokedAt: null, id: { not: grantId } },
    orderBy: { lastUsedAt: 'desc' },
    skip: CONNECTOR_MAX_GRANTS - 1,
    select: { id: true },
  });
  if (extra.length)
    await prisma.connectorGrant.updateMany({
      where: { id: { in: extra.map((g) => g.id) } },
      data: { revokedAt: new Date() },
    });
  return t.answer;
}

const revoke = (id: string) =>
  prisma.connectorGrant.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });

const idle = (g: { lastUsedAt: Date }) => Date.now() - g.lastUsedAt.getTime() > CONNECTOR_IDLE_MS;

/**
 * Refresh token → a new pair. The one before it still works for a minute (the
 * answer may have got lost on the way); later than that it's a leaked copy, and
 * the connection is signed out.
 */
export async function refreshTokens(refresh: string): Promise<TokenAnswer | null> {
  const hash = sha256(refresh);
  const g = await prisma.connectorGrant.findFirst({
    where: { OR: [{ refreshHash: hash }, { prevRefreshHash: hash }], revokedAt: null },
  });
  if (!g || idle(g)) return null;
  const t = newTokens();
  const repeat = g.refreshHash !== hash;
  if (repeat && Date.now() - g.rotatedAt.getTime() > CONNECTOR_REFRESH_GRACE_MS) {
    console.warn('[connector] An old refresh token was used again; connection signed out');
    await revoke(g.id);
    return null;
  }
  const { count } = await prisma.connectorGrant.updateMany({
    where: { id: g.id, revokedAt: null, refreshHash: g.refreshHash },
    // A repeat doesn't restart the minute.
    data: { ...t.columns, ...(repeat ? {} : { prevRefreshHash: hash, rotatedAt: new Date() }) },
  });
  if (count === 1) return t.answer;
  // Two refreshes at once: the other one won, and this token is now the one before it.
  return repeat ? null : refreshTokens(refresh);
}

/** Either token, from Claude's side. */
export const revokeToken = (token: string) => {
  const hash = sha256(token);
  return prisma.connectorGrant.updateMany({
    where: { OR: [{ accessHash: hash }, { refreshHash: hash }], revokedAt: null },
    data: { revokedAt: new Date() },
  });
};

const TOUCH_MS = 60_000;

/** A valid access token, or the 401 that tells Claude where to sign in. */
export async function requireConnectorToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  const h = req.headers.authorization;
  const token = h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const row =
    token.startsWith('asopca_') && token.length < 200
      ? await prisma.connectorGrant.findUnique({
          where: { accessHash: sha256(token) },
          include: { user: { select: { discordId: true } } },
        })
      : null;
  const now = Date.now();
  if (!row || row.revokedAt || row.accessExpiresAt.getTime() <= now) {
    const meta = `resource_metadata="${siteUrl()}${RESOURCE_METADATA_PATH}", scope="${CONNECTOR_SCOPE}"`;
    res.setHeader('WWW-Authenticate', `Bearer ${token ? 'error="invalid_token", ' : ''}${meta}`);
    res.status(401).json({ error: token ? 'invalid_token' : 'unauthorized' });
    return;
  }
  if (now - row.lastUsedAt.getTime() > TOUCH_MS)
    await prisma.connectorGrant.update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } });
  req.connector = { grantId: row.id, userId: row.userId, discordId: row.user.discordId };
  // The usual permission checks read req.session (see desktopAuth.ts).
  (req as { session: Request['session'] }).session = standInSession(row.userId);
  next();
}
