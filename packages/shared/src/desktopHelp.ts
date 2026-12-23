// Help calls (v1.74.0): a player in trouble asks their org mates for help from
// the desktop app (Toad Uplink's help button, now in ASOP). Rules shared by the
// API, the app's contract and the tests. Pure functions only.
// docs/features/desktop/help-calls.md

/** Off unless DESKTOP_HELP=on: the routes answer 404 { code: 'not_enabled' } and the app hides help calls. */
export function desktopHelpOn(env: Record<string, string | undefined>): boolean {
  return env['DESKTOP_HELP'] === 'on';
}

/** What kind of help a call asks for; '' = a plain "I'm in trouble" call. */
export const HELP_KINDS = ['medic', 'backup', 'fuel', 'mining'] as const;
export type HelpKind = (typeof HELP_KINDS)[number] | '';
/** Star systems a call may name (anything else is dropped). */
export const HELP_SYSTEMS = ['Stanton', 'Pyro', 'Nyx', 'Castra', 'Magnus', 'Terra'] as const;

/** A call closes by itself this long after it was opened. */
export const HELP_CALL_MS = 30 * 60_000;
/** A closed call stays in the list this long, so helpers' apps stop its alert. */
export const HELP_CLOSED_SHOW_MS = 15 * 60_000;
/** Closed calls are deleted after this long. */
export const HELP_KEEP_MS = 7 * 24 * 60 * 60_000;

/** Limits per person (in memory): [how many, per how many ms]. */
export const HELP_LIMITS = {
  /** New calls (a second press on an open call isn't a new one). */
  open: [1, 30_000],
  openDay: [12, 24 * 60 * 60_000],
  /** "On my way" presses. */
  onIt: [20, 10 * 60_000],
  /** Live updates of an open call (place, kind, vitals). */
  update: [70, 10 * 60_000],
} as const satisfies Record<string, readonly [number, number]>;

/**
 * The only live readings a call may carry, whole per cent 0-100, kept only
 * while the call is open and wiped when it closes.
 */
export const HELP_VITALS = ['health', 'oxygen', 'fuel'] as const;
export type HelpVitals = Partial<Record<(typeof HELP_VITALS)[number], number>>;

const HANDLE_RE = /^[A-Za-z0-9_-]{2,60}$/;
const SHARD_RE = /^[A-Za-z0-9_-]{3,80}$/;
/** Letters (any language), digits, spaces and simple marks only. */
const NOT_TEXT_RE = /[^\p{L}\p{N} .,'()\-#/:&+]/gu;

/** A short plain text from the app (a place or ship name), at most `limit` long; '' when none. */
export function helpText(v: unknown, limit = 60): string {
  if (typeof v !== 'string') return '';
  return v.replace(NOT_TEXT_RE, '').replace(/\s+/g, ' ').trim().slice(0, limit).trimEnd();
}

export function helpSystem(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return HELP_SYSTEMS.find((x) => x.toLowerCase() === s) ?? '';
}

export function helpKind(v: unknown): HelpKind {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return (HELP_KINDS as readonly string[]).includes(s) ? (s as HelpKind) : '';
}

/** The caller's in-game name as the game log writes it, else null ("" = they switched it off). */
export function helpHandle(v: unknown): string | null {
  return typeof v === 'string' && HANDLE_RE.test(v) ? v : null;
}

/** The game server id the caller is on (as the game log writes it; never an address), else null. */
export function helpShard(v: unknown): string | null {
  return typeof v === 'string' && SHARD_RE.test(v) ? v : null;
}

/** Health, oxygen and fuel only, each a whole per cent 0-100; anything else is dropped. null when none. */
export function helpVitals(v: unknown): HelpVitals | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: HelpVitals = {};
  for (const k of HELP_VITALS) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100) out[k] = Math.round(x);
  }
  return Object.keys(out).length ? out : null;
}

/** What POST and PATCH /desktop/help may carry, cleaned. A key is present only when the app sent it. */
export interface HelpBody {
  kind?: HelpKind;
  system?: string;
  place?: string;
  ship?: string;
  /** Minutes since the place was seen (0 to a day) */
  seenMinutes?: number | null;
  handle?: string | null;
  shard?: string | null;
  vitals?: HelpVitals | null;
}

/** The body cleaned field by field (bad values become empty, never an error), or null when it isn't an object. */
export function cleanHelpBody(raw: unknown): HelpBody | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const has = (k: string) => Object.hasOwn(r, k);
  const out: HelpBody = {};
  if (has('kind')) out.kind = helpKind(r['kind']);
  if (has('system')) out.system = helpSystem(r['system']);
  if (has('place')) out.place = helpText(r['place']);
  if (has('ship')) out.ship = helpText(r['ship']);
  if (has('seenMinutes')) {
    const m = r['seenMinutes'];
    out.seenMinutes = Number.isInteger(m) && (m as number) >= 0 && (m as number) <= 24 * 60 ? (m as number) : null;
  }
  if (has('handle')) out.handle = helpHandle(r['handle']);
  if (has('shard')) out.shard = helpShard(r['shard']);
  if (has('vitals')) out.vitals = helpVitals(r['vitals']);
  return out;
}

const ms = (d: Date | string | number) => (typeof d === 'number' ? d : new Date(d).getTime());

/** Whether a stored call is still open at `now` (not closed, not past HELP_CALL_MS). */
export function helpCallOpen(row: { closedAt: Date | string | null; openedAt: Date | string }, now: Date | number) {
  return row.closedAt == null && ms(now) - ms(row.openedAt) < HELP_CALL_MS;
}

/** Whether a call still belongs in the list: open, or closed less than HELP_CLOSED_SHOW_MS ago. */
export function helpCallListed(
  row: { closedAt: Date | string | null; openedAt: Date | string },
  now: Date | number,
): boolean {
  if (row.closedAt == null) return helpCallOpen(row, now);
  return ms(now) - ms(row.closedAt) < HELP_CLOSED_SHOW_MS;
}

/** A sliding-window counter per key, kept in memory (a restart forgets it). */
export function createHelpLimiter() {
  const hits = new Map<string, number[]>();
  return {
    /** Counts one try for `key`; false when `count` tries were already made in the last `windowMs`. */
    allow(key: string, [count, windowMs]: readonly [number, number], now = Date.now()): boolean {
      const kept = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (kept.length >= count) {
        hits.set(key, kept);
        return false;
      }
      kept.push(now);
      hits.set(key, kept);
      if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((t) => now - t < 86_400_000)) hits.delete(k);
      return true;
    },
    reset() {
      hits.clear();
    },
  };
}

export interface DesktopHelpOnItDto {
  discordId: string;
  username: string;
  /** When they said they're on their way */
  at: string;
}

export interface DesktopHelpCallDto {
  id: string;
  /** The caller */
  discordId: string;
  username: string;
  kind: HelpKind;
  /** '' when not known */
  system: string;
  place: string;
  ship: string;
  /** When the caller was last seen at that place, if the app said */
  seenAt: string | null;
  /** The caller's in-game name; open calls only, and only when their app sends it */
  handle: string | null;
  /** The game server they're on; open calls only */
  shard: string | null;
  /** Health, oxygen, fuel; open calls only */
  vitals: HelpVitals | null;
  vitalsAt: string | null;
  openedAt: string;
  /** When it closes by itself */
  expiresAt: string;
  closedAt: string | null;
  /** cancelled | timeout */
  closedWhy: string | null;
  /** Who said they're on their way, first first */
  onIt: DesktopHelpOnItDto[];
  /** It's the reader's own call */
  mine: boolean;
  /** The reader said they're on their way */
  imOnIt: boolean;
  /** The reader's servers the caller is in (tags) */
  guildTags: string[];
}

export interface DesktopHelpDto {
  serverNow: string;
  /** The reader's own open call, or null */
  mine: DesktopHelpCallDto | null;
  /** Open calls the reader can see, then calls closed in the last 15 min, oldest first */
  calls: DesktopHelpCallDto[];
  /** The reader's ASOP servers left out (no viewer role) */
  hiddenGuilds: number;
  /** Discord couldn't list the reader's servers, or a server's members */
  serversUnavailable: boolean;
}

/** What POST /desktop/help answers. */
export interface DesktopHelpOpenDto {
  serverNow: string;
  /** true when the person already had an open call (it was updated, not opened again) */
  again: boolean;
  call: DesktopHelpCallDto;
}
