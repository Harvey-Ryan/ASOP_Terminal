// Desktop link (v1.66.0): owned blueprints from desktop apps, under /api/desktop
// (token sign-in, lib/desktopAuth.ts). Reading another member's blueprints uses
// the same checks as the website's server pages.

import { Router, type Request, type Response } from 'express';
import {
  BLUEPRINT_BATCH_MAX,
  blueprintNameKey,
  isBatchId,
  type ApiResponse,
  type OwnedBlueprintDto,
} from '@dem/shared';
import { prisma } from '../../lib/prisma.js';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import { hiddenBlueprintGuilds, syncOwnedBlueprints } from '../../lib/ownedBlueprints.js';
import { assertEventViewer } from '../../lib/assertEventViewer.js';
import { assertModuleEnabled } from '../../lib/assertModuleEnabled.js';
import { getGuildMember, getGuildMemberList, peekGuildMember } from '../../lib/discordRest.js';
import { getUserGuilds } from '../../lib/userGuilds.js';

export const desktopBlueprintsRouter = Router();

const fail = (res: Response, status: number, error: string) =>
  res.status(status).json({ success: false, error } satisfies ApiResponse);

const toDto = (r: {
  displayName: string;
  nameKey: string;
  blueprintUuid: string | null;
  owned: boolean;
  changedAt: Date;
  source: string;
  channel: string;
}): OwnedBlueprintDto => ({
  name: r.displayName,
  nameKey: r.nameKey,
  blueprintUuid: r.blueprintUuid,
  owned: r.owned,
  changedAt: r.changedAt.toISOString(),
  source: r.source,
  channel: r.channel,
});

// ── PUT /api/desktop/blueprints { batchId, changes: BlueprintChangeIn[] } ────

desktopBlueprintsRouter.put(
  '/blueprints',
  requireDesktopToken('blueprints:write'),
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { batchId?: unknown; changes?: unknown };
    if (!isBatchId(body.batchId)) return fail(res, 400, 'Send batchId (a UUID)');
    if (!Array.isArray(body.changes)) return fail(res, 400, 'Send changes (a list)');
    if (body.changes.length > BLUEPRINT_BATCH_MAX)
      return fail(res, 413, `At most ${BLUEPRINT_BATCH_MAX} changes per upload`);
    const d = req.desktop!;
    const result = await syncOwnedBlueprints(d.discordId, d.tokenId, body.batchId, body.changes);
    res.json({ success: true, data: result } satisfies ApiResponse);
  },
);

// ── GET /api/desktop/blueprints ── the person's own rows ─────────────────────

desktopBlueprintsRouter.get(
  '/blueprints',
  requireDesktopToken('blueprints:read'),
  async (req: Request, res: Response) => {
    const rows = await prisma.ownedBlueprint.findMany({
      where: { discordId: req.desktop!.discordId },
      orderBy: { nameKey: 'asc' },
    });
    res.json({ success: true, data: rows.map(toDto) } satisfies ApiResponse<OwnedBlueprintDto[]>);
  },
);

/** Whether the token's person may see members' blueprints in this server. */
async function canSeeServerBlueprints(
  req: Request,
  guildId: string,
): Promise<{ ok: true } | { status: number; error: string }> {
  if (!(await assertModuleEnabled(guildId, 'blueprintsEnabled')))
    return { status: 403, error: "The Blueprints module isn't available in this server." };
  if (!(await assertEventViewer(req, guildId))) return { status: 403, error: 'Forbidden' };
  const guild = await prisma.guild.findUnique({
    where: { guildId },
    select: { id: true, settings: { select: { rsiOrgTag: true } } },
  });
  if (guild?.settings?.rsiOrgTag) {
    const m = await prisma.guildMember.findUnique({
      where: { userId_guildId: { userId: req.desktop!.userId, guildId: guild.id } },
      select: { rsiVerified: true },
    });
    if (!m?.rsiVerified) return { status: 403, error: 'Verify your RSI handle in this server first.' };
  }
  return { ok: true };
}

/**
 * The person's name in a server (server nickname, else Discord global name), from
 * the cached member lookup only, so the list never waits on Discord. Null when
 * nothing is cached yet: the cache is then filled in the background (rate-limit
 * aware, never waits), so a later request has it.
 */
function cachedNickname(guildId: string, discordId: string): string | null {
  const m = peekGuildMember(guildId, discordId);
  if (m === undefined) {
    if (process.env['DISCORD_TOKEN'])
      void getGuildMember(guildId, discordId, { maxWaitMs: 0 }).catch((err) =>
        console.warn('[GET desktop/guilds] nickname lookup failed:', err),
      );
    return null;
  }
  return m.status === 'member' ? (m.member.nick ?? m.member.user.global_name ?? null) : null;
}

// ── GET /api/desktop/guilds ── the person's ASOP servers, and what they can see ─
// `nickname`: the person's name in that server (see cachedNickname).

desktopBlueprintsRouter.get('/guilds', requireDesktopToken('blueprints:read'), async (req: Request, res: Response) => {
  let mine: { id: string; name: string }[];
  try {
    mine = await getUserGuilds(req.desktop!.userId, 30 * 60_000);
  } catch {
    return fail(res, 503, "Discord is busy, so your servers couldn't be loaded. Try again in a minute.");
  }
  const known = await prisma.guild.findMany({
    where: { guildId: { in: mine.map((g) => g.id) } },
    select: { guildId: true, name: true },
  });
  const discordId = req.desktop!.discordId;
  const hidden = new Set(await hiddenBlueprintGuilds(discordId));
  const out = [];
  for (const g of known) {
    const can = await canSeeServerBlueprints(req, g.guildId);
    out.push({
      guildId: g.guildId,
      name: g.name,
      canViewBlueprints: 'ok' in can,
      sharing: !hidden.has(g.guildId),
      nickname: cachedNickname(g.guildId, discordId),
    });
  }
  res.json({ success: true, data: out } satisfies ApiResponse);
});

// ── GET /api/desktop/guilds/:guildId/blueprints?name=… ── who in the server owns it ─

desktopBlueprintsRouter.get(
  '/guilds/:guildId/blueprints',
  requireDesktopToken('blueprints:read'),
  async (req: Request, res: Response) => {
    const { guildId } = req.params as { guildId: string };
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    if (!name.trim() || name.length > 200) return fail(res, 400, 'Send name');
    const can = await canSeeServerBlueprints(req, guildId);
    if (!('ok' in can)) return fail(res, can.status, can.error);

    const members = await getGuildMemberList(guildId);
    if (!members) return fail(res, 503, "Discord is busy, so the server's members couldn't be loaded. Try again.");
    const rows = await prisma.ownedBlueprint.findMany({
      where: { nameKey: blueprintNameKey(name), owned: true, discordId: { in: [...members.keys()] } },
      select: { discordId: true, changedAt: true },
    });
    const sharing = await prisma.blueprintSharing.findMany({
      where: { discordId: { in: rows.map((r) => r.discordId) } },
    });
    const hiddenHere = new Set(
      sharing.filter((s) => (JSON.parse(s.hiddenGuildIds) as string[]).includes(guildId)).map((s) => s.discordId),
    );
    const owners = rows
      .filter((r) => !hiddenHere.has(r.discordId))
      .map((r) => ({
        discordId: r.discordId,
        name: members.get(r.discordId) ?? 'Member',
        since: r.changedAt.toISOString(),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ success: true, data: { name, owners, selfReported: true } } satisfies ApiResponse);
  },
);
