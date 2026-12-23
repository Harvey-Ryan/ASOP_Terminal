// Desktop link (v1.66.0): owned blueprints synced from desktop apps.
// Rules (newest change wins, ties, cleaning) are in packages/shared/src/desktop.ts.

import { Prisma } from '@prisma/client';
import {
  BLUEPRINT_BATCH_KEEP_MS,
  blueprintChangeWins,
  blueprintNameKey,
  cleanBlueprintChange,
  collapseBlueprintChanges,
  type BlueprintSyncResult,
  type CleanBlueprintChange,
} from '@dem/shared';
import { prisma } from './prisma.js';

// ── Name → scdata.blueprints uuid ────────────────────────────────────────────

let uuidCache: { at: number; map: Map<string, string> } | null = null;
const UUID_CACHE_MS = 10 * 60_000;

/** Blueprint uuids by blueprintNameKey of the crafted item's name. Empty when there is no game data. */
export async function blueprintUuidsByName(): Promise<Map<string, string>> {
  if (uuidCache && Date.now() - uuidCache.at < UUID_CACHE_MS) return uuidCache.map;
  const map = new Map<string, string>();
  try {
    const rows = await prisma.$queryRaw<{ uuid: string; name: string }[]>(Prisma.sql`
      SELECT b.uuid, coalesce(b.data->'Output'->>'Name', b.output_class) AS name
      FROM scdata.blueprints b`);
    // A name two blueprints share stays unresolved rather than guessed.
    const seen = new Map<string, number>();
    for (const r of rows) {
      if (!r.name) continue;
      const k = blueprintNameKey(r.name);
      seen.set(k, (seen.get(k) ?? 0) + 1);
      map.set(k, r.uuid);
    }
    for (const [k, n] of seen) if (n > 1) map.delete(k);
  } catch {
    // No scdata schema (tests, a fresh database): every name stays unresolved.
  }
  uuidCache = { at: Date.now(), map };
  return map;
}

/** Tests: use these names instead of the game data (null = back to the database). */
export function useBlueprintUuidsForTests(map: Map<string, string> | null): void {
  uuidCache = map ? { at: Number.MAX_SAFE_INTEGER / 2, map } : null;
}

// ── Sync ──────────────────────────────────────────────────────────────────────

/**
 * Applies one upload for `discordId`. A batch id already seen returns its
 * stored answer and writes nothing. Each row is written only if it wins over
 * the stored one, inside one transaction holding the person's rows.
 */
export async function syncOwnedBlueprints(
  discordId: string,
  deviceId: string,
  batchId: string,
  changes: unknown[],
): Promise<BlueprintSyncResult> {
  const earlier = await prisma.blueprintSyncBatch.findUnique({ where: { discordId_batchId: { discordId, batchId } } });
  if (earlier) return JSON.parse(earlier.response) as BlueprintSyncResult;

  const now = Date.now();
  const rejected: BlueprintSyncResult['rejected'] = [];
  const clean: CleanBlueprintChange[] = [];
  changes.forEach((raw, index) => {
    const c = cleanBlueprintChange(raw, now);
    if ('error' in c) rejected.push({ index, error: c.error });
    else clean.push(c);
  });
  const rows = collapseBlueprintChanges(clean);
  const uuids = await blueprintUuidsByName();

  const result = await prisma.$transaction(async (tx) => {
    // One upload per person at a time: a second one waits here.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'blueprints:' + discordId}))`;
    const again = await tx.blueprintSyncBatch.findUnique({ where: { discordId_batchId: { discordId, batchId } } });
    if (again) return JSON.parse(again.response) as BlueprintSyncResult;

    const stored = new Map(
      (
        await tx.ownedBlueprint.findMany({
          where: { discordId, nameKey: { in: rows.map((r) => r.nameKey) } },
          select: { nameKey: true, changedAt: true, source: true, owned: true },
        })
      ).map((s) => [s.nameKey, s]),
    );
    let applied = 0,
      stale = 0,
      unresolved = 0;
    for (const r of rows) {
      if (!blueprintChangeWins(r, stored.get(r.nameKey) ?? null)) {
        stale++;
        continue;
      }
      const blueprintUuid = uuids.get(r.nameKey) ?? null;
      if (!blueprintUuid) unresolved++;
      const data = {
        displayName: r.displayName,
        blueprintUuid,
        owned: r.owned,
        changedAt: r.changedAt,
        source: r.source,
        channel: r.channel,
        gameBuild: r.gameBuild,
        deviceId,
      };
      await tx.ownedBlueprint.upsert({
        where: { discordId_nameKey: { discordId, nameKey: r.nameKey } },
        create: { discordId, nameKey: r.nameKey, ...data },
        update: data,
      });
      applied++;
    }
    const out: BlueprintSyncResult = { batchId, applied, stale, unresolved, rejected };
    await tx.blueprintSyncBatch.create({ data: { discordId, batchId, response: JSON.stringify(out) } });
    return out;
  });

  // Old receipts go now and then.
  if (Math.random() < 0.05)
    await prisma.blueprintSyncBatch.deleteMany({
      where: { receivedAt: { lt: new Date(Date.now() - BLUEPRINT_BATCH_KEEP_MS) } },
    });
  return result;
}

/** Servers a person hides their blueprints from. */
export async function hiddenBlueprintGuilds(discordId: string): Promise<string[]> {
  const row = await prisma.blueprintSharing.findUnique({ where: { discordId } });
  try {
    const v = JSON.parse(row?.hiddenGuildIds ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
