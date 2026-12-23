// Desktop link (v1.66.0): rules shared by the API, the website and the tests for
// desktop apps (Smart Citizen) that sign in to ASOP, sync a member's owned
// blueprints and receive overlay alerts. Pure functions only.

// ── Sign-in (device code) ─────────────────────────────────────────────────────

/** What a desktop token may do. A token never reaches cookie or admin routes. */
export const DESKTOP_SCOPES = [
  'blueprints:read',
  'blueprints:write',
  'alerts:read',
  // v1.68.0: the overlay's Events tab (list, then sign up / maybe / leave / waitlist).
  'events:read',
  'events:write',
  // v1.69.0: the app's Home panels (loot rolls, who's in game) and the opt-in presence heartbeat.
  'loot:read',
  'presence:read',
  'presence:write',
  // Overlay tabs (reads): Trades and Jobs (Loot uses loot:read). docs/features/desktop/overlay-tabs.md
  'market:read',
  'jobs:read',
  // Overlay tabs (writes): take/leave a job, pick on my snake-draft turn. Also need DESKTOP_WRITES=on.
  'jobs:write',
  'loot:write',
  // One login (v1.70.0): the app's "Open on website" links arrive signed in. Also needs DESKTOP_WEB_LINK=on.
  'web:link',
  // v1.73.0: the person's Discord roles per ASOP server, so the app maps features to org roles.
  'roles:read',
  // v1.74.0: help calls (see and answer org mates' calls; open, update and cancel your own). Also needs DESKTOP_HELP=on.
  'help:read',
  'help:write',
  // v1.75.0: parties (see your party and asks; make, join, run and leave one, heartbeat). Also needs DESKTOP_PARTIES=on.
  'party:read',
  'party:write',
  // v1.78.0: Toad Uplink's 3D models (the list, and short-lived links to one). Also needs DESKTOP_MODELS=on.
  'models:read',
  // v1.79.0: upload Toad's model files and replace the model list (MODELS_UPLOADERS and platform admins only).
  'models:write',
] as const;
export type DesktopScope = (typeof DESKTOP_SCOPES)[number];

// ── Error reports from the app (docs/features/desktop/desktop-link.md) ─────────

/**
 * What the app sends to POST /api/desktop/errors (any signed-in token, no scope,
 * so no one has to sign in again). The app sends only when the player turned
 * error reports on (off by default).
 */
export interface DesktopErrorReport {
  message: string;
  /** A Python traceback */
  stack?: string | null;
  /** crash | error | warning, or the app's own word */
  kind?: string | null;
  /** ASOP's ref when the error came from one of its answers */
  ref?: string | null;
  /** The app's version (cleanAppVersion) */
  version?: string | null;
}
/** Reports one device may send per minute; more answer 429. */
export const DESKTOP_ERRORS_PER_MINUTE = 10;

/**
 * Takes the person's account name out of local paths before anything is
 * stored: C:\Users\<name>\…, /home/<name>/…, /Users/<name>/… keep the folder
 * but not the name. The app does the same before sending; this is the backstop.
 */
export function scrubLocalPaths(text: string): string {
  return text
    .replace(/([A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+)[^\\/"'\r\n]+/gi, '$1~')
    .replace(/(\/(?:home|Users)\/)[^/"'\s]+/g, '$1~');
}

// ── One login: from the app to the website (docs/features/desktop/desktop-link.md) ──

/** Whether the app may open the website signed in (DESKTOP_WEB_LINK=on). */
export function desktopWebLinkOn(env: Record<string, string | undefined>): boolean {
  return env['DESKTOP_WEB_LINK'] === 'on';
}
/** How long a one-time website sign-in link works. */
export const WEB_LINK_TTL_MS = 60_000;
/** At most this many unused links per device at once (older unused ones are dropped). */
export const MAX_WEB_LINKS_PER_DEVICE = 5;
/** POST /api/desktop/web-link answer: the app builds the address itself from the code. */
export interface DesktopWebLinkDto {
  /** One-time code for GET /api/auth/desktop-link?code=… */
  code: string;
  /** Where the browser lands, as accepted (a /dashboard or /tools path). */
  path: string;
  expiresAt: string;
}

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

// ── Overlay events (v1.68.0) ──────────────────────────────────────────────────
// The overlay's Events tab and its "event starting" banner share one idea of
// where an event is in its life (eventPhase), so the two can never disagree.
// `status` alone can't say it: events turn ACTIVE as soon as their Discord
// setup is done, often days before they start.

export const EVENT_PHASES = ['upcoming', 'soon', 'live', 'ended', 'cancelled'] as const;
export type EventPhase = (typeof EVENT_PHASES)[number];

/** A started event with no end time that nothing ended is treated as over after this (the bot's own safety net). */
export const EVENT_STALE_LIVE_MS = 24 * 60 * 60_000;
/** An ended event stays on the Events tab this long, marked Ended. */
export const EVENT_ENDED_KEEP_MS = 60 * 60_000;
/** How far ahead the Events tab looks by default, and at most. */
export const DESKTOP_EVENTS_DEFAULT_DAYS = 7;
export const DESKTOP_EVENTS_MAX_DAYS = 14;
/** How far back the list reaches (a live event, or an ended one still kept). */
export const DESKTOP_EVENTS_PAST_MS = EVENT_STALE_LIVE_MS + EVENT_ENDED_KEEP_MS;
/** Most events in one answer. */
export const DESKTOP_EVENTS_MAX = 30;

export interface EventTimes {
  startTime: Date | string;
  endTime?: Date | string | null;
  /** PENDING | ACTIVE | ENDED | COMPLETED | CANCELLED */
  status: string;
  /** When the bot ended it (Event.botEndedAt), for events with no end time. */
  endedAt?: Date | string | null;
}

const ms = (v: Date | string | number): number => (typeof v === 'number' ? v : new Date(v).getTime());

/** Where an event is in its life at `now`. */
export function eventPhase(e: EventTimes, now: Date | number): EventPhase {
  const t = ms(now);
  const start = ms(e.startTime);
  if (e.status === 'CANCELLED') return 'cancelled';
  if (e.status === 'ENDED' || e.status === 'COMPLETED') return 'ended';
  if (e.endTime && t >= ms(e.endTime)) return 'ended';
  if (t >= start) return !e.endTime && t - start >= EVENT_STALE_LIVE_MS ? 'ended' : 'live';
  return start - t <= EVENT_ALERT_LEAD_MS ? 'soon' : 'upcoming';
}

/** When an ended event ended: its end time, else when the bot ended it, else the stale cut-off. */
export function eventEndedAt(e: EventTimes): number {
  if (e.endTime) return ms(e.endTime);
  if (e.endedAt) return ms(e.endedAt);
  return ms(e.startTime) + EVENT_STALE_LIVE_MS;
}

/** Whether the "event starting" banner is due now (the person said yes; checked by the caller). */
export function eventAlertDue(e: EventTimes, now: Date | number): boolean {
  const p = eventPhase(e, now);
  return (p === 'soon' || p === 'live') && ms(now) < ms(e.startTime) + EVENT_ALERT_AFTER_MS;
}

/** When the banner for this event stops being shown. */
export function eventAlertExpiresAt(e: EventTimes): number {
  return ms(e.startTime) + EVENT_ALERT_AFTER_MS;
}

/**
 * Whether the Events tab lists an event at `now`: everything not over; an
 * ended one for EVENT_ENDED_KEEP_MS; a cancelled one only for people who were
 * signed up, until shortly after its start, so they see it was called off.
 */
export function keepOnOverlay(e: EventTimes, now: Date | number, signedUp: boolean): boolean {
  const p = eventPhase(e, now);
  if (p === 'ended') return ms(now) - eventEndedAt(e) < EVENT_ENDED_KEEP_MS;
  if (p === 'cancelled') return signedUp && ms(now) < ms(e.startTime) + EVENT_ALERT_AFTER_MS;
  return true;
}

/** The days a request asked for, within limits. */
export function desktopEventDays(raw: unknown): number {
  const n = typeof raw === 'string' && /^\d{1,3}$/.test(raw) ? Number(raw) : DESKTOP_EVENTS_DEFAULT_DAYS;
  return Math.min(Math.max(n, 1), DESKTOP_EVENTS_MAX_DAYS);
}

export type MyEventStatus = 'yes' | 'maybe' | 'none';

export interface DesktopEventRoleDto {
  /** What sign-up and waitlist requests send */
  key: string;
  name: string;
  count: number;
  taken: number;
  waiting: number;
  /** false when the role is only for members of another server */
  forMe: boolean;
}

export interface DesktopEventDto {
  id: string;
  name: string;
  /** The server that runs it */
  hostGuildId: string;
  hostName: string;
  /** Short server label (ally tag, else name) */
  hostTag: string;
  /** The server it's seen in: the one sign-ups from the overlay go through */
  guildId: string;
  /**
   * Every one of the reader's servers the event shows in on the website (the host if they can
   * see its events, and the accepted allies they can), `guildId` first. Sign-ups may go through
   * any of them. Added after v1.79.0: older apps read only `guildId`.
   */
  guildIds: string[];
  startTime: string;
  endTime: string | null;
  phase: EventPhase;
  /** Same as the banner's id part: changes when the start moves 2 min or more */
  startVersion: string;
  musterPoint: string | null;
  /** The briefing's objective, once published */
  briefingSummary: string | null;
  vcNames: string[];
  /** The Discord thread in the server it's seen in */
  threadUrl: string | null;
  webUrl: string;
  briefingUrl: string | null;
  yes: number;
  maybe: number;
  /** All role slots added up; null when the event has no roles */
  slots: number | null;
  roles: DesktopEventRoleDto[];
  mine: {
    status: MyEventStatus;
    /** Role key, null = Unassigned (or not signed up) */
    role: string | null;
    roleName: string | null;
    waitlistRole: string | null;
    waitlistRoleName: string | null;
    /** 1 = next in line */
    waitlistPlace: number | null;
  };
  /** Whether the overlay may change this person's sign-up (the website's rule for that server) */
  canChange: boolean;
}

export interface DesktopEventsDto {
  /** ASOP's clock, so the app can correct a PC clock that's off */
  serverNow: string;
  events: DesktopEventDto[];
  /** Events left out because the list was full */
  more: number;
  /** The person's ASOP servers whose events they can't see (no viewer role there) */
  hiddenServers: number;
  /** Discord wouldn't list the person's servers, so only their own sign-ups are shown */
  serversUnavailable: boolean;
}

/** Signed up first (by start), then the rest (by start), then cut to `max`. */
export function sortOverlayEvents<
  T extends { startTime: string; id: string; mine: { status: MyEventStatus; waitlistRole: string | null } },
>(events: readonly T[], max = DESKTOP_EVENTS_MAX): { events: T[]; more: number } {
  const signed = (e: T) => e.mine.status !== 'none' || e.mine.waitlistRole !== null;
  const sorted = [...events].sort(
    (a, b) =>
      Number(signed(b)) - Number(signed(a)) ||
      ms(a.startTime) - ms(b.startTime) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return { events: sorted.slice(0, max), more: Math.max(0, sorted.length - max) };
}

// ── Home panels (v1.69.0) ─────────────────────────────────────────────────────
// The app's Home: what the person may see in each of their ASOP servers
// (GET /me `access`), recent loot rolls (GET /loot/recent) and who is in game
// right now (GET/PUT /presence, opt-in). docs/features/desktop/home-panels.md

/** The person's highest standing in one server, by the website's own checks. */
export const DESKTOP_TIERS = ['manager', 'creator', 'viewer', 'member'] as const;
export type DesktopTier = (typeof DESKTOP_TIERS)[number];

export interface DesktopAccessDto {
  guildId: string;
  name: string;
  /** Short server label (ally tag, else name) */
  tag: string;
  tier: DesktopTier;
  /** Whether the server has the Event Bot, Loot, Job Board and Marketplace modules on */
  modules: { events: boolean; loot: boolean; jobs: boolean; market: boolean };
}

export interface DesktopMeDto {
  discordId: string;
  username: string;
  deviceId: string;
  scopes: DesktopScope[];
  /** The person's ASOP servers whose tier is known */
  access: DesktopAccessDto[];
  /** Discord couldn't list the person's servers, or say their roles in some: those aren't in `access` */
  serversUnavailable: boolean;
}

export const DESKTOP_LOOT_DEFAULT_DAYS = 7;
export const DESKTOP_LOOT_MAX_DAYS = 30;
export const DESKTOP_LOOT_DEFAULT_LIMIT = 20;
export const DESKTOP_LOOT_MAX_LIMIT = 50;

const intParam = (raw: unknown, dflt: number, max: number): number => {
  const n = typeof raw === 'string' && /^\d{1,4}$/.test(raw) ? Number(raw) : dflt;
  return Math.min(Math.max(n, 1), max);
};
/** The days a loot request asked for, within limits. */
export function desktopLootDays(raw: unknown): number {
  return intParam(raw, DESKTOP_LOOT_DEFAULT_DAYS, DESKTOP_LOOT_MAX_DAYS);
}
/** The number of rolls a loot request asked for, within limits. */
export function desktopLootLimit(raw: unknown): number {
  return intParam(raw, DESKTOP_LOOT_DEFAULT_LIMIT, DESKTOP_LOOT_MAX_LIMIT);
}

export interface DesktopLootRollDto {
  /** The award (LootAssignment) id */
  id: string;
  /** The server it's seen in */
  guildId: string;
  guildTag: string;
  sessionId: string;
  /** The event's name, else the standalone session's name */
  eventName: string | null;
  itemName: string;
  quantity: number;
  /** RANDOM_ROLL | DKP | SNAKE_DRAFT | COMMODITY_DRAFT */
  method: string;
  winner: { discordId: string; username: string };
  rollValue: number | null;
  dkpSpent: number | null;
  assignedAt: string;
  /** Only for the host server's event creators and officers (they hand loot out); null for everyone else */
  delivered: boolean | null;
  /** The reader won it */
  mine: boolean;
}

export interface DesktopLootRecentDto {
  serverNow: string;
  /** The person's ASOP servers left out: no viewer role there, or Loot is off */
  hiddenGuilds: number;
  /** Discord couldn't list the person's servers or say their roles in some, so rows may be missing */
  serversUnavailable: boolean;
  /** Newest first */
  rolls: DesktopLootRollDto[];
}

/** A heartbeat older than this means the player isn't in game any more. */
export const PRESENCE_TTL_MS = 180_000;
/** Heartbeats closer together than this that change nothing are not written. */
export const PRESENCE_MIN_WRITE_MS = 20_000;
/** Rows nobody has heartbeated for this long are cleared now and then. */
export const PRESENCE_KEEP_MS = 24 * 60 * 60_000;

/** A presence heartbeat's body, checked, or null. */
export function cleanPresenceBody(raw: unknown): { inGame: boolean; sharing: boolean } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r['inGame'] !== 'boolean' || typeof r['sharing'] !== 'boolean') return null;
  return { inGame: r['inGame'], sharing: r['sharing'] };
}

/** Whether a stored presence row shows the player as in game at `now`. */
export function presenceLive(
  row: { sharing: boolean; inGame: boolean; lastSeen: Date | string },
  now: Date | number,
): boolean {
  return row.sharing && row.inGame && ms(now) - ms(row.lastSeen) < PRESENCE_TTL_MS;
}

export interface DesktopPresencePlayerDto {
  discordId: string;
  /** Their name in a server you share (nickname, else Discord name) */
  username: string;
  /** Their RSI handle as verified in a server you share; null when none is verified (the profile handle is never used) */
  rsiHandle: string | null;
  /** Your servers they're in (tags) */
  guildTags: string[];
  /** When they went in game */
  since: string | null;
  lastSeen: string;
}

export interface DesktopPresenceDto {
  serverNow: string;
  /** The person's ASOP servers left out: no viewer role there */
  hiddenGuilds: number;
  /** Discord couldn't list the person's servers, say their roles, or list a server's members: players may be missing */
  serversUnavailable: boolean;
  me: { sharing: boolean; inGame: boolean };
  players: DesktopPresencePlayerDto[];
}

// ---- Discord roles (v1.73.0) -----------------------------------------------------------------

/** One Discord role the person holds in a server. */
export interface DesktopRoleDto {
  id: string;
  name: string;
}

export interface DesktopServerRolesDto {
  guildId: string;
  /** Highest first, @everyone left out */
  roles: DesktopRoleDto[];
}

export interface DesktopRolesDto {
  serverNow: string;
  /** The person's ASOP servers whose roles Discord could give (the same servers as /me's access) */
  servers: DesktopServerRolesDto[];
  /** Discord couldn't list the person's servers, or say their roles in some: those aren't in `servers` */
  serversUnavailable: boolean;
}

/** The roles a member holds, named from the server's role list, highest first, @everyone left out. */
export function memberRoleList(
  guildId: string,
  held: readonly string[],
  all: readonly { id: string; name: string; position: number }[],
): DesktopRoleDto[] {
  const mine = new Set(held);
  return all
    .filter((r) => r.id !== guildId && mine.has(r.id))
    .sort((a, b) => b.position - a.position)
    .map(({ id, name }) => ({ id, name }));
}

// ---- Live notice kinds (v1.72.0) -------------------------------------------------------------

/** What a desktop stream notice can be about: the app refetches only the parts that care. */
export const STREAM_NOTICE_KINDS = ['loot', 'events', 'help', 'party'] as const;
export type StreamNoticeKind = (typeof STREAM_NOTICE_KINDS)[number];

const NOTICE_KIND_OF_TOPIC: Record<string, StreamNoticeKind> = {
  'loot-guild': 'loot',
  'events-guild': 'events',
  // v1.74.0: help calls (one topic for every call: who sees which is checked when the app refetches).
  help: 'help',
  // v1.75.0: your party, or an ask for you, changed (one topic per person).
  'party-me': 'party',
};

/**
 * The `data:` of one `/desktop/alerts/stream` notice for the live topics that changed:
 * `{"refetch":true,"kinds":[...]}`. `refetch` stays for apps that read only it; `kinds`
 * (sorted, no repeats) is empty when no topic maps to a known kind, which apps treat as
 * "refetch everything".
 */
export function streamNotice(topics: Iterable<string>): string {
  const kinds = new Set<StreamNoticeKind>();
  for (const topic of topics) {
    const kind = NOTICE_KIND_OF_TOPIC[topic.split(':', 1)[0] ?? ''];
    if (kind) kinds.add(kind);
  }
  return JSON.stringify({ refetch: true, kinds: [...kinds].sort() });
}
