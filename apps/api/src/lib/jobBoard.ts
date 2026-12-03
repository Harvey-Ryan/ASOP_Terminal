// Job board (v1.21.0): taking and leaving a job, shared by the website
// (routes/jobs.ts) and the desktop overlay's Jobs tab (routes/desktopWrites.ts),
// so the checks, the row lock and the bot notices are one piece of code.

import type { Request } from 'express';
import { jobTakeProblem, jobVisibleTo, type JobTakeProblem } from '@dem/shared';
import { prisma } from './prisma.js';
import { assertEventViewer } from './assertEventViewer.js';
import { assertModuleEnabled } from './assertModuleEnabled.js';
import { triggerBot } from './triggerBot.js';
import { withCrew, type JobWithCrew } from './desktopTabs/jobs.js';

/** Discord ids of the servers allied with this one. */
export async function alliesOf(discordGuildId: string): Promise<Set<string>> {
  const guild = await prisma.guild.findUnique({ where: { guildId: discordGuildId }, select: { id: true } });
  if (!guild) return new Set();
  const links = await prisma.guildAlly.findMany({
    where: { status: 'ACCEPTED', OR: [{ guildAId: guild.id }, { guildBId: guild.id }] },
    select: { guildAId: true, guildBId: true },
  });
  const ids = links.map((l) => (l.guildAId === guild.id ? l.guildBId : l.guildAId));
  const others = await prisma.guild.findMany({ where: { id: { in: ids } }, select: { guildId: true } });
  return new Set(others.map((g) => g.guildId));
}

/** Why the signed-in person can't use the job board from this server, or null if they can. */
export async function jobBoardRefusal(req: Request, guildId: string): Promise<'forbidden' | 'off' | null> {
  if (!(await assertEventViewer(req, guildId))) return 'forbidden';
  if (!(await assertModuleEnabled(guildId, 'jobsEnabled'))) return 'off';
  return null;
}

/** A job this server can see, or null. */
export async function findVisibleJob(guildId: string, jobId: string): Promise<JobWithCrew | null> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, include: withCrew });
  if (!job || !jobVisibleTo(job, guildId, job.visibility === 'ALLIES' ? await alliesOf(job.guildId) : new Set()))
    return null;
  return job;
}

/**
 * Joins the crew, checked with the job row held so it can't overfill. Returns
 * the problem, or null when taken (and the bot told, to update its post).
 */
export async function takeJob(
  jobId: string,
  me: { userId: string; name: string; guildId: string },
): Promise<JobTakeProblem | null> {
  const problem = await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ status: string; slots: number; posterId: string; expiresAt: Date }[]>`
      SELECT status, slots, "posterId", "expiresAt" FROM "Job" WHERE id = ${jobId} FOR UPDATE`;
    if (!row) return 'closed' as const;
    const crew = await tx.jobCrew.findMany({ where: { jobId }, select: { userId: true } });
    const why = jobTakeProblem(
      { ...row, status: row.expiresAt < new Date() ? 'EXPIRED' : row.status },
      crew,
      me.userId,
    );
    if (why) return why;
    await tx.jobCrew.create({ data: { jobId, userId: me.userId, username: me.name, guildId: me.guildId } });
    return null;
  });
  if (!problem) triggerBot(`/trigger/job/${jobId}`, { taken: me.userId });
  return problem;
}

/**
 * Leaves the crew. Returns whether they were on it. The bot is told when they
 * were, or always with `notifyAlways` (the website's route has always told it).
 */
export async function leaveJob(jobId: string, userId: string, opts: { notifyAlways?: boolean } = {}): Promise<boolean> {
  const { count } = await prisma.jobCrew.deleteMany({ where: { jobId, userId } });
  if (count > 0 || opts.notifyAlways) triggerBot(`/trigger/job/${jobId}`);
  return count > 0;
}
