// Org notices for the game (v1.77.0): a server's managers set a line for the
// game's main menu ("<org>: <words>", for 1-30 days) and the org's hangout,
// marked on members' star maps by the desktop app (Toad Uplink's /ingame, now
// a server setting). Pure rules only. docs/features/desktop/org-notices.md

/** At most this many characters on the main menu. */
export const GAME_NOTICE_MAX = 90;
/** A notice stays up for 1-30 days (7 when not chosen). */
export const GAME_NOTICE_MAX_DAYS = 30;
export const GAME_NOTICE_DEFAULT_DAYS = 7;

/**
 * Stations the app can mark on the star map, named as the game writes them;
 * the star system in brackets tells apart the gateways that share a name.
 */
export const HANGOUT_STATIONS = [
  'Everus Harbor (Stanton)',
  'Seraphim Station (Stanton)',
  'Baijini Point (Stanton)',
  'Port Tressler (Stanton)',
  'Lorville (Stanton)',
  'Orison (Stanton)',
  'Area18 (Stanton)',
  'New Babbage (Stanton)',
  'Grim HEX (Stanton)',
  'Pyro Gateway (Stanton)',
  'Nyx Gateway (Stanton)',
  'Ruin Station (Pyro)',
  'Checkmate (Pyro)',
  'Orbituary (Pyro)',
  'Starlight Service Station (Pyro)',
  'Patch City (Pyro)',
  'Gaslight (Pyro)',
  "Rod's Fuel 'N Supplies (Pyro)",
  "Rat's Nest (Pyro)",
  'Endgame (Pyro)',
  'Dudley & Daughters (Pyro)',
  'Megumi Refueling (Pyro)',
  'Stanton Gateway (Pyro)',
  'Nyx Gateway (Pyro)',
  'Levski (Nyx)',
  'Stanton Gateway (Nyx)',
  'Pyro Gateway (Nyx)',
] as const;

/** A station from the list (any case, extra spaces), or the bare name when only one station has it; else null. */
export function hangoutStation(v: unknown): string | null {
  const n = typeof v === 'string' ? v.split(/\s+/).filter(Boolean).join(' ').toLowerCase() : '';
  if (!n) return null;
  const exact = HANGOUT_STATIONS.find((s) => s.toLowerCase() === n);
  if (exact) return exact;
  const bare = HANGOUT_STATIONS.filter((s) => s.slice(0, s.lastIndexOf(' (')).toLowerCase() === n);
  return bare.length === 1 ? bare[0]! : null;
}

const PLAIN: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '′': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '″': '"',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '―': '-',
  '−': '-',
  '…': '...',
  ' ': ' ',
  '%': ' percent',
};

/**
 * Words made safe for the game's text file (one line): curly quotes, dashes
 * and ... made plain, then only Latin letters the game's font has, and none of
 * the characters the game reads as markup or codes (< > \ { } % ~).
 */
export function gameNoticeText(v: unknown, limit = GAME_NOTICE_MAX): string {
  if (typeof v !== 'string') return '';
  const plain = [...v].map((c) => PLAIN[c] ?? c).join('');
  return plain
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/[^\x20-\x7e¡-ÿ]|[<>\\{}%~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
    .trimEnd();
}

/** Whether a notice still shows at `now`. */
export function gameNoticeLive(until: Date | string | null | undefined, now: Date | number): boolean {
  if (!until) return false;
  return new Date(until).getTime() > (typeof now === 'number' ? now : now.getTime());
}

export interface DesktopOrgNoticeDto {
  guildId: string;
  /** The server's ally tag, else its name */
  tag: string;
  name: string;
  /** The main-menu line while it is up, else null */
  notice: string | null;
  noticeUntil: string | null;
  /** A HANGOUT_STATIONS name, or null */
  hangout: string | null;
}

export interface DesktopOrgNoticesDto {
  serverNow: string;
  /** The person's servers where they are a viewer and something is set */
  servers: DesktopOrgNoticeDto[];
  serversUnavailable: boolean;
}
