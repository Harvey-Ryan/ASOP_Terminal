// Claude connector (v1.83.0, docs/features/connector/claude-connector.md): Claude
// signed in to ASOP as one person, to put briefings together. It saves drafts;
// it never publishes, deletes or posts to Discord.

import {
  BRIEFING_LIMITS,
  BRIEFING_SECTION_KINDS,
  sanitizeBriefing,
  type BriefingContent,
  type BriefingSectionKind,
} from './briefing.js';

const FLEET_919 = '1497395378495160493';

/** Whether the connector is switched on (CLAUDE_CONNECTOR_ENABLED=on). */
export const connectorOn = (env: Record<string, string | undefined>): boolean =>
  env['CLAUDE_CONNECTOR_ENABLED'] === 'on';

/** Whether a server is offered it: CLAUDE_CONNECTOR_SERVER_IDS (comma-separated), Fleet 919 when unset. */
export function connectorServerAllowed(env: Record<string, string | undefined>, guildId: string): boolean {
  const raw = env['CLAUDE_CONNECTOR_SERVER_IDS']?.trim();
  return (raw ? raw.split(',').map((s) => s.trim()) : [FLEET_919]).includes(guildId);
}

/** Where a sign-in may send people back to: Claude's own callback, nowhere else. */
export const CONNECTOR_REDIRECT_URIS: readonly string[] = ['https://claude.ai/api/mcp/auth_callback'];
/** One public client for everyone (PKCE, no secret): registering stores nothing. */
export const CONNECTOR_CLIENT_ID = 'asop-claude';
export const CONNECTOR_SCOPE = 'briefings:draft';

/** From being sent to ASOP until approving. */
export const CONNECTOR_REQUEST_MS = 10 * 60_000;
export const CONNECTOR_CODE_MS = 60_000;
export const CONNECTOR_ACCESS_MS = 60 * 60_000;
/** Not used for this long: signed out. */
export const CONNECTOR_IDLE_MS = 60 * 24 * 3600_000;
/** A refresh whose answer got lost may be repeated for this long. */
export const CONNECTOR_REFRESH_GRACE_MS = 60_000;
export const CONNECTOR_MAX_GRANTS = 5;

/** Sites pictures may be fetched from, by exact host name. */
export const CONNECTOR_IMAGE_HOSTS: readonly string[] = [
  'i.imgur.com',
  'media.starcitizen.tools',
  'media.robertsspaceindustries.com',
  'robertsspaceindustries.com',
];

export interface ConnectorGrantDto {
  id: string;
  createdAt: string;
  lastUsedAt: string;
}
export interface ConnectorPendingDto {
  /** Host name Claude's sign-in goes back to */
  returnsTo: string;
  expiresAt: string;
  servers: string[];
}

/** An allowed picture link, or null: https, an exact host, no port or sign-in details. */
export function connectorImageUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 1000) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  return CONNECTOR_IMAGE_HOSTS.includes(u.hostname) ? u : null;
}

const RSI_IMAGE = /^https:\/\/(?:media\.)?robertsspaceindustries\.com\/[^\s"'<>]+$/i;

/**
 * A briefing from Claude → a valid briefing, or what is wrong with it. The
 * website's own check drops or cuts what doesn't fit without a word; here it's
 * said, so nothing goes missing from a draft unnoticed.
 */
export function checkConnectorBriefing(
  input: unknown,
  guildId: string,
): { content: BriefingContent; problems: string[] } {
  const problems: string[] = [];
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const o = obj(input);
  if (!o) return { content: sanitizeBriefing({}), problems: ['briefing must be an object'] };
  const text = (v: unknown, max: number, where: string) => {
    if (v === undefined || v === null) return;
    if (typeof v !== 'string') problems.push(`${where} must be text`);
    else if (v.length > max) problems.push(`${where} is ${v.length} characters; the most is ${max}`);
  };
  const image = (v: unknown, where: string) => {
    if (v === undefined || v === null || v === '') return;
    const mine =
      typeof v === 'string' &&
      v.length <= BRIEFING_LIMITS.url &&
      !v.includes('..') &&
      ((v.startsWith(`/uploads/${guildId}/`) && !/[\s"'<>\\]/.test(v)) || RSI_IMAGE.test(v));
    if (!mine) problems.push(`${where} must be a picture from this server's library (use import_image) or RSI's site`);
  };
  const list = (v: unknown, max: number, where: string): Record<string, unknown>[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) {
      problems.push(`${where} must be a list`);
      return [];
    }
    if (v.length > max) problems.push(`${where} has ${v.length} entries; the most is ${max}`);
    return v.map((x) => obj(x) ?? {});
  };

  text(o['objective'], BRIEFING_LIMITS.objective, 'objective');
  list(o['facts'], BRIEFING_LIMITS.facts, 'facts').forEach((f, i) => {
    text(f['label'], BRIEFING_LIMITS.factLabel, `fact ${i + 1} label`);
    text(f['value'], BRIEFING_LIMITS.factValue, `fact ${i + 1} value`);
  });
  list(o['sections'], BRIEFING_LIMITS.sections, 'sections').forEach((s, i) => {
    const at = `section ${i + 1}`;
    const kind = s['kind'] as BriefingSectionKind;
    if (!BRIEFING_SECTION_KINDS.some((k) => k.kind === kind))
      problems.push(`${at} kind must be text, image, fleet or roster`);
    text(s['title'], BRIEFING_LIMITS.sectionTitle, `${at} title`);
    text(s['body'], BRIEFING_LIMITS.sectionBody, `${at} body`);
    text(s['body2'], BRIEFING_LIMITS.sectionBody, `${at} body2`);
    if (kind !== 'image' && (s['imageUrl'] || s['imageUrl2'] || s['body2']))
      problems.push(`${at} has imageUrl, imageUrl2 or body2, which only image sections show`);
    image(s['imageUrl'], `${at} imageUrl`);
    image(s['imageUrl2'], `${at} imageUrl2`);
    image(s['bgUrl'], `${at} bgUrl`);
    const ships = list(s['ships'], BRIEFING_LIMITS.ships, `${at} ships`);
    if (ships.length && kind !== 'fleet') problems.push(`${at} has ships, which only fleet sections show`);
    ships.forEach((x, n) => {
      if (!x['shipId'] || !x['name']) problems.push(`${at} ship ${n + 1} needs shipId and name`);
    });
    const groups = list(s['groups'], BRIEFING_LIMITS.groups, `${at} groups`);
    if (groups.length && kind !== 'roster') problems.push(`${at} has groups, which only roster sections show`);
    groups.forEach((g, n) => {
      text(g['title'], BRIEFING_LIMITS.groupTitle, `${at} group ${n + 1} title`);
      text(g['names'], BRIEFING_LIMITS.groupNames, `${at} group ${n + 1} names`);
      text(g['note'], BRIEFING_LIMITS.groupNote, `${at} group ${n + 1} note`);
      image(g['imageUrl'], `${at} group ${n + 1} imageUrl`);
    });
  });
  const a = obj(o['appearance']);
  if (a) {
    text(a['banner'], BRIEFING_LIMITS.banner, 'banner');
    image(a['logoUrl'], 'logoUrl');
  }
  return { content: sanitizeBriefing(o), problems };
}
