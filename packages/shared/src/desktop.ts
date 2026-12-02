// Desktop link (v1.66.0): rules shared by the API, the website and the tests for
// desktop apps (Smart Citizen) that sign in to ASOP, sync a member's owned
// blueprints and receive overlay alerts. Pure functions only.

// ── Sign-in (device code) ─────────────────────────────────────────────────────

/** What a desktop token may do. A token never reaches cookie or admin routes. */
export const DESKTOP_SCOPES = ['blueprints:read', 'blueprints:write', 'alerts:read'] as const;
export type DesktopScope = (typeof DESKTOP_SCOPES)[number];

/** How long a sign-in code shown in the app stays valid. */
export const DEVICE_CODE_TTL_MS = 10 * 60_000;
/** How often the app may ask whether the code was approved. */
export const DEVICE_POLL_INTERVAL_S = 5;
/** A token nobody used for this long stops working. */
export const DESKTOP_TOKEN_IDLE_MS = 90 * 24 * 60 * 60_000;
/** How often a token's last use is written (no write on every request). */
export const DESKTOP_TOKEN_TOUCH_MS = 10 * 60_000;
/** Most devices one person can have linked at once. */
export const MAX_DESKTOP_DEVICES = 10;

/** Letters for sign-in codes: no 0/O, 1/I/L, 5/S, 2/Z, so a code read aloud or typed can't be misread. */
export const USER_CODE_ALPHABET = 'ABCDEFGHJKMNPQRTUVWXY346789';

/** A sign-in code from random bytes (8 letters, shown as ABCD-EFGH). */
export function userCodeFrom(bytes: Uint8Array): string {
  if (bytes.length < 8) throw new Error('need 8 bytes');
  let s = '';
  for (let i = 0; i < 8; i++) s += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** A typed sign-in code in its stored form, or null when it can't be one. Ignores case, spaces and dashes. */
export function normalizeUserCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== 8) return null;
  for (const c of s) if (!USER_CODE_ALPHABET.includes(c)) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** A device's name as the person gave it: printable, trimmed, at most 60 characters. */
export function cleanDeviceLabel(input: unknown): string {
  const s = typeof input === 'string' ? input.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  return s.slice(0, 60) || 'Desktop app';
}

/** An app version as sent ("3.1.0"), or null. */
export function cleanAppVersion(input: unknown): string | null {
  return typeof input === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(input) ? input : null;
}

export function parseScopes(json: string): DesktopScope[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v)
      ? (v.filter((s) => (DESKTOP_SCOPES as readonly string[]).includes(s)) as DesktopScope[])
      : [];
  } catch {
    return [];
  }
}

export interface DesktopDeviceDto {
  id: string;
  label: string;
  appVersion: string | null;
  scopes: DesktopScope[];
  createdAt: string;
  lastUsedAt: string;
}

export interface DeviceLinkStartDto {
  deviceCode: string;
  userCode: string;
  verifyUrl: string;
  expiresIn: number;
  interval: number;
}

export interface PendingDeviceDto {
  userCode: string;
  label: string;
  appVersion: string | null;
  createdAt: string;
  expiresAt: string;
}

// ── Owned blueprints ──────────────────────────────────────────────────────────

/** Where an ownership change came from. On a tie in time, the earlier one in this list wins. */
export const BLUEPRINT_SOURCES = ['MANUAL', 'LOG', 'IMPORT'] as const;
export type BlueprintSource = (typeof BLUEPRINT_SOURCES)[number];
/** Only these channels share the account's progression; test servers are never synced. */
export const BLUEPRINT_CHANNELS = ['LIVE', 'HOTFIX'] as const;
export type BlueprintChannel = (typeof BLUEPRINT_CHANNELS)[number];

/** Blueprints didn't exist in Star Citizen before March 2026 (same floor as Smart Citizen). */
export const BLUEPRINT_EPOCH_MS = Date.UTC(2026, 2, 1);
/** A change dated further ahead than this is clamped to when it arrived. */
export const BLUEPRINT_FUTURE_SKEW_MS = 5 * 60_000;
/** Most rows in one upload (keeps a request well under the API's 100 kB body limit). */
export const BLUEPRINT_BATCH_MAX = 500;
/** How long an upload's receipt is kept, so a retried upload returns the same answer. */
export const BLUEPRINT_BATCH_KEEP_MS = 30 * 24 * 60 * 60_000;

/** The matching key of a blueprint name: lower case, single spaces, straight quotes. */
export function blueprintNameKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201c\u201d]/g, (c) => (c === '\u2018' || c === '\u2019' ? "'" : '"'))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface BlueprintChangeIn {
  name: string;
  displayName?: string;
  owned: boolean;
  changedAt: string;
  source: BlueprintSource;
  channel: BlueprintChannel;
  gameBuild?: string | null;
}

export interface CleanBlueprintChange {
  nameKey: string;
  displayName: string;
  owned: boolean;
  changedAt: Date;
  source: BlueprintSource;
  channel: BlueprintChannel;
  gameBuild: string | null;
}

/** One uploaded row checked and cleaned, or a reason it was refused. `now` clamps future times. */
export function cleanBlueprintChange(raw: unknown, now: number): CleanBlueprintChange | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'not an object' };
  const r = raw as Record<string, unknown>;
  if (typeof r['name'] !== 'string' || !r['name'].trim() || r['name'].length > 200) return { error: 'name' };
  if (typeof r['owned'] !== 'boolean') return { error: 'owned' };
  if (!(BLUEPRINT_SOURCES as readonly unknown[]).includes(r['source'])) return { error: 'source' };
  if (!(BLUEPRINT_CHANNELS as readonly unknown[]).includes(r['channel'])) return { error: 'channel' };
  // ISO-8601 with a zone; Date.parse alone accepts zone-less local times.
  if (typeof r['changedAt'] !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(r['changedAt'])) return { error: 'changedAt' };
  let t = Date.parse(r['changedAt']);
  if (Number.isNaN(t)) return { error: 'changedAt' };
  if (t < BLUEPRINT_EPOCH_MS) return { error: 'changedAt before blueprints existed' };
  if (t > now + BLUEPRINT_FUTURE_SKEW_MS) t = now;
  const display =
    typeof r['displayName'] === 'string' && r['displayName'].trim() ? r['displayName'].trim() : r['name'].trim();
  const build = typeof r['gameBuild'] === 'string' && r['gameBuild'].length <= 40 ? r['gameBuild'] : null;
  return {
    nameKey: blueprintNameKey(r['name']),
    displayName: display.slice(0, 200),
    owned: r['owned'],
    changedAt: new Date(t),
    source: r['source'] as BlueprintSource,
    channel: r['channel'] as BlueprintChannel,
    gameBuild: build,
  };
}

/**
 * Whether an incoming change replaces the stored row: the newer change wins; on
 * the same moment MANUAL beats LOG beats IMPORT; an identical change is a no-op.
 */
export function blueprintChangeWins(
  incoming: { changedAt: Date; source: BlueprintSource; owned: boolean },
  stored: { changedAt: Date; source: string; owned: boolean } | null,
): boolean {
  if (!stored) return true;
  const a = incoming.changedAt.getTime(),
    b = stored.changedAt.getTime();
  if (a !== b) return a > b;
  const rank = (s: string) => {
    const i = (BLUEPRINT_SOURCES as readonly string[]).indexOf(s);
    return i < 0 ? BLUEPRINT_SOURCES.length : i;
  };
  if (rank(incoming.source) !== rank(stored.source)) return rank(incoming.source) < rank(stored.source);
  return false; // same moment, same source: nothing new
}

/**
 * Within one upload, keep each blueprint's winning change only, so the order
 * rows arrive in never matters.
 */
export function collapseBlueprintChanges(rows: CleanBlueprintChange[]): CleanBlueprintChange[] {
  const best = new Map<string, CleanBlueprintChange>();
  for (const r of rows) {
    const cur = best.get(r.nameKey) ?? null;
    if (blueprintChangeWins(r, cur)) best.set(r.nameKey, r);
  }
  return [...best.values()];
}

export interface BlueprintSyncResult {
  batchId: string;
  applied: number;
  stale: number;
  unresolved: number;
  rejected: { index: number; error: string }[];
}

export interface OwnedBlueprintDto {
  name: string;
  nameKey: string;
  blueprintUuid: string | null;
  owned: boolean;
  changedAt: string;
  source: string;
  channel: string;
}

/** The batch id a client sends: a UUID, so receipts can't collide by accident. */
export function isBatchId(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

// ── Overlay alerts ────────────────────────────────────────────────────────────

export const OVERLAY_ALERT_KINDS = ['event.starting', 'trade.request', 'loot.open'] as const;
export type OverlayAlertKind = (typeof OVERLAY_ALERT_KINDS)[number];

/** An event alert starts this long before the event. */
export const EVENT_ALERT_LEAD_MS = 15 * 60_000;
/** …and is no longer shown this long after it started. */
export const EVENT_ALERT_AFTER_MS = 5 * 60_000;
/** A reschedule smaller than this keeps the same alert (no second banner). */
export const EVENT_ALERT_RESCHEDULE_MS = 2 * 60_000;
export const TRADE_ALERT_TTL_MS = 24 * 60 * 60_000;
export const LOOT_ALERT_TTL_MS = 2 * 60 * 60_000;
/** Acks are kept this long (longer than any alert lives). */
export const ALERT_ACK_KEEP_MS = 3 * 24 * 60 * 60_000;

/**
 * The version part of an event alert's id: the start time rounded down to
 * EVENT_ALERT_RESCHEDULE_MS, so a nudge of a minute keeps the id and a real
 * reschedule makes a new one.
 */
export function eventAlertVersion(startTime: Date): string {
  return String(Math.floor(startTime.getTime() / EVENT_ALERT_RESCHEDULE_MS));
}

export function overlayAlertId(kind: OverlayAlertKind, entityId: string, version: string): string {
  return `${kind}:${entityId}:${version}`;
}

export function isOverlayAlertId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 200) return false;
  const kind = v.split(':')[0];
  return (OVERLAY_ALERT_KINDS as readonly string[]).includes(kind ?? '') && v.split(':').length === 3;
}

export interface OverlayAlertDto {
  id: string;
  kind: OverlayAlertKind;
  title: string;
  body: string;
  /** Discord server the alert is about, when there is one */
  guildId: string | null;
  /** When the thing happens (event start), or when it happened (trade, loot) */
  at: string;
  expiresAt: string;
  /** A link on the website for more */
  url: string | null;
}

/** Overlay switches in UserNotificationPrefs, by alert kind. */
export const OVERLAY_PREF_FOR: Record<
  OverlayAlertKind,
  'overlayEventStarting' | 'overlayTradeRequest' | 'overlayLootOpen'
> = {
  'event.starting': 'overlayEventStarting',
  'trade.request': 'overlayTradeRequest',
  'loot.open': 'overlayLootOpen',
};
