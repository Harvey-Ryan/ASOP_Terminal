// The Partner API, /api/v1/partner (v1.80.0): other orgs' own tools, with a
// key from the host server's admins (lib/partnerAuth.ts). JSON only, one error
// shape ({ success: false, error, code }), described in
// packages/shared/openapi/partner.json (partnerContract.test.ts keeps them in
// step). Design: docs/features/partners/partner-api.md.

import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import { Prisma } from '@prisma/client';
import {
  DISCORD_ID_RE,
  IDEMPOTENCY_KEY_RE,
  PARTNER_IDEMPOTENCY_MS,
  PARTNER_PAGE_DEFAULT,
  PARTNER_PAGE_MAX,
  PARTNER_RATE_LIMITS,
  cleanProposal,
  type PartnerEventStatus,
  type PartnerMeDto,
} from '@dem/shared';
import { prisma } from '../../lib/prisma.js';
import { needScope, partnerAuth, partnerError, sha256 } from '../../lib/partnerAuth.js';
import {
  createProposal,
  findPartnerEvent,
  listPartnerEvents,
  partnerRoster,
  partnerSignup,
  partnerSignupDelete,
  toPartnerEvent,
  toProposalDto,
  type PartnerView,
} from '../../lib/partners.js';
import { partnerChangesAfter } from '../../lib/partnerChanges.js';

export const partnerApiRouter = Router();

/** A path parameter as a string (Express 5's types allow arrays). */
const param = (req: Request, name: string): string => String(req.params[name] ?? '');

// ── The contract, public ─────────────────────────────────────────────────────

const SPEC_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../packages/shared/openapi/partner.json',
);
let spec: string | null = null;
partnerApiRouter.get('/openapi.json', (_req, res) => {
  try {
    spec ??= readFileSync(SPEC_PATH, 'utf8');
  } catch {
    partnerError(res, 404, 'not_found', 'The contract is not available here.');
    return;
  }
  res.type('application/json').send(spec);
});

partnerApiRouter.use(partnerAuth);

// ── Helpers ──────────────────────────────────────────────────────────────────

const view = (req: Request): PartnerView => ({ partner: req.partner!.partner, host: req.partner!.host });

/** Sends `{ success: true, data }` with an ETag; 304 when the caller already has it. */
function sendTagged(req: Request, res: Response, data: unknown): void {
  const body = JSON.stringify({ success: true, data });
  const etag = `W/"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');
  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }
  res.type('application/json').send(body);
}

const ok = (res: Response, data: unknown, status = 200) => res.status(status).json({ success: true, data });

function isoParam(v: unknown, name: string): Date | undefined | Error {
  if (v === undefined) return undefined;
  const d = typeof v === 'string' ? new Date(v) : null;
  return d && !isNaN(d.getTime()) ? d : new Error(`${name} must be an ISO date-time`);
}

function intParam(v: unknown, name: string, min: number, max: number, dflt: number): number | Error {
  if (v === undefined) return dflt;
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= min && n <= max
    ? n
    : new Error(`${name} must be a whole number from ${min} to ${max}`);
}

const encodeCursor = (c: { startTime: Date; id: string }) =>
  Buffer.from(JSON.stringify([c.startTime.toISOString(), c.id])).toString('base64url');
function decodeCursor(v: unknown): { startTime: Date; id: string } | undefined | Error {
  if (v === undefined) return undefined;
  try {
    const [t, id] = JSON.parse(Buffer.from(String(v), 'base64url').toString('utf8')) as [string, string];
    const startTime = new Date(t);
    if (typeof id === 'string' && id && !isNaN(startTime.getTime())) return { startTime, id };
  } catch {
    /* fall through */
  }
  return new Error('cursor is not one this API gave out');
}

const STATUSES: PartnerEventStatus[] = ['scheduled', 'live', 'ended', 'cancelled'];

/**
 * Runs a write once per Idempotency-Key: a repeat (same method, path and body)
 * within 24 h gets the first answer again and writes nothing; the same key with
 * a different request is refused. The key is claimed before the write, so two
 * copies sent at once can't both run.
 */
async function once(
  req: Request,
  res: Response,
  discordId: string | null,
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<void> {
  const key = req.get('Idempotency-Key');
  if (!key || !IDEMPOTENCY_KEY_RE.test(key)) {
    partnerError(
      res,
      400,
      'idempotency_required',
      'Send an Idempotency-Key header (8 to 64 letters, digits or dashes).',
    );
    return;
  }
  const partnerId = req.partner!.partner.id;
  const requestHash = sha256(`${req.method} ${req.originalUrl.split('?')[0]} ${JSON.stringify(req.body ?? null)}`);
  const claim = () =>
    prisma.partnerIdempotency.create({ data: { partnerId, key, requestHash, statusCode: 0, response: '', discordId } });
  let row: Awaited<ReturnType<typeof claim>> | null = null;
  try {
    row = await claim();
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    const earlier = await prisma.partnerIdempotency.findUnique({ where: { partnerId_key: { partnerId, key } } });
    if (earlier && Date.now() - earlier.createdAt.getTime() >= PARTNER_IDEMPOTENCY_MS) {
      await prisma.partnerIdempotency.delete({ where: { id: earlier.id } }).catch(() => null);
      row = await claim();
    } else if (!earlier || earlier.requestHash !== requestHash) {
      partnerError(res, 422, 'idempotency_conflict', 'That Idempotency-Key was used for a different request.');
      return;
    } else if (earlier.statusCode === 0) {
      partnerError(res, 409, 'idempotency_conflict', 'A request with this Idempotency-Key is still being handled.');
      return;
    } else {
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(earlier.statusCode).type('application/json').send(earlier.response);
      return;
    }
  }
  let out: { status: number; body: unknown };
  try {
    out = await run();
  } catch (err) {
    await prisma.partnerIdempotency.delete({ where: { id: row!.id } }).catch(() => null);
    throw err;
  }
  const text = JSON.stringify(out.body);
  await prisma.partnerIdempotency.update({ where: { id: row!.id }, data: { statusCode: out.status, response: text } });
  res.status(out.status).type('application/json').send(text);
}

const fail = (status: number, code: string, error: string) => ({ status, body: { success: false, error, code } });

// ── Routes ───────────────────────────────────────────────────────────────────

partnerApiRouter.get('/me', async (req, res) => {
  const p = req.partner!;
  const hook = await prisma.partnerWebhook.findUnique({ where: { partnerId: p.partner.id } });
  const data: PartnerMeDto = {
    partner: {
      id: p.partner.id,
      name: p.partner.name,
      tag: p.partner.tag,
      shareMode: p.partner.shareMode === 'AUTO' ? 'auto' : 'pick',
    },
    host: { name: p.host.name, tag: p.host.tag },
    key: {
      label: p.key.label,
      prefix: p.key.prefix,
      scopes: p.scopes,
      expiresAt: p.key.expiresAt?.toISOString() ?? null,
    },
    rateLimits: {
      windowSeconds: PARTNER_RATE_LIMITS.windowMs / 1000,
      reads: PARTNER_RATE_LIMITS.read,
      writes: PARTNER_RATE_LIMITS.write,
    },
    webhook: hook ? { url: hook.url, active: hook.active } : null,
  };
  ok(res, data);
});

partnerApiRouter.get('/events', needScope('events:read'), async (req, res) => {
  const q = req.query as Record<string, unknown>;
  const from = isoParam(q.from, 'from');
  const to = isoParam(q.to, 'to');
  const updatedSince = isoParam(q.updated_since, 'updated_since');
  const limit = intParam(q.limit, 'limit', 1, PARTNER_PAGE_MAX, PARTNER_PAGE_DEFAULT);
  const cursor = decodeCursor(q.cursor);
  const status = q.status as PartnerEventStatus | undefined;
  for (const v of [from, to, updatedSince, limit, cursor])
    if (v instanceof Error) return partnerError(res, 400, 'bad_request', v.message);
  if (status !== undefined && !STATUSES.includes(status))
    return partnerError(res, 400, 'bad_request', `status must be one of ${STATUSES.join(', ')}`);
  const page = await listPartnerEvents(view(req), {
    from: from as Date | undefined,
    to: to as Date | undefined,
    updatedSince: updatedSince as Date | undefined,
    cursor: cursor as { startTime: Date; id: string } | undefined,
    limit: limit as number,
    status,
  });
  sendTagged(req, res, { events: page.events, nextCursor: page.next ? encodeCursor(page.next) : null });
});

partnerApiRouter.get('/events/:eventId', needScope('events:read'), async (req, res) => {
  const e = await findPartnerEvent(view(req), param(req, 'eventId'));
  if (!e) return partnerError(res, 404, 'not_found', 'No such event shared with this partner');
  sendTagged(req, res, toPartnerEvent(e, view(req)));
});

partnerApiRouter.get('/events/:eventId/roster', needScope('roster:read'), async (req, res) => {
  const e = await findPartnerEvent(view(req), param(req, 'eventId'));
  if (!e) return partnerError(res, 404, 'not_found', 'No such event shared with this partner');
  sendTagged(req, res, { eventId: e.id, entries: await partnerRoster(e, view(req)) });
});

partnerApiRouter.put('/events/:eventId/signups/:discordId', needScope('roster:write'), async (req, res) => {
  const [eventId, discordId] = [param(req, 'eventId'), param(req, 'discordId')];
  if (!DISCORD_ID_RE.test(discordId))
    return partnerError(res, 400, 'bad_request', 'discordId must be a Discord user id');
  await once(req, res, discordId, async () => {
    const r = await partnerSignup(view(req), eventId, discordId, (req.body ?? {}) as Record<string, unknown>);
    if (!r.ok) return fail(r.refusal.status, r.refusal.code, r.refusal.error);
    return { status: r.created ? 201 : 200, body: { success: true, data: { signup: r.entry } } };
  });
});

partnerApiRouter.delete('/events/:eventId/signups/:discordId', needScope('roster:write'), async (req, res) => {
  const [eventId, discordId] = [param(req, 'eventId'), param(req, 'discordId')];
  if (!DISCORD_ID_RE.test(discordId))
    return partnerError(res, 400, 'bad_request', 'discordId must be a Discord user id');
  await once(req, res, discordId, async () => {
    const r = await partnerSignupDelete(view(req), eventId, discordId);
    if (!r.ok) return fail(r.refusal.status, r.refusal.code, r.refusal.error);
    return { status: 200, body: { success: true, data: { removed: true } } };
  });
});

partnerApiRouter.post('/proposals', needScope('proposals:write'), async (req, res) => {
  const input = cleanProposal(req.body, Date.now());
  if (input.error !== undefined) return partnerError(res, 400, 'bad_request', input.error);
  await once(req, res, null, async () => {
    const r = await createProposal(req.partner!.partner.id, input.value);
    if (!r.ok) return fail(409, 'too_many_proposals', r.error);
    return { status: 201, body: { success: true, data: r.proposal } };
  });
});

partnerApiRouter.get('/proposals', needScope('proposals:write'), async (req, res) => {
  const status = req.query['status'];
  const map = { pending: 'PENDING', approved: 'APPROVED', rejected: 'REJECTED' } as const;
  if (status !== undefined && !(typeof status === 'string' && status in map))
    return partnerError(res, 400, 'bad_request', 'status must be pending, approved or rejected');
  const rows = await prisma.partnerProposal.findMany({
    where: { partnerId: req.partner!.partner.id, ...(status ? { status: map[status as keyof typeof map] } : {}) },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  ok(res, { proposals: rows.map(toProposalDto) });
});

partnerApiRouter.get('/proposals/:proposalId', needScope('proposals:write'), async (req, res) => {
  const row = await prisma.partnerProposal.findFirst({
    where: { id: param(req, 'proposalId'), partnerId: req.partner!.partner.id },
  });
  if (!row) return partnerError(res, 404, 'not_found', 'No such proposal');
  ok(res, toProposalDto(row));
});

partnerApiRouter.get('/changes', needScope('events:read'), async (req, res) => {
  const after = intParam(req.query['after'], 'after', 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = intParam(req.query['limit'], 'limit', 1, PARTNER_PAGE_MAX, PARTNER_PAGE_MAX);
  if (after instanceof Error) return partnerError(res, 400, 'bad_request', after.message);
  if (limit instanceof Error) return partnerError(res, 400, 'bad_request', limit.message);
  const page = await partnerChangesAfter(req.partner!.partner.id, after, limit);
  if (page === 'expired')
    return partnerError(
      res,
      410,
      'cursor_expired',
      'Changes after that point are no longer kept: resync from /events, then use after=0.',
    );
  ok(res, { changes: page.changes, next: page.last });
});

partnerApiRouter.use((_req, res) => partnerError(res, 404, 'not_found', 'Not found'));

/** A body that isn't JSON (or is too big) gets the Partner API's own error shape. Mounted before the router. */
export const partnerBodyErrors: ErrorRequestHandler = (err, _req, res, next) => {
  const e = err as { type?: string; status?: number };
  if (e.type === 'entity.parse.failed') return partnerError(res, 400, 'bad_request', 'The body is not valid JSON.');
  if (e.type === 'entity.too.large') return partnerError(res, 413, 'bad_request', 'The body is too large.');
  next(err);
};
