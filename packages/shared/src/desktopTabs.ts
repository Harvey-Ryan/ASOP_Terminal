// Overlay tabs (Loot, Trades, Jobs): the bodies of GET /api/desktop/<area> and
// GET /api/me/glance/<area>. The canonical contract is
// packages/shared/openapi/desktop-tabs.json (the API's tests validate every
// answer against it); these types follow it field by field.
// docs/features/desktop/overlay-tabs.md

/** Every tab body starts with these. */
export interface DesktopTabMeta {
  serverNow: string;
  /** Discord could not list the person's servers or check a role; some servers are left out. */
  serversUnavailable: boolean;
  /** The person's ASOP servers left out (no viewer role, or the module is off). */
  hiddenGuilds: number;
}

export interface DesktopPersonDto {
  discordId: string;
  username: string;
}

// ── Loot ──────────────────────────────────────────────────────────────────────

/** Event drafts end after draftOrder.length × this many picks (loot.ts); standalone sessions set their own. */
export const EVENT_DRAFT_ROUNDS = 2;
export const TAB_DRAFTS_MAX = 10;
export const TAB_DRAFT_ITEMS_MAX = 25;
export const TAB_WINS_MAX = 20;
export const TAB_LOOT_ROWS_MAX = 30;
export const TAB_UNDELIVERED_MAX = 30;
export const TAB_LOOT_DAYS = 7;

export interface DesktopDraftItemDto {
  itemId: string;
  name: string;
  quantity: number;
  qualityLevel: number | null;
}

export interface DesktopDraftDto {
  sessionId: string;
  guildId: string;
  guildTag: string;
  eventId: string | null;
  /** Event name, or the standalone session's name */
  eventName: string | null;
  myTurn: boolean;
  /** 0 when myTurn; null when the draft has not started (or the reader has no pick left) */
  picksBeforeMe: number | null;
  round: number;
  totalRounds: number;
  itemsLeftCount: number;
  itemsLeft: DesktopDraftItemDto[];
  /** Under /api/desktop: the W2 pick route for this draft */
  pickPath: string;
}

export interface DesktopLootRowDto {
  itemName: string;
  quantity: number;
  winner: DesktopPersonDto | null;
  mine: boolean;
  /** Only for the host server's event creators and managers; else null */
  delivered: boolean | null;
  assignedAt: string | null;
}

export interface DesktopLootWinDto extends DesktopLootRowDto {
  guildTag: string;
  eventName: string | null;
}

export interface DesktopLootOpDto {
  sessionId: string;
  guildId: string;
  guildTag: string;
  eventId: string | null;
  eventName: string | null;
  status: 'OPEN' | 'COMPLETED';
  completedAt: string | null;
  rows: DesktopLootRowDto[];
  more: number;
}

export interface DesktopUndeliveredDto {
  guildId: string;
  guildTag: string;
  sessionId: string;
  eventName: string | null;
  itemName: string;
  quantity: number;
  winner: DesktopPersonDto;
  assignedAt: string;
}

export interface DesktopLootTabDto extends DesktopTabMeta {
  drafts: DesktopDraftDto[];
  wins: DesktopLootWinDto[];
  lastOp: DesktopLootOpDto | null;
  undelivered: DesktopUndeliveredDto[];
  canSeeUndelivered: boolean;
}

/** Drafts on the tab: my turn first, then fewest picks before mine (unknown last). */
export function sortTabDrafts<T extends { myTurn: boolean; picksBeforeMe: number | null; sessionId: string }>(
  drafts: readonly T[],
): T[] {
  const ahead = (d: T) => (d.picksBeforeMe === null ? Number.MAX_SAFE_INTEGER : d.picksBeforeMe);
  return [...drafts].sort(
    (a, b) =>
      Number(b.myTurn) - Number(a.myTurn) ||
      ahead(a) - ahead(b) ||
      (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0),
  );
}

// ── Trades ────────────────────────────────────────────────────────────────────

export const TAB_TRADES_MAX = 20;
export const TAB_TRADES_DECIDED_DAYS = 7;

export type DesktopTradeStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'CANCELLED';

export interface DesktopTradeRowDto {
  tradeId: string;
  /** The listing's server */
  guildId: string;
  itemName: string;
  quantityRequested: number;
  other: DesktopPersonDto;
  status: DesktopTradeStatus;
  updatedAt: string;
  unread: number;
  lastMessageAt: string | null;
  webUrl: string;
}

export interface DesktopTradesTabDto extends DesktopTabMeta {
  incoming: DesktopTradeRowDto[];
  outgoing: DesktopTradeRowDto[];
  pendingIncoming: number;
  unreadTotal: number;
}

// ── Jobs ──────────────────────────────────────────────────────────────────────

export const TAB_OPEN_JOBS_MAX = 20;
export const TAB_MY_JOBS_MAX = 10;
export const TAB_JOBS_CLOSED_DAYS = 7;

export interface DesktopJobRowDto {
  id: string;
  /** The reader's server the job is seen through */
  guildId: string;
  guildTag: string;
  kind: 'HAULING' | 'ESCORT' | 'MINING' | 'SALVAGE' | 'CRAFTING' | 'BOUNTY' | 'MEDICAL' | 'OTHER';
  title: string;
  reward: string | null;
  location: string | null;
  whenText: string | null;
  slots: number;
  taken: number;
  poster: DesktopPersonDto;
  status: 'OPEN' | 'DONE' | 'CANCELLED' | 'EXPIRED';
  expiresAt: string;
  createdAt: string;
  /** Filled for jobs the reader posted or crews; empty in open */
  crew: DesktopPersonDto[];
  mine: 'poster' | 'crew' | 'none';
  canTake: boolean;
  webUrl: string;
}

export interface DesktopJobsTabDto extends DesktopTabMeta {
  open: DesktopJobRowDto[];
  posted: DesktopJobRowDto[];
  crewing: DesktopJobRowDto[];
}

/** Whether the overlay tab reads are switched on (DESKTOP_TABS=on). */
export function desktopTabsOn(env: Record<string, string | undefined>): boolean {
  return env['DESKTOP_TABS'] === 'on';
}

// ── Writes (W1 take/leave a job, W2 pick on my draft turn) ───────────────────

/** Whether the overlay writes are switched on (DESKTOP_WRITES=on), on top of their scopes. */
export function desktopWritesOn(env: Record<string, string | undefined>): boolean {
  return env['DESKTOP_WRITES'] === 'on';
}

/** The Idempotency-Key header every desktop write carries (desktop-tabs.json). */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
/** A repeat of a key within this long answers the first result and writes nothing. */
export const DESKTOP_IDEMPOTENCY_MS = 24 * 60 * 60_000;
/** At most this many writes a minute per device (token). */
export const DESKTOP_WRITES_PER_MINUTE = 10;
/** How long DesktopActionLog rows are kept. */
export const DESKTOP_ACTION_LOG_DAYS = 90;

/** The `code`s a desktop write can refuse with (ErrorEnvelope in desktop-tabs.json). */
export type DesktopWriteCode =
  | 'missing_scope'
  | 'not_enabled'
  | 'not_your_turn'
  | 'job_full'
  | 'already_taken'
  | 'not_on_crew'
  | 'gone'
  | 'rate_limited'
  | 'bad_request';

/** WriteResult.data */
export interface DesktopWriteResultDto {
  serverNow: string;
  /** The DesktopActionLog row id, shown to the person as "Ref" */
  auditRef: string;
  job?: DesktopJobRowDto;
  draft?: DesktopDraftDto | null;
}

/** What a desktop app did as the person (GET /api/me/desktop-actions, the Desktop apps page). */
export interface DesktopActionDto {
  id: string;
  at: string;
  /** job.take, job.leave, loot.pick, event.rsvp.put, event.rsvp.delete, event.waitlist.put, event.waitlist.delete */
  action: string;
  /** 'ok', a refusal code, 'refused', 'error' or 'pending' */
  result: string;
  httpStatus: number;
  /** The device's name, or null once it is gone */
  device: string | null;
  ref: string;
}

export const DESKTOP_ACTIONS_LISTED = 20;

const ACTION_WORDS: Record<string, string> = {
  'job.take': 'Took a job',
  'job.leave': 'Left a job',
  'loot.pick': 'Picked loot',
  'event.rsvp.put': 'Signed up for an event',
  'event.rsvp.delete': 'Left an event',
  'event.waitlist.put': 'Joined a waitlist',
  'event.waitlist.delete': 'Left a waitlist',
};

/** A DesktopActionLog action in words. */
export const desktopActionWords = (action: string): string => ACTION_WORDS[action] ?? action;

const RESULT_WORDS: Record<string, string> = {
  ok: 'Done',
  not_your_turn: 'Refused: not your turn',
  job_full: 'Refused: the job was full',
  already_taken: 'Refused: already taken',
  not_on_crew: "Refused: you weren't on the crew",
  gone: 'Refused: no longer there',
  rate_limited: 'Refused: too many at once',
  bad_request: 'Refused: bad request',
  refused: 'Refused',
  error: 'Failed (server error)',
  pending: 'In progress',
};

/** A DesktopActionLog result in words. */
export const desktopResultWords = (result: string): string => RESULT_WORDS[result] ?? `Refused (${result})`;
