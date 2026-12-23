// Overlay tabs (writes): what every desktop write goes through
// (docs/features/desktop/overlay-tabs.md, "Writes").
//
// desktopWriteRoute() wraps one write (take/leave a job, pick on my draft turn):
//   - off unless DESKTOP_WRITES=on and DESKTOP_TABS=on (404 not_enabled, before
//     any sign-in check), then the route's scope (403 missing_scope);
//   - an Idempotency-Key header (^[A-Za-z0-9-]{8,64}$, else 400 bad_request); a
//     repeat from the same device within 24 h answers the stored answer, with
//     its status, and writes nothing (the same key for another action or target
//     is 400 bad_request); after 24 h the key and stored answer are cleared;
//   - at most DESKTOP_WRITES_PER_MINUTE writes (take/leave/pick, not the logged
//     sign-ups) a minute per device (429 rate_limited);
//   - exactly one DesktopActionLog row per attempt, refusals included. The row
//     is made first ('pending'), so its id is the answer's auditRef and a
//     second request with the same key, sent while the first runs, waits for
//     the first answer instead of writing again.
// auditDesktopCall() only logs (the events:write sign-up routes): the website's
// handlers answer exactly as before, with no key or limit.

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Prisma } from '@prisma/client';
import {
  DESKTOP_ACTION_LOG_DAYS,
  DESKTOP_IDEMPOTENCY_MS,
  DESKTOP_WRITES_PER_MINUTE,
  IDEMPOTENCY_KEY_PATTERN,
  desktopTabsOn,
  desktopWritesOn,
  type DesktopScope,
  type DesktopWriteCode,
  type DesktopWriteResultDto,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { requireDesktopToken } from './desktopAuth.js';
import { currentRef } from './errorLog.js';

const DAY_MS = 24 * 60 * 60_000;
const PENDING_WAIT_MS = 5_000;
/** A row still 'pending' after this long was left by a crash mid-write: its key is let go. */
export const PENDING_STALE_MS = 60_000;
/** The actions desktopWriteRoute() runs; only these count towards the rate limit. */
const WRITE_ACTIONS = ['job.take', 'job.leave', 'loot.pick'];

/** What a write's own function decided. */
export type WriteOutcome =
  | { ok: true; data: Pick<DesktopWriteResultDto, 'job' | 'draft'> }
  | { ok: false; status: number; error: string; code?: DesktopWriteCode };

export const refuse = (status: number, error: string, code?: DesktopWriteCode): WriteOutcome => ({
  ok: false,
  status,
  error,
  ...(code ? { code } : {}),
});

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** Stored as the JSON text sent (a JSON string value), so a replay answers the same bytes. */
const stored = (body: unknown): Prisma.InputJsonValue => JSON.stringify(body);
function sendStored(res: Response, status: number, raw: unknown): void {
  if (typeof raw === 'string') res.status(status).type('application/json').send(raw);
  else res.status(status).json(raw);
}

const errorBody = (error: string, code?: string) => ({ success: false, error, ...(code ? { code } : {}) });

/** 'ok', the body's code, or 'refused' / 'error' when it has none. */
function resultOf(status: number, body: unknown): string {
  if (status < 400) return 'ok';
  const code = (body as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) return code;
  return status >= 500 ? 'error' : 'refused';
}

// ── Keeping the log small ─────────────────────────────────────────────────────

let lastPrune = 0;
/**
 * Now and then on a write (at most hourly per process): rows past their keep
 * time go, and rows past the 24 h replay window lose their key and stored
 * answer (which can name other people: a job's crew, a draft's items), so only
 * the audit line itself stays for the 90 days.
 */
function pruneNow(): void {
  if (Date.now() - lastPrune < 60 * 60_000) return;
  lastPrune = Date.now();
  void pruneActionLog().catch((err) => console.error('[desktopWrites] pruning the action log failed:', err));
}

/** The prune itself (awaitable, for tests). */
export async function pruneActionLog(now = Date.now()): Promise<void> {
  await prisma.desktopActionLog.deleteMany({
    where: { createdAt: { lt: new Date(now - DESKTOP_ACTION_LOG_DAYS * DAY_MS) } },
  });
  await prisma.desktopActionLog.updateMany({
    where: {
      createdAt: { lt: new Date(now - DESKTOP_IDEMPOTENCY_MS) },
      OR: [{ idempotencyKey: { not: null } }, { storedResponse: { not: Prisma.DbNull } }],
    },
    data: { idempotencyKey: null, storedResponse: Prisma.DbNull },
  });
}

/** For tests: prune on the next write. */
export function resetDesktopWritesPrune(): void {
  lastPrune = 0;
}

// ── The flag ──────────────────────────────────────────────────────────────────

export function desktopWritesFlag(_req: Request, res: Response, next: NextFunction): void {
  if (!desktopWritesOn(process.env) || !desktopTabsOn(process.env)) {
    res.status(404).json(errorBody('Not enabled', 'not_enabled'));
    return;
  }
  next();
}

// ── A logged write ────────────────────────────────────────────────────────────

export interface DesktopWriteSpec {
  /** job.take, job.leave, loot.pick */
  action: string;
  scope: DesktopScope;
  /** job, lootSession */
  targetType: string;
  /** The route parameter naming the target */
  targetParam: string;
  run: (req: Request) => Promise<WriteOutcome>;
}

type Claim = { id: string } | { replay: { status: number; raw: unknown } } | { busy: true } | { otherRequest: true };

/** Makes the attempt's row, holding the key; or finds the earlier answer for that key. */
async function claim(base: Prisma.DesktopActionLogUncheckedCreateInput, key: string): Promise<Claim> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const row = await prisma.desktopActionLog.create({
        data: { ...base, idempotencyKey: key },
        select: { id: true },
      });
      return row;
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2002') throw err;
    }
    const deadline = Date.now() + PENDING_WAIT_MS;
    for (;;) {
      const earlier = await prisma.desktopActionLog.findUnique({
        where: { tokenId_idempotencyKey: { tokenId: base.tokenId, idempotencyKey: key } },
      });
      if (!earlier) break; // let go meanwhile: try again
      const age = Date.now() - earlier.createdAt.getTime();
      if (age > DESKTOP_IDEMPOTENCY_MS) {
        // Older than a day: the key is free again.
        await prisma.desktopActionLog.updateMany({ where: { id: earlier.id }, data: { idempotencyKey: null } });
        break;
      }
      if (earlier.result === 'pending' && age > PENDING_STALE_MS) {
        // Left 'pending' by a crash mid-write: logged as an error, and the key is free again.
        await prisma.desktopActionLog.updateMany({
          where: { id: earlier.id, result: 'pending' },
          data: { idempotencyKey: null, result: 'error', httpStatus: 500 },
        });
        continue;
      }
      if (
        earlier.action !== base.action ||
        earlier.targetType !== base.targetType ||
        earlier.targetId !== base.targetId ||
        earlier.guildId !== base.guildId
      ) {
        return { otherRequest: true }; // the key was used for a different request: never replay its answer
      }
      if (earlier.result !== 'pending') {
        return { replay: { status: earlier.httpStatus, raw: earlier.storedResponse } };
      }
      if (Date.now() > deadline) return { busy: true };
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return { busy: true };
}

/** The flag, the scope, then the logged, idempotent, rate-limited write. */
export function desktopWriteRoute(spec: DesktopWriteSpec): RequestHandler[] {
  const handler: RequestHandler = async (req, res) => {
    const d = req.desktop!;
    const base = {
      discordId: d.discordId,
      tokenId: d.tokenId,
      action: spec.action,
      targetType: spec.targetType,
      targetId: String(req.params[spec.targetParam] ?? ''),
      guildId: String(req.params['guildId'] ?? ''),
      result: 'pending',
      httpStatus: 0,
      ref: currentRef() ?? '',
    };
    pruneNow();

    /** Logged (without a key) and answered 400 bad_request. */
    const badRequest = async (error: string) => {
      const body = errorBody(error, 'bad_request');
      await prisma.desktopActionLog.create({ data: { ...base, result: 'bad_request', httpStatus: 400 } });
      res.status(400).json(body);
    };

    const key = req.get('Idempotency-Key');
    if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      await badRequest('Send an Idempotency-Key header (8 to 64 letters, digits or dashes).');
      return;
    }

    let id: string;
    try {
      const c = await claim(base, key);
      if ('otherRequest' in c) {
        // Not logged: nothing was attempted, and the key's own row stays as it is.
        res.status(400).json(errorBody('That Idempotency-Key was used for a different change.', 'bad_request'));
        return;
      }
      if ('replay' in c) {
        sendStored(res, c.replay.status, c.replay.raw);
        return;
      }
      if ('busy' in c) {
        res.status(409).json(errorBody('That request is still being handled. Try again in a moment.'));
        return;
      }
      id = c.id;
    } catch (err) {
      console.error(`[desktop ${spec.action}] error:`, err);
      res.status(500).json(errorBody('Internal server error'));
      return;
    }

    /** Fills in the attempt's row and answers. A key is only kept for an answer worth repeating. */
    const finish = async (answer: Answer, keepKey: boolean) => {
      await prisma.desktopActionLog.update({
        where: { id },
        data: {
          result: resultOf(answer.status, answer.body),
          httpStatus: answer.status,
          storedResponse: keepKey ? stored(answer.body) : Prisma.DbNull,
          ...(keepKey ? {} : { idempotencyKey: null }),
        },
      });
      sendStored(res, answer.status, JSON.stringify(answer.body));
    };

    try {
      // Every write attempt in the last minute counts, refusals too, but not the ones refused for
      // the limit, nor the logged event sign-ups (which have no limit of their own).
      const recent = await prisma.desktopActionLog.count({
        where: {
          tokenId: d.tokenId,
          action: { in: WRITE_ACTIONS },
          createdAt: { gt: new Date(Date.now() - 60_000) },
          result: { not: 'rate_limited' },
          id: { not: id },
        },
      });
      if (recent >= DESKTOP_WRITES_PER_MINUTE) {
        res.set('Retry-After', '60');
        // The key isn't kept, so the app can send the same request again later.
        await finish(
          { status: 429, body: errorBody('Too many changes at once. Wait a minute.', 'rate_limited') },
          false,
        );
        return;
      }

      const out = await spec.run(req);
      const answer: Answer = out.ok
        ? {
            status: 200,
            body: {
              success: true,
              data: { serverNow: new Date().toISOString(), auditRef: id, ...out.data } satisfies DesktopWriteResultDto,
            },
          }
        : { status: out.status, body: errorBody(out.error, out.code) };
      await finish(answer, true);
    } catch (err) {
      console.error(`[desktop ${spec.action}] error:`, err);
      // Not kept: a retry with the same key runs again.
      await finish({ status: 500, body: errorBody('Internal server error') }, false).catch(() => {
        if (!res.headersSent) res.status(500).json(errorBody('Internal server error'));
      });
    }
  };
  return [desktopWritesFlag, requireDesktopToken(spec.scope), handler];
}

// ── Logging only (events:write) ───────────────────────────────────────────────

/**
 * Writes one DesktopActionLog row for this request once it answers, without
 * changing the answer: the row is written just before the body goes out.
 * Runs after requireDesktopToken.
 */
export function auditDesktopCall(action: string, targetType: string, targetParam: string): RequestHandler {
  return (req, res, next) => {
    const d = req.desktop!;
    const send = res.json.bind(res);
    let logged = false;
    res.json = ((body: unknown) => {
      if (logged) return send(body);
      logged = true;
      prisma.desktopActionLog
        .create({
          data: {
            discordId: d.discordId,
            tokenId: d.tokenId,
            action,
            targetType,
            targetId: String(req.params[targetParam] ?? ''),
            guildId: String(req.params['guildId'] ?? ''),
            result: resultOf(res.statusCode, body),
            httpStatus: res.statusCode,
            ref: currentRef() ?? '',
          },
        })
        .catch((err) => console.error(`[desktop ${action}] audit row failed:`, err))
        .finally(() => send(body));
      return res;
    }) as Response['json'];
    pruneNow();
    next();
  };
}
