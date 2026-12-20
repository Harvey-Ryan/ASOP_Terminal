// Partner API (v1.80.0): other orgs' own tools read a host server's shared
// events and rosters, sign their own members up, and propose events, with a key
// the host's admins issue. Design: docs/features/partners/partner-api.md.
// This file holds the rules and the shapes both sides agree on; the database
// side is apps/api/src/lib/partners.ts, the routes apps/api/src/server/routes/partnerApi.ts.

import { eventPhase } from './desktop.js';

export const PARTNER_KEY_PREFIX = 'asop_pk_';

export const PARTNER_SCOPES = ['events:read', 'roster:read', 'roster:write', 'proposals:write'] as const;
export type PartnerScope = (typeof PARTNER_SCOPES)[number];

/** Scopes from a stored JSON list or a request body; unknown ones are dropped, order kept, no repeats. */
export function parsePartnerScopes(raw: unknown): PartnerScope[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: PartnerScope[] = [];
  for (const s of list)
    if ((PARTNER_SCOPES as readonly string[]).includes(s as string) && !out.includes(s as PartnerScope))
      out.push(s as PartnerScope);
  return out;
}

/** Calls per key per minute. Reads are GETs; everything else is a write. */
export const PARTNER_RATE_LIMITS = { windowMs: 60_000, read: 120, write: 30 } as const;
export const PARTNER_PAGE_DEFAULT = 50;
export const PARTNER_PAGE_MAX = 100;
/** Change-feed rows and call logs are kept this long. */
export const PARTNER_CHANGE_KEEP_DAYS = 30;
export const PARTNER_CALL_KEEP_DAYS = 30;
/** A repeated Idempotency-Key within this gets the first answer. */
export const PARTNER_IDEMPOTENCY_MS = 24 * 60 * 60_000;
/** Most open proposals one partner may have waiting. */
export const PARTNER_PROPOSALS_OPEN_MAX = 20;
/** Most keys one partner may have at once (not revoked). */
export const PARTNER_KEYS_MAX = 5;
/** Most partners one host server may add. */
export const PARTNERS_PER_HOST_MAX = 50;
/** Webhook retries after a failed delivery; after the last one it's switched off. */
export const PARTNER_WEBHOOK_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 24 * 3600_000];
/** Changes sent in one webhook delivery. */
export const PARTNER_WEBHOOK_BATCH = 50;
/** A partner should refuse a delivery whose timestamp is older than this. */
export const PARTNER_WEBHOOK_TOLERANCE_S = 300;

export const PARTNER_CHANGE_TYPES = [
  'event.shared',
  'event.updated',
  'event.cancelled',
  'event.unshared',
  'roster.changed',
  'proposal.reviewed',
] as const;
export type PartnerChangeType = (typeof PARTNER_CHANGE_TYPES)[number];

/** Whether the Partner API is switched on (PARTNER_API_ENABLED=on). */
export function partnerApiOn(env: Record<string, string | undefined>): boolean {
  return env['PARTNER_API_ENABLED'] === 'on';
}

// ── Answers (the contract: packages/shared/openapi/partner.json) ─────────────

export type PartnerEventStatus = 'scheduled' | 'live' | 'ended' | 'cancelled';

export interface PartnerRoleDto {
  id: string;
  name: string;
  slots: number;
  filled: number;
  waitlisted: number;
  /** The role takes only members of one server; a partner can't fill it unless that's its own server. */
  restricted: boolean;
}

export interface PartnerEventDto {
  id: string;
  name: string;
  description: string | null;
  musterPoint: string | null;
  startTime: string;
  endTime: string | null;
  status: PartnerEventStatus;
  recurring: boolean;
  host: { name: string; tag: string };
  roles: PartnerRoleDto[];
  signups: { total: number; confirmed: number; maybe: number; waitlisted: number };
  briefingSummary: string | null;
  url: string;
  updatedAt: string;
}

export type PartnerSignupStatus = 'confirmed' | 'maybe' | 'waitlisted';
export type PartnerSignupSource = 'host' | 'ally' | 'partner';

export interface PartnerRosterEntryDto {
  displayName: string;
  role: { id: string; name: string } | null;
  status: PartnerSignupStatus;
  /** The role they're in line for, if any (they may hold another role meanwhile). */
  waitingFor: { id: string; name: string } | null;
  org: { tag: string };
  source: PartnerSignupSource;
  /** Made through this partner, or from the partner's own Discord server. */
  mine: boolean;
  /** Only for the partner's own members (`mine`). */
  discordId?: string;
  updatedAt: string;
}

export interface PartnerRosterDto {
  eventId: string;
  entries: PartnerRosterEntryDto[];
}

export interface PartnerChangeDto {
  seq: number;
  type: PartnerChangeType;
  eventId: string | null;
  proposalId: string | null;
  at: string;
}

export interface PartnerProposalDto {
  id: string;
  name: string;
  description: string | null;
  musterPoint: string | null;
  startTime: string;
  endTime: string | null;
  roles: { name: string; count: number }[];
  note: string | null;
  status: 'pending' | 'approved' | 'rejected';
  eventId: string | null;
  reason: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

export interface PartnerMeDto {
  partner: { id: string; name: string; tag: string; shareMode: 'auto' | 'pick' };
  host: { name: string; tag: string };
  key: { label: string; prefix: string; scopes: PartnerScope[]; expiresAt: string | null };
  rateLimits: { windowSeconds: number; reads: number; writes: number };
  webhook: { url: string; active: boolean } | null;
}

// ── The host's side (website routes under /api/guilds/:guildId/partners…) ───

export interface PartnerKeyAdminDto {
  id: string;
  label: string;
  /** The first characters after asop_pk_, to tell keys apart; the key itself is shown only when made. */
  prefix: string;
  scopes: PartnerScope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface PartnerWebhookAdminDto {
  url: string;
  active: boolean;
  failures: number;
  lastSuccessAt: string | null;
  lastError: string | null;
  disabledAt: string | null;
}

export interface PartnerAdminDto {
  id: string;
  name: string;
  tag: string;
  discordGuildId: string | null;
  shareMode: 'auto' | 'pick';
  status: 'active' | 'suspended';
  createdAt: string;
  keys: PartnerKeyAdminDto[];
  webhook: PartnerWebhookAdminDto | null;
}

export interface PartnerCallDto {
  at: string;
  key: string | null;
  method: string;
  path: string;
  status: number;
  ms: number;
}

/** One partner of the server and whether it sees one event (the event page's Partners row). */
export interface EventPartnerStateDto {
  partnerId: string;
  name: string;
  tag: string;
  shareMode: 'auto' | 'pick';
  status: 'active' | 'suspended';
  shared: boolean;
  signups: number;
}

/** A proposal in the host's queue, with who sent it. */
export interface HostProposalDto extends PartnerProposalDto {
  partner: { id: string; name: string; tag: string };
}

/** Error codes the Partner API answers with (`code` beside `error`). */
export const PARTNER_ERROR_CODES = [
  'not_enabled',
  'unauthorized',
  'forbidden_scope',
  'not_found',
  'bad_request',
  'rate_limited',
  'idempotency_required',
  'idempotency_conflict',
  'signups_closed',
  'already_signed_up',
  'not_your_signup',
  'not_signed_up',
  'unknown_role',
  'role_restricted',
  'cursor_expired',
  'too_many_proposals',
] as const;
export type PartnerErrorCode = (typeof PARTNER_ERROR_CODES)[number];

// ── Rules ────────────────────────────────────────────────────────────────────

/** An event's status as partners see it, from ASOP's status and the clock. */
export function partnerEventStatus(
  e: { startTime: Date | string; endTime?: Date | string | null; status: string; endedAt?: Date | string | null },
  now: Date | number,
): PartnerEventStatus {
  const p = eventPhase(e, now);
  return p === 'soon' || p === 'upcoming' ? 'scheduled' : p;
}

/** Sign-ups close when the event has ended or was called off (ASOP's own rule for its buttons and website). */
export function partnerSignupsOpen(status: string): boolean {
  return status === 'PENDING' || status === 'ACTIVE';
}

/** A roster row's status: maybe, in line without a role, or confirmed. */
export function partnerSignupStatus(
  r: { tentative: boolean; role: string | null },
  waiting: boolean,
): PartnerSignupStatus {
  if (r.tentative) return 'maybe';
  if (waiting && r.role === null) return 'waitlisted';
  return 'confirmed';
}

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9-]{8,64}$/;

/** Discord ids are 17–20 digits today; allow a little room either way. */
export const DISCORD_ID_RE = /^\d{15,22}$/;

export interface PartnerInput {
  name: string;
  tag: string;
  discordGuildId: string | null;
  shareMode: 'AUTO' | 'PICK';
}

/** A host admin's partner details, cleaned; `error` says what's wrong. `partial` allows leaving fields out. */
export function cleanPartnerInput(
  body: unknown,
  partial = false,
): { value: Partial<PartnerInput>; error?: undefined } | { error: string; value?: undefined } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const out: Partial<PartnerInput> = {};
  if (b.name !== undefined || !partial) {
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 100) return { error: 'name must be 1 to 100 characters' };
    out.name = name;
  }
  if (b.tag !== undefined || !partial) {
    const tag = typeof b.tag === 'string' ? b.tag.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,12}$/.test(tag)) return { error: 'tag must be 1 to 12 letters, digits, _ or -' };
    out.tag = tag;
  }
  if (b.discordGuildId !== undefined) {
    if (b.discordGuildId === null || b.discordGuildId === '') out.discordGuildId = null;
    else if (typeof b.discordGuildId === 'string' && DISCORD_ID_RE.test(b.discordGuildId))
      out.discordGuildId = b.discordGuildId;
    else return { error: 'discordGuildId must be a Discord server id' };
  } else if (!partial) out.discordGuildId = null;
  if (b.shareMode !== undefined || !partial) {
    const m = typeof b.shareMode === 'string' ? b.shareMode.toUpperCase() : 'PICK';
    if (m !== 'AUTO' && m !== 'PICK') return { error: 'shareMode must be auto or pick' };
    out.shareMode = m;
  }
  return { value: out };
}

export interface ProposalInput {
  name: string;
  description: string | null;
  musterPoint: string | null;
  startTime: Date;
  endTime: Date | null;
  roles: { name: string; count: number }[];
  note: string | null;
}

const optText = (v: unknown, max: number, field: string): string | null | Error => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > max)
    return new Error(`${field} must be text of at most ${max} characters`);
  return v.trim() || null;
};

/** A partner's proposed event, cleaned. Start must be ahead (at most a year), end after start. */
export function cleanProposal(
  body: unknown,
  now: Date | number,
): { value: ProposalInput; error?: undefined } | { error: string; value?: undefined } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 200) return { error: 'name must be 1 to 200 characters' };
  const t = typeof now === 'number' ? now : now.getTime();
  const start = typeof b.startTime === 'string' ? new Date(b.startTime) : null;
  if (!start || isNaN(start.getTime())) return { error: 'startTime must be an ISO date-time' };
  if (start.getTime() <= t) return { error: 'startTime must be in the future' };
  if (start.getTime() > t + 366 * 86_400_000) return { error: 'startTime must be within a year' };
  let end: Date | null = null;
  if (b.endTime !== undefined && b.endTime !== null) {
    end = typeof b.endTime === 'string' ? new Date(b.endTime) : null;
    if (!end || isNaN(end.getTime())) return { error: 'endTime must be an ISO date-time' };
    if (end.getTime() <= start.getTime()) return { error: 'endTime must be after startTime' };
  }
  const description = optText(b.description, 2000, 'description');
  if (description instanceof Error) return { error: description.message };
  const musterPoint = optText(b.musterPoint, 300, 'musterPoint');
  if (musterPoint instanceof Error) return { error: musterPoint.message };
  const note = optText(b.note, 500, 'note');
  if (note instanceof Error) return { error: note.message };
  const roles: { name: string; count: number }[] = [];
  if (b.roles !== undefined) {
    if (!Array.isArray(b.roles) || b.roles.length > 25) return { error: 'roles must be a list of at most 25' };
    for (const r of b.roles as unknown[]) {
      const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
      const rn = typeof o.name === 'string' ? o.name.trim() : '';
      const count = o.slots ?? o.count;
      if (!rn || rn.length > 50) return { error: 'each role needs a name of 1 to 50 characters' };
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 100)
        return { error: 'each role needs slots from 1 to 100' };
      roles.push({ name: rn, count });
    }
  }
  return { value: { name, description, musterPoint, startTime: start, endTime: end, roles, note } };
}

// ── Webhook addresses ────────────────────────────────────────────────────────

/** Whether an IP address is one a webhook may not reach (private, loopback, link-local, CGNAT, multicast…). */
export function isBlockedAddress(ip: string): boolean {
  const v = ip.trim().toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v.replace(/^::ffff:/, ''));
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 192 && b === 0) return true; // 192.0.0.0/24, 192.0.2.0/24 (special and documentation)
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a >= 224) return true; // multicast and reserved
    return false;
  }
  if (!v.includes(':')) return true; // not an address we understand
  if (v === '::' || v === '::1') return true;
  if (v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')) return true; // link-local
  if (v.startsWith('fc') || v.startsWith('fd')) return true; // unique local
  if (v.startsWith('ff')) return true; // multicast
  if (v.startsWith('64:ff9b:') || v.startsWith('2001:db8')) return true; // NAT64, documentation
  return false;
}

/** A webhook address a host admin entered: https, a host name or public address, no credentials, ≤ 500 chars. */
export function cleanWebhookUrl(raw: unknown): { url: string; error?: undefined } | { error: string; url?: undefined } {
  if (typeof raw !== 'string' || raw.length > 500) return { error: 'url must be an https address' };
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: 'url must be an https address' };
  }
  if (u.protocol !== 'https:') return { error: 'url must be an https address' };
  if (u.username || u.password) return { error: 'url must not hold a user name or password' };
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal'))
    return { error: 'url must be a public address' };
  if ((/^[\d.]+$/.test(host) || host.includes(':')) && isBlockedAddress(host))
    return { error: 'url must be a public address' };
  u.hash = '';
  return { url: u.toString() };
}
