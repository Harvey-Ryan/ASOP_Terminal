// Parties (v1.75.0): a small group of players flying together, made and run from
// the desktop app (Toad Uplink's parties, now in ASOP): a 6-letter code, a
// leader, squads A-F with one lead each, invites and join requests, and each
// member's online state and live readings (health, oxygen, fuel), which only
// their own party sees. Pure rules only. docs/features/desktop/parties.md

/** Off unless DESKTOP_PARTIES=on: the routes answer 404 { code: 'not_enabled' } and the app hides parties. */
export function desktopPartiesOn(env: Record<string, string | undefined>): boolean {
  return env['DESKTOP_PARTIES'] === 'on';
}

/** People in one party. */
export const PARTY_MAX = 12;
export const PARTY_SQUADS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
export type PartySquad = (typeof PARTY_SQUADS)[number] | '';
/** How often the app sends its party heartbeat (PUT /desktop/party/beat) while in a party. */
export const PARTY_BEAT_MS = 10_000;
/** No heartbeat for this long = gone (game closed, PC asleep). */
export const PARTY_GONE_MS = 45_000;
/** Gone this long = out of the party (room for a crash and a restart of the game). */
export const PARTY_DROP_MS = 15 * 60_000;
/** An invite waits this long for an answer; a request to join a private party too. */
export const PARTY_ASK_MS = 2 * 60_000;
/** A note to one member ("you're in", "not this time", "taken out", "party ended") is shown once within this. */
export const PARTY_NOTICE_MS = 60_000;

/** Crew calls (any member, to the whole party). */
export const PARTY_CREW_CALLS = [
  'form-up',
  'on-me',
  'hold',
  'quantum',
  'weapons-free',
  'pirates',
  'toad-down',
  'regroup',
  'head-home',
  'gg',
] as const;
/** Emotes (any member, to the party or to one member). */
export const PARTY_EMOTES = ['o7', 'gg', 'thanks', 'hand'] as const;
/** Callouts: the leader to everyone or one squad, a squad lead to their own squad. */
export const PARTY_CALLOUTS = ['form-on-me', 'move-out', 'hold', 'weapons-free', 'regroup', 'head-home'] as const;
export type PartyEventKind = 'call' | 'emote' | 'callout';
/** A call, emote or callout reaches the party within this long (older ones are never sent). */
export const PARTY_EVENT_KEEP_MS = 2 * 60_000;

/** What a call may say for its kind, else null. */
export function partyEventWhat(kind: unknown, what: unknown): string | null {
  const list: readonly string[] | null =
    kind === 'call' ? PARTY_CREW_CALLS : kind === 'emote' ? PARTY_EMOTES : kind === 'callout' ? PARTY_CALLOUTS : null;
  return list && typeof what === 'string' && list.includes(what) ? what : null;
}

/**
 * Whether a stored call reaches `reader`: the sender and the one it was said
 * to always; an emote to one member reaches only those two; a callout to a
 * squad only that squad's members (as they are now).
 */
export function partyEventReaches(
  e: { fromId: string; toId: string | null; toSquad: string | null },
  reader: { discordId: string; squad: string },
): boolean {
  if (e.fromId === reader.discordId || e.toId === reader.discordId) return true;
  if (e.toId) return false;
  if (e.toSquad && e.toSquad !== 'all') return reader.squad === e.toSquad;
  return true;
}

/** Limits per person (in memory): [how many, per how many ms]. */
export const PARTY_LIMITS = {
  /** Calls, emotes and callouts together: one per 2 s, and 30 per 10 minutes. */
  call: [1, 2_000],
  calls: [30, 10 * 60_000],
  create: [10, 10 * 60_000],
  join: [20, 10 * 60_000],
  invite: [20, 10 * 60_000],
  beat: [30, 60_000],
  change: [60, 10 * 60_000],
} as const satisfies Record<string, readonly [number, number]>;

/** Letters and digits a code is made of (no I, O, 0 or 1). */
export const PARTY_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** A code as stored (6 characters) shown as ABC-DEF. */
export function formatPartyCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
}

/** A typed code (any case, with or without the dash or spaces) as stored, else null. */
export function parsePartyCode(typed: unknown): string | null {
  if (typeof typed !== 'string') return null;
  const raw = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return raw.length === 6 && [...raw].every((c) => PARTY_CODE_CHARS.includes(c)) ? raw : null;
}

/** A new random code (`random` gives a whole number below its argument). */
export function newPartyCode(random: (below: number) => number): string {
  let s = '';
  for (let i = 0; i < 6; i++) s += PARTY_CODE_CHARS[random(PARTY_CODE_CHARS.length)];
  return s;
}

export function partySquad(v: unknown): PartySquad | null {
  if (v === '') return '';
  return typeof v === 'string' && (PARTY_SQUADS as readonly string[]).includes(v) ? (v as PartySquad) : null;
}

/** The only live readings a member shares with their party, whole per cent 0-100. */
export const PARTY_VITALS = ['health', 'oxygen', 'fuel'] as const;
export type PartyVitals = Partial<Record<(typeof PARTY_VITALS)[number], number>>;

export function partyVitals(v: unknown): PartyVitals | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: PartyVitals = {};
  for (const k of PARTY_VITALS) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100) out[k] = Math.round(x);
  }
  return Object.keys(out).length ? out : null;
}

export type PartyMemberState = 'online' | 'away' | 'gone';

const ms = (d: Date | string | number) => (typeof d === 'number' ? d : new Date(d).getTime());

/** A member's state from their last heartbeat. */
export function partyMemberState(m: { lastSeen: Date | string; away: boolean }, now: Date | number): PartyMemberState {
  if (ms(now) - ms(m.lastSeen) >= PARTY_GONE_MS) return 'gone';
  return m.away ? 'away' : 'online';
}

/** Whether a member has been gone long enough to be taken out of the party. */
export function partyMemberDropped(m: { lastSeen: Date | string }, now: Date | number): boolean {
  return ms(now) - ms(m.lastSeen) >= PARTY_DROP_MS;
}

/**
 * Who leads after `leaving` goes (or when the stored leader is no longer a
 * member): whoever joined first among the rest; null when nobody is left.
 */
export function nextPartyLeader(
  members: readonly { discordId: string; joinedAt: Date | string }[],
  leaving: string | null,
): string | null {
  const rest = members
    .filter((m) => m.discordId !== leaving)
    .sort((a, b) => ms(a.joinedAt) - ms(b.joinedAt) || (a.discordId < b.discordId ? -1 : 1));
  return rest[0]?.discordId ?? null;
}

export type PartyAskKind = 'invite' | 'request' | 'yes' | 'no' | 'out' | 'ended';

export interface DesktopPartyAskDto {
  id: string;
  /**
   * invite: someone asks you into their party (answer yes/no); request: someone
   * asks to join the private party you lead (let in / no); yes, no, out, ended:
   * a note for you, shown once (let in, not let in, taken out, the party ended).
   */
  kind: PartyAskKind;
  fromId: string;
  fromName: string;
  at: string;
  expiresAt: string;
}

export interface DesktopPartyMemberDto {
  discordId: string;
  username: string;
  squad: PartySquad;
  squadLead: boolean;
  leader: boolean;
  you: boolean;
  state: PartyMemberState;
  /** Minutes since their last heartbeat, while gone */
  goneMinutes: number | null;
  /** Health, oxygen, fuel: only while online or away, only when their app sends them */
  vitals: PartyVitals | null;
  vitalsAt: string | null;
  /** They have an open help call */
  help: boolean;
}

export interface DesktopPartyViewDto {
  /** ABC-DEF */
  code: string;
  private: boolean;
  /** You lead it */
  youLead: boolean;
  leaderId: string;
  /** The squad you lead, '' = none */
  leadSquad: PartySquad;
  max: number;
  squads: readonly string[];
  /** In the order they joined */
  members: DesktopPartyMemberDto[];
}

export interface DesktopPartyEventDto {
  /** Increasing; send the highest you have as `since` */
  id: number;
  kind: PartyEventKind;
  what: string;
  fromId: string;
  fromName: string;
  /** You sent it */
  you: boolean;
  /** An emote said to one member */
  toId: string | null;
  toYou: boolean;
  /** A callout's squad, or 'all'; null for calls and emotes */
  toSquad: string | null;
  at: string;
}

export interface DesktopPartyDto {
  serverNow: string;
  /** Your party, or null */
  party: DesktopPartyViewDto | null;
  /** Invites to you, requests to the party you lead, and notes for you (each note is sent once) */
  asks: DesktopPartyAskDto[];
  /** How often to send the heartbeat while in a party */
  beatMs: number;
  /**
   * Calls, emotes and callouts that reach you, newer than the `since` you sent
   * (none when you sent none), from the last 2 minutes and since you joined.
   */
  events: DesktopPartyEventDto[];
  /** The newest event id in your party (0 = none): send it as `since` next time */
  eventsTop: number;
}

/** What POST /desktop/party/calls and /callouts answer. */
export interface DesktopPartyCallDto {
  id: number;
  /** Members it reaches who are online now (you not counted) */
  heard: number;
}

/** What a party write answers: what happened, and the state after it. */
export interface DesktopPartyWriteDto {
  /** new, joined, asked, already, left, none, ended, private, open, changed, out, invited, no, let-in */
  done: string;
  state: DesktopPartyDto;
}
