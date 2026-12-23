// Overlay tabs (writes), under /api/desktop (docs/features/desktop/overlay-tabs.md):
//   POST /guilds/:guildId/jobs/:jobId/take | /leave        W1, scope jobs:write
//   POST /guilds/:guildId/loot/sessions/:sessionId/pick     W2, scope loot:write { itemId }
// Each goes through desktopWriteRoute() (lib/desktopWrites.ts: DESKTOP_WRITES,
// Idempotency-Key, rate limit, one DesktopActionLog row per attempt) and runs
// the website's own code: the job board's take/leave (lib/jobBoard.ts, with
// its checks and bot notices) and the draft pick (assignDraftPick, then the
// same auto-pick cascade, turn notice and completion as the website's assign
// routes). The website's plain 403/404/409 become the contract's codes here.

import { Router, type Request } from 'express';
import { JOB_TAKE_MESSAGES, type DesktopWriteCode, type JobTakeProblem, type LootParticipant } from '@dem/shared';
import { prisma } from '../../lib/prisma.js';
import { assertModuleEnabled } from '../../lib/assertModuleEnabled.js';
import { desktopWriteRoute, refuse, type WriteOutcome } from '../../lib/desktopWrites.js';
import { findVisibleJob, jobBoardRefusal, leaveJob, takeJob } from '../../lib/jobBoard.js';
import { assignDraftPick, type DraftPickRefusal } from '../../lib/lootDraftPick.js';
import { desktopJobRow } from '../../lib/desktopTabs/jobs.js';
import { desktopDraftFor } from '../../lib/desktopTabs/loot.js';
import { afterEventDraftPick, afterStandaloneDraftPick } from './loot.js';

export const desktopWritesRouter = Router();

// ── W1: take / leave a job ────────────────────────────────────────────────────

const TAKE_CODES: Record<JobTakeProblem, DesktopWriteCode | undefined> = {
  full: 'job_full',
  taken: 'already_taken',
  closed: 'gone',
  own: undefined, // the Take button never shows on your own job; answered in words only
};

/** The website's job board checks (routes/jobs.ts boardUser + visibleJob), as a refusal or the job. */
async function boardJob(req: Request) {
  const { guildId, jobId } = req.params as { guildId: string; jobId: string };
  const refusal = await jobBoardRefusal(req, guildId);
  if (refusal === 'forbidden') return { refusal: refuse(403, 'Forbidden') };
  if (refusal === 'off') return { refusal: refuse(404, 'The job board is switched off in this server.') };
  const job = await findVisibleJob(guildId, jobId);
  if (!job) return { refusal: refuse(404, 'Job not found', 'gone') };
  return { guildId, job };
}

async function jobAnswer(jobId: string, guildId: string, discordId: string): Promise<WriteOutcome> {
  const job = await desktopJobRow(jobId, guildId, discordId);
  return { ok: true, data: job ? { job } : {} };
}

desktopWritesRouter.post(
  '/guilds/:guildId/jobs/:jobId/take',
  ...desktopWriteRoute({
    action: 'job.take',
    scope: 'jobs:write',
    targetType: 'job',
    targetParam: 'jobId',
    run: async (req) => {
      const b = await boardJob(req);
      if ('refusal' in b) return b.refusal!;
      const d = req.desktop!;
      const problem = await takeJob(b.job.id, { userId: d.discordId, name: d.username, guildId: b.guildId });
      if (problem) return refuse(409, JOB_TAKE_MESSAGES[problem], TAKE_CODES[problem]);
      return jobAnswer(b.job.id, b.guildId, d.discordId);
    },
  }),
);

desktopWritesRouter.post(
  '/guilds/:guildId/jobs/:jobId/leave',
  ...desktopWriteRoute({
    action: 'job.leave',
    scope: 'jobs:write',
    targetType: 'job',
    targetParam: 'jobId',
    run: async (req) => {
      const b = await boardJob(req);
      if ('refusal' in b) return b.refusal!;
      const d = req.desktop!;
      if (!(await leaveJob(b.job.id, d.discordId))) return refuse(409, "You're not on this job's crew.", 'not_on_crew');
      return jobAnswer(b.job.id, b.guildId, d.discordId);
    },
  }),
);

// ── W2: pick an item for myself on my snake-draft turn ───────────────────────

const PICK_REFUSALS: Record<DraftPickRefusal, WriteOutcome> = {
  not_open: refuse(409, "This draft isn't open for picks.", 'not_your_turn'),
  not_your_turn: refuse(409, "It isn't your turn to pick.", 'not_your_turn'),
  not_in_session: refuse(404, "That item isn't in this draft.", 'gone'),
  already_taken: refuse(409, 'That item has already been picked.', 'already_taken'),
  // Commodity lines go out by the commodity roll; the tab never offers them. An existing code, so the contract stays as it is.
  commodity: refuse(409, 'Commodity lines are handed out by the commodity roll.', 'already_taken'),
};

/** The name the website would put on the award: the sign-up's (event) or the participant's (standalone). */
async function pickerName(
  session: { eventId: string | null; participants: string },
  discordId: string,
  fallback: string,
): Promise<string> {
  if (session.eventId) {
    const rsvp = await prisma.eventRsvp.findFirst({
      where: { eventId: session.eventId, userId: discordId },
      select: { username: true },
    });
    return rsvp?.username ?? fallback;
  }
  try {
    const list = JSON.parse(session.participants) as LootParticipant[];
    return list.find((p) => p.userId === discordId)?.username ?? fallback;
  } catch {
    return fallback;
  }
}

desktopWritesRouter.post(
  '/guilds/:guildId/loot/sessions/:sessionId/pick',
  ...desktopWriteRoute({
    action: 'loot.pick',
    scope: 'loot:write',
    targetType: 'lootSession',
    targetParam: 'sessionId',
    run: async (req) => {
      const { guildId, sessionId } = req.params as { guildId: string; sessionId: string };
      const itemId = (req.body as { itemId?: unknown } | undefined)?.itemId;
      if (typeof itemId !== 'string' || !itemId || itemId.length > 64)
        return refuse(400, 'Send the itemId to pick.', 'bad_request');

      // The session's own server (the tab's pickPath), event or standalone
      const session = await prisma.lootSession.findUnique({
        where: { id: sessionId },
        include: { items: { include: { assignments: true } } },
      });
      if (!session || session.guildId !== guildId) return refuse(404, 'Loot session not found', 'gone');
      if (!(await assertModuleEnabled(guildId, 'lootEnabled')))
        return refuse(404, 'Loot is switched off in this server.');
      if (session.method !== 'SNAKE_DRAFT') return PICK_REFUSALS.not_open;

      const d = req.desktop!;
      const username = await pickerName(session, d.discordId, d.username);
      // Open draft, my turn, an item of this session nobody has yet: checked with the session held
      const pick = await assignDraftPick(session.id, itemId, d.discordId, { username, pickNumber: 'position' });
      if (!pick.ok) return PICK_REFUSALS[pick.reason];

      // Then exactly what the website does after a pick: auto-picks, the turn notice or completing
      if (session.eventId) await afterEventDraftPick(guildId, session.eventId, session, pick.prevCount, false);
      else await afterStandaloneDraftPick(session, pick.prevCount, false);

      return { ok: true, data: { draft: await desktopDraftFor(d.discordId, session.id) } };
    },
  }),
);
