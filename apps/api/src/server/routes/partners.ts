// Partner API (v1.80.0), the host server's side: its admins add partners,
// make and revoke their keys and webhooks, and see their calls; its event
// creators share events with partners and answer their proposals. Signed-in
// website routes (cookie), JSON only. The partners' own API is
// routes/partnerApi.ts. Design: docs/features/partners/partner-api.md.

import { Router, type Request, type RequestHandler, type Response } from 'express';
import { Prisma } from '@prisma/client';
import {
  PARTNERS_PER_HOST_MAX,
  PARTNER_KEYS_MAX,
  PARTNER_SCOPES,
  cleanPartnerInput,
  cleanProposal,
  cleanWebhookUrl,
  parsePartnerScopes,
  partnerApiOn,
  type ApiResponse,
  type EventPartnerStateDto,
  type HostProposalDto,
  type PartnerAdminDto,
  type PartnerCallDto,
  type PartnerKeyAdminDto,
  type PartnerProposalDto,
  type PartnerWebhookAdminDto,
} from '@dem/shared';
import { requireAuth } from '../middleware/requireAuth.js';
import { prisma } from '../../lib/prisma.js';
import { assertGuildManager } from '../../lib/assertGuildManager.js';
import { assertEventCreator } from '../../lib/assertEventCreator.js';
import { newPartnerKey } from '../../lib/partnerAuth.js';
import { aiKeysConfigured } from '../../lib/aiKeys.js';
import { encryptWebhookSecret, newWebhookSecret } from '../../lib/partnerWebhooks.js';
import {
  removePartnerSignups,
  reviewProposal,
  sharePartnerEvent,
  toProposalDto,
  unsharePartnerEvent,
} from '../../lib/partners.js';

export const partnersRouter = Router();

/** A path parameter as a string (Express 5's types allow arrays). */
const param = (req: Request, name: string): string => String(req.params[name] ?? '');

const deny = (res: Response, status: number, error: string) =>
  res.status(status).json({ success: false, error } satisfies ApiResponse);

/** Off (404) unless PARTNER_API_ENABLED=on; then signed in, and `check` passes for the server in the path. */
function gate(check: 'manager' | 'creator'): RequestHandler[] {
  return [
    (req, res, next) => (partnerApiOn(process.env) ? next() : deny(res, 404, 'Not found')),
    requireAuth,
    async (req, res, next) => {
      const guildId = param(req, 'guildId');
      const allowed =
        check === 'manager' ? await assertGuildManager(req, guildId) : await assertEventCreator(req, guildId);
      if (!allowed) return deny(res, 403, 'Forbidden');
      next();
    },
  ];
}

async function hostOf(guildId: string) {
  return prisma.guild.findUnique({ where: { guildId }, select: { id: true, guildId: true } });
}

async function me(req: Request): Promise<string> {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.session.userId! }, select: { discordId: true } });
  return u.discordId;
}

/** The host's partner from the path, or null (answered 404). */
async function partnerIn(req: Request, res: Response) {
  const p = await prisma.partner.findFirst({
    where: { id: param(req, 'partnerId'), hostGuild: { guildId: param(req, 'guildId') } },
  });
  if (!p) deny(res, 404, 'Partner not found');
  return p;
}

const keyDto = (k: Prisma.PartnerKeyGetPayload<object>): PartnerKeyAdminDto => ({
  id: k.id,
  label: k.label,
  prefix: k.prefix,
  scopes: parsePartnerScopes(k.scopes),
  expiresAt: k.expiresAt?.toISOString() ?? null,
  lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
  revokedAt: k.revokedAt?.toISOString() ?? null,
  createdAt: k.createdAt.toISOString(),
});

const webhookDto = (w: Prisma.PartnerWebhookGetPayload<object> | null): PartnerWebhookAdminDto | null =>
  w && {
    url: w.url,
    active: w.active,
    failures: w.failures,
    lastSuccessAt: w.lastSuccessAt?.toISOString() ?? null,
    lastError: w.lastError,
    disabledAt: w.disabledAt?.toISOString() ?? null,
  };

const PARTNER_INCLUDE = {
  keys: { orderBy: { createdAt: 'asc' } },
  webhook: true,
} satisfies Prisma.PartnerInclude;

function partnerDto(p: Prisma.PartnerGetPayload<{ include: typeof PARTNER_INCLUDE }>): PartnerAdminDto {
  return {
    id: p.id,
    name: p.name,
    tag: p.tag,
    discordGuildId: p.discordGuildId,
    shareMode: p.shareMode === 'AUTO' ? 'auto' : 'pick',
    status: p.status === 'ACTIVE' ? 'active' : 'suspended',
    createdAt: p.createdAt.toISOString(),
    keys: p.keys.map(keyDto),
    webhook: webhookDto(p.webhook),
  };
}

const tagTaken = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

// ── Partners ─────────────────────────────────────────────────────────────────

partnersRouter.get('/:guildId/partners', ...gate('manager'), async (req, res) => {
  const rows = await prisma.partner.findMany({
    where: { hostGuild: { guildId: param(req, 'guildId') } },
    orderBy: { createdAt: 'asc' },
    include: PARTNER_INCLUDE,
  });
  res.json({ success: true, data: { partners: rows.map(partnerDto) } });
});

partnersRouter.post('/:guildId/partners', ...gate('manager'), async (req, res) => {
  const host = await hostOf(param(req, 'guildId'));
  if (!host) return deny(res, 404, 'Set up this server on ASOP first');
  const input = cleanPartnerInput(req.body);
  if (input.error !== undefined) return deny(res, 400, input.error);
  if (input.value.discordGuildId === host.guildId)
    return deny(res, 400, "discordGuildId is the partner's server, not this one");
  if ((await prisma.partner.count({ where: { hostGuildId: host.id } })) >= PARTNERS_PER_HOST_MAX)
    return deny(res, 409, `A server can have at most ${PARTNERS_PER_HOST_MAX} partners`);
  try {
    const row = await prisma.partner.create({
      data: {
        hostGuildId: host.id,
        name: input.value.name!,
        tag: input.value.tag!,
        discordGuildId: input.value.discordGuildId ?? null,
        shareMode: input.value.shareMode!,
        createdById: await me(req),
      },
      include: PARTNER_INCLUDE,
    });
    res.status(201).json({ success: true, data: partnerDto(row) });
  } catch (err) {
    if (tagTaken(err)) return deny(res, 409, 'Another partner of this server has that tag');
    throw err;
  }
});

partnersRouter.patch('/:guildId/partners/:partnerId', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const input = cleanPartnerInput(req.body, true);
  if (input.error !== undefined) return deny(res, 400, input.error);
  if (input.value.discordGuildId && input.value.discordGuildId === param(req, 'guildId'))
    return deny(res, 400, "discordGuildId is the partner's server, not this one");
  const status = (req.body as { status?: unknown }).status;
  if (status !== undefined && status !== 'active' && status !== 'suspended')
    return deny(res, 400, 'status must be active or suspended');
  try {
    const row = await prisma.partner.update({
      where: { id: p.id },
      data: {
        ...input.value,
        ...(status ? { status: status === 'active' ? ('ACTIVE' as const) : ('SUSPENDED' as const) } : {}),
      },
      include: PARTNER_INCLUDE,
    });
    res.json({ success: true, data: partnerDto(row) });
  } catch (err) {
    if (tagTaken(err)) return deny(res, 409, 'Another partner of this server has that tag');
    throw err;
  }
});

/** Deleting a partner takes its sign-ups off open events, then everything of it goes (keys, shares, webhook, proposals). */
partnersRouter.delete('/:guildId/partners/:partnerId', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  // Suspended first, so its key stops working while its sign-ups come off.
  await prisma.partner.update({ where: { id: p.id }, data: { status: 'SUSPENDED' } });
  const removedSignups = await removePartnerSignups(p.id);
  await prisma.partner.delete({ where: { id: p.id } });
  await prisma.partnerChange.deleteMany({ where: { partnerId: p.id } });
  await prisma.partnerIdempotency.deleteMany({ where: { partnerId: p.id } });
  res.json({ success: true, data: { removedSignups } });
});

// ── Keys ─────────────────────────────────────────────────────────────────────

partnersRouter.post('/:guildId/partners/:partnerId/keys', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const body = (req.body ?? {}) as { label?: unknown; scopes?: unknown; expiresInDays?: unknown };
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!label || label.length > 60) return deny(res, 400, 'label must be 1 to 60 characters');
  const scopes = body.scopes === undefined ? [...PARTNER_SCOPES] : parsePartnerScopes(body.scopes);
  if (!scopes.length) return deny(res, 400, `scopes must list some of ${PARTNER_SCOPES.join(', ')}`);
  let expiresAt: Date | null = null;
  if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
    const d = body.expiresInDays;
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 730)
      return deny(res, 400, 'expiresInDays must be 1 to 730');
    expiresAt = new Date(Date.now() + d * 86_400_000);
  }
  const live = await prisma.partnerKey.count({ where: { partnerId: p.id, revokedAt: null } });
  if (live >= PARTNER_KEYS_MAX)
    return deny(res, 409, `A partner can have at most ${PARTNER_KEYS_MAX} keys; revoke one first`);
  const k = newPartnerKey();
  const row = await prisma.partnerKey.create({
    data: {
      partnerId: p.id,
      prefix: k.prefix,
      tokenHash: k.hash,
      scopes: JSON.stringify(scopes),
      label,
      expiresAt,
      createdById: await me(req),
    },
  });
  // The only time the key is shown.
  res.status(201).json({ success: true, data: { ...keyDto(row), key: k.secret } });
});

partnersRouter.delete('/:guildId/partners/:partnerId/keys/:keyId', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const done = await prisma.partnerKey.updateMany({
    where: { id: param(req, 'keyId'), partnerId: p.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (!done.count) return deny(res, 404, 'Key not found');
  res.json({ success: true, data: { revoked: true } });
});

// ── Webhook ──────────────────────────────────────────────────────────────────

/** Sets (or replaces) the partner's webhook with a new secret, shown once. Deliveries start from now. */
partnersRouter.put('/:guildId/partners/:partnerId/webhook', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const url = cleanWebhookUrl((req.body as { url?: unknown })?.url);
  if (url.error !== undefined) return deny(res, 400, url.error);
  if (!aiKeysConfigured()) return deny(res, 503, "Webhook secrets can't be stored on this ASOP yet");
  const secret = newWebhookSecret();
  const head = await prisma.partnerChange.findFirst({ where: { partnerId: p.id }, orderBy: { seq: 'desc' } });
  const data = {
    url: url.url,
    secretCipher: encryptWebhookSecret(secret, p.id),
    active: true,
    failures: 0,
    nextAttemptAt: new Date(),
    deliveredSeq: head?.seq ?? 0,
    lastError: null,
    disabledAt: null,
  };
  const row = await prisma.partnerWebhook.upsert({
    where: { partnerId: p.id },
    create: { partnerId: p.id, ...data },
    update: data,
  });
  res.json({ success: true, data: { ...webhookDto(row), secret } });
});

/** Switches it on again after it was switched off (failures reset), or off. */
partnersRouter.patch('/:guildId/partners/:partnerId/webhook', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const active = (req.body as { active?: unknown })?.active;
  if (typeof active !== 'boolean') return deny(res, 400, 'active must be true or false');
  const done = await prisma.partnerWebhook.updateMany({
    where: { partnerId: p.id },
    data: active
      ? { active: true, failures: 0, nextAttemptAt: new Date(), disabledAt: null, lastError: null }
      : { active: false, disabledAt: new Date() },
  });
  if (!done.count) return deny(res, 404, 'This partner has no webhook');
  res.json({ success: true, data: webhookDto(await prisma.partnerWebhook.findUnique({ where: { partnerId: p.id } })) });
});

partnersRouter.delete('/:guildId/partners/:partnerId/webhook', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const done = await prisma.partnerWebhook.deleteMany({ where: { partnerId: p.id } });
  if (!done.count) return deny(res, 404, 'This partner has no webhook');
  res.json({ success: true, data: { removed: true } });
});

// ── Calls ────────────────────────────────────────────────────────────────────

partnersRouter.get('/:guildId/partners/:partnerId/calls', ...gate('manager'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const rows = await prisma.partnerCallLog.findMany({
    where: { partnerId: p.id },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  const keys = new Map(
    (await prisma.partnerKey.findMany({ where: { partnerId: p.id }, select: { id: true, label: true } })).map((k) => [
      k.id,
      k.label,
    ]),
  );
  res.json({
    success: true,
    data: {
      calls: rows.map((c): PartnerCallDto => ({
        at: c.createdAt.toISOString(),
        key: keys.get(c.keyId) ?? null,
        method: c.method,
        path: c.path,
        status: c.statusCode,
        ms: c.durationMs,
      })),
    },
  });
});

// ── Sharing events ───────────────────────────────────────────────────────────

/** Each partner of the server and whether it sees this event. */
partnersRouter.get('/:guildId/events/:eventId/partners', ...gate('creator'), async (req, res) => {
  const [guildId, eventId] = [param(req, 'guildId'), param(req, 'eventId')];
  const event = await prisma.event.findFirst({
    where: { id: eventId, guildId },
    select: { partnerShares: true },
  });
  if (!event) return deny(res, 404, 'Event not found');
  const partners = await prisma.partner.findMany({ where: { hostGuild: { guildId } }, orderBy: { createdAt: 'asc' } });
  const shareOf = new Map(event.partnerShares.map((s) => [s.partnerId, s.status]));
  const signups = await prisma.eventRsvp.groupBy({
    by: ['partnerId'],
    where: { eventId, partnerId: { not: null } },
    _count: true,
  });
  const count = new Map(signups.map((s) => [s.partnerId, s._count]));
  res.json({
    success: true,
    data: {
      partners: partners.map((p): EventPartnerStateDto => ({
        partnerId: p.id,
        name: p.name,
        tag: p.tag,
        shareMode: p.shareMode === 'AUTO' ? 'auto' : 'pick',
        status: p.status === 'ACTIVE' ? 'active' : 'suspended',
        shared: p.shareMode === 'AUTO' ? shareOf.get(p.id) !== 'REMOVED' : shareOf.get(p.id) === 'ACTIVE',
        signups: count.get(p.id) ?? 0,
      })),
    },
  });
});

partnersRouter.put('/:guildId/events/:eventId/partners/:partnerId', ...gate('creator'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const r = await sharePartnerEvent(p.id, param(req, 'guildId'), param(req, 'eventId'), await me(req));
  if (!r.ok) return deny(res, r.refusal.status, r.refusal.error);
  res.json({ success: true, data: { shared: true, changed: r.changed } });
});

partnersRouter.delete('/:guildId/events/:eventId/partners/:partnerId', ...gate('creator'), async (req, res) => {
  const p = await partnerIn(req, res);
  if (!p) return;
  const r = await unsharePartnerEvent(p, param(req, 'guildId'), param(req, 'eventId'), await me(req));
  if (!r.ok) return deny(res, r.refusal.status, r.refusal.error);
  res.json({ success: true, data: { shared: false, removedSignups: r.removedSignups } });
});

// ── Proposals ────────────────────────────────────────────────────────────────

/** An answered proposal as the queue shows it, with who sent it. */
async function withPartner(p: PartnerProposalDto): Promise<HostProposalDto> {
  const row = await prisma.partnerProposal.findUniqueOrThrow({
    where: { id: p.id },
    select: { partner: { select: { id: true, name: true, tag: true } } },
  });
  return { ...p, partner: row.partner };
}

partnersRouter.get('/:guildId/partner-proposals', ...gate('creator'), async (req, res) => {
  const status = req.query['status'];
  const map = { pending: 'PENDING', approved: 'APPROVED', rejected: 'REJECTED' } as const;
  if (status !== undefined && !(typeof status === 'string' && status in map))
    return deny(res, 400, 'status must be pending, approved or rejected');
  const rows = await prisma.partnerProposal.findMany({
    where: {
      partner: { hostGuild: { guildId: param(req, 'guildId') } },
      ...(status ? { status: map[status as keyof typeof map] } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: { partner: { select: { id: true, name: true, tag: true } } },
  });
  res.json({
    success: true,
    data: { proposals: rows.map((r): HostProposalDto => ({ ...toProposalDto(r), partner: r.partner })) },
  });
});

partnersRouter.post('/:guildId/partner-proposals/:proposalId/approve', ...gate('creator'), async (req, res) => {
  const raw = ((req.body as { changes?: unknown })?.changes ?? null) as Record<string, unknown> | null;
  let changes: Parameters<typeof reviewProposal>[3] & { approve: true };
  if (raw) {
    // Changes go through the same checks as a proposal (start ahead, end after start, roles…).
    const base = await prisma.partnerProposal.findFirst({
      where: { id: param(req, 'proposalId'), partner: { hostGuild: { guildId: param(req, 'guildId') } } },
    });
    if (!base) return deny(res, 404, 'Proposal not found');
    const merged = cleanProposal(
      {
        name: base.name,
        description: base.description,
        musterPoint: base.musterPoint,
        startTime: base.startTime.toISOString(),
        endTime: base.endTime?.toISOString() ?? null,
        roles: JSON.parse(base.roles),
        ...raw,
      },
      Date.now(),
    );
    if (merged.error !== undefined) return deny(res, 400, merged.error);
    changes = { approve: true, changes: merged.value };
  } else changes = { approve: true };
  const r = await reviewProposal(param(req, 'guildId'), param(req, 'proposalId'), await me(req), changes);
  if (!r.ok) return deny(res, r.status, r.error);
  res.json({ success: true, data: await withPartner(r.proposal) });
});

partnersRouter.post('/:guildId/partner-proposals/:proposalId/reject', ...gate('creator'), async (req, res) => {
  const reason = (req.body as { reason?: unknown })?.reason;
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > 500))
    return deny(res, 400, 'reason must be text of at most 500 characters');
  const r = await reviewProposal(param(req, 'guildId'), param(req, 'proposalId'), await me(req), {
    approve: false,
    reason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
  });
  if (!r.ok) return deny(res, r.status, r.error);
  res.json({ success: true, data: await withPartner(r.proposal) });
});
