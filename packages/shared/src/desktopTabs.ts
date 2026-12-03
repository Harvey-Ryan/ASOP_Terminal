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
