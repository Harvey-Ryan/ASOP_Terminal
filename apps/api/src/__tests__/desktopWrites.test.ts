// Overlay tabs (writes): W1 take/leave a job, W2 pick on my snake-draft turn,
// the DesktopActionLog audit (also on the events:write sign-up routes) and the
// Desktop apps page's "Recent actions from your apps". Every route: the flag,
// the scope, the Idempotency-Key (missing, repeated), the rate limit, one
// audit row per attempt; the refusals map to the contract's codes; every
// success and error body is validated against desktop-tabs.json.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import { Prisma, PrismaClient } from '@prisma/client';
import { DESKTOP_WRITES_PER_MINUTE, type DesktopActionDto, type DesktopWriteResultDto } from '@dem/shared';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { resetDesktopAccessCache } from '../lib/desktopHome.js';
import { sha256 } from '../lib/desktopAuth.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const DAY = 86_400_000;

// ── The contract (same ajv setup as desktopTabs.test.ts) ─────────────────────

const OPENAPI = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/shared/openapi');
const contract = JSON.parse(readFileSync(resolve(OPENAPI, 'desktop-tabs.json'), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormatsImport as unknown as (a: Ajv2020) => void)(ajv);
ajv.addSchema(contract, 'tabs');
const ptr = (p: string) => p.replace(/~/g, '~0').replace(/\//g, '~1');
const OP_PATHS = {
  take: '/desktop/guilds/{guildId}/jobs/{jobId}/take',
  leave: '/desktop/guilds/{guildId}/jobs/{jobId}/leave',
  pick: '/desktop/guilds/{guildId}/loot/sessions/{sessionId}/pick',
} as const;
type Op = keyof typeof OP_PATHS;
function expectValid(op: Op, res: { status: number; body: unknown }) {
  const ref =
    res.status === 200
      ? `tabs#/paths/${ptr(OP_PATHS[op])}/post/responses/200/content/application~1json/schema`
      : 'tabs#/components/schemas/ErrorEnvelope';
  const validate = ajv.getSchema(ref)!;
  const ok = validate(res.body);
  expect(ok ? [] : validate.errors, `${op} ${res.status} body matches desktop-tabs.json`).toEqual([]);
  if (res.status !== 200) {
    // Every write answer status is one the operation declares (400 bad_request is the contract's own code)
    expect([400, 403, 404, 409, 429]).toContain(res.status);
  }
}

// ── People, servers, a fake Discord and a fake bot ───────────────────────────

let n = 0;
async function person(name: string) {
  const user = await createUser({
    discordId: String(600000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
    username: name.toLowerCase(),
    globalName: name,
  });
  await prisma.account.create({
    data: {
      userId: user.id,
      provider: 'discord',
      providerAccountId: user.discordId,
      accessToken: `t-${user.discordId}`,
      expiresAt: Math.floor(Date.now() / 1000) + 86_400,
    },
  });
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });
  const token = await linkDevice(agent, 'Gaming PC');
  return { user, agent, token, id: user.discordId, name };
}
type Person = Awaited<ReturnType<typeof person>>;

async function linkDevice(agent: ReturnType<typeof request.agent>, label: string): Promise<string> {
  const start = (await request(app).post('/api/desktop/device/start').send({ label }).expect(200)).body.data;
  await agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  return (await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200)).body
    .data.token as string;
}

const BOT = 'http://bot.test';
let botCalls: { path: string; body: unknown }[] = [];

function fakeDiscord(servers: Record<string, Record<string, string[]>>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.startsWith(BOT)) {
        botCalls.push({ path: u.slice(BOT.length), body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return json({ ok: true });
      }
      if (u.includes('/users/@me/guilds')) {
        const me = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer t-/, '');
        return json(
          Object.entries(servers)
            .filter(([, members]) => me in members)
            .map(([id]) => ({ id, name: 'Server', icon: null, owner: false, permissions: '0' })),
        );
      }
      const one = /\/guilds\/([^/]+)\/members\/([^/?]+)$/.exec(u);
      if (one) {
        const roles = servers[one[1]!]?.[one[2]!];
        return roles ? json({ user: { id: one[2], username: 'x' }, roles }) : new Response('{}', { status: 404 });
      }
      return new Response('{}', { status: 404 });
    }),
  );
}

/**
 * H: poster, taker and rival are viewers, plain is only a member. O is an
 * unrelated server with a server-only job. Loot: an event snake draft in H
 * (taker then rival; rival has a draft queue) and a one-round standalone
 * draft in H with one item for taker alone.
 */
async function world() {
  const H = await createGuild({ name: 'Host' });
  const O = await createGuild({ name: 'Other' });
  await createGuildSettings(H.id, { viewerRoles: '["h-view"]', allianceTag: 'HST' });
  await createGuildSettings(O.id, {});
  const poster = await person('Poster');
  const taker = await person('Taker');
  const rival = await person('Rival');
  const plain = await person('Plain');
  fakeDiscord({
    [H.guildId]: { [poster.id]: ['h-view'], [taker.id]: ['h-view'], [rival.id]: ['h-view'], [plain.id]: [] },
  });

  const in7 = new Date(Date.now() + 7 * DAY);
  const job = (guildId: string, extra: Record<string, unknown> = {}) =>
    prisma.job.create({
      data: {
        guildId,
        posterId: poster.id,
        posterName: poster.name,
        kind: 'HAULING',
        title: 'Haul',
        expiresAt: in7,
        ...extra,
      },
    });
  const open = await job(H.guildId, { title: 'Haul to Area18', slots: 2 });
  const single = await job(H.guildId, { title: 'One seat', slots: 1 });
  const elsewhere = await job(O.guildId, { title: 'Not for H' });

  const op = await createEvent(H.guildId, poster.id, {
    name: 'Host op',
    status: 'ENDED',
    startTime: new Date(Date.now() - DAY),
  });
  for (const p of [taker, rival])
    await prisma.eventRsvp.create({ data: { eventId: op.id, userId: p.id, username: `${p.name} (rsvp)` } });
  const draft = await prisma.lootSession.create({
    data: {
      eventId: op.id,
      guildId: H.guildId,
      method: 'SNAKE_DRAFT',
      draftStarted: true,
      draftOrder: JSON.stringify([taker.id, rival.id]),
    },
  });
  const items = [];
  for (const [i, name] of ['Rifle', 'Pistol', 'Armor', 'Visor', 'Helmet'].entries())
    items.push(await prisma.lootItem.create({ data: { sessionId: draft.id, name, sortOrder: i, quantity: 1 } }));
  // Rival queued the Armor: when it's their turn, it's picked for them.
  await prisma.lootDraftQueue.create({
    data: { sessionId: draft.id, userId: rival.id, itemId: items[2]!.id, priority: 0 },
  });
  const solo = await prisma.lootSession.create({
    data: {
      guildId: H.guildId,
      name: 'Hangar clear-out',
      method: 'SNAKE_DRAFT',
      draftStarted: true,
      totalRounds: 1,
      draftOrder: JSON.stringify([taker.id]),
      participants: JSON.stringify([{ userId: taker.id, username: 'Taker (participant)' }]),
    },
  });
  const soloItem = await prisma.lootItem.create({ data: { sessionId: solo.id, name: 'Crate', quantity: 1 } });
  return { H, O, poster, taker, rival, plain, open, single, elsewhere, op, draft, items, solo, soloItem };
}
type World = Awaited<ReturnType<typeof world>>;

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
let keySeq = 0;
const newKey = () => `test-key-${Date.now()}-${++keySeq}`;

function pathOf(w: World, op: Op, target?: string): string {
  if (op === 'pick') return `/api/desktop/guilds/${w.H.guildId}/loot/sessions/${target ?? w.draft.id}/pick`;
  return `/api/desktop/guilds/${w.H.guildId}/jobs/${target ?? w.open.id}/${op}`;
}

function write(
  token: string,
  path: string,
  opts: { key?: string | null; body?: Record<string, unknown> } = {},
): request.Test {
  let r = request(app).post(path).set(auth(token));
  const key = opts.key === undefined ? newKey() : opts.key;
  if (key !== null) r = r.set('Idempotency-Key', key);
  return r.send(opts.body ?? {});
}

const rows = (where: Record<string, unknown> = {}) =>
  prisma.desktopActionLog.findMany({ where, orderBy: { createdAt: 'asc' } });

beforeEach(() => {
  process.env['DESKTOP_WRITES'] = 'on';
  process.env['DESKTOP_TABS'] = 'on';
  process.env['BOT_INTERNAL_URL'] = BOT;
  botCalls = [];
});
afterEach(() => {
  delete process.env['DESKTOP_WRITES'];
  delete process.env['DESKTOP_TABS'];
  process.env['BOT_INTERNAL_URL'] = '';
  vi.unstubAllGlobals();
  resetDiscordRest();
  resetUserGuilds();
  resetDesktopAccessCache();
});

/** Let fire-and-forget bot notices land. */
const settle = () => new Promise((r) => setTimeout(r, 30));

// ── Every route: flag, scope, key, repeat, audit ─────────────────────────────

describe('every write route', () => {
  const body = (w: World, op: Op) => (op === 'pick' ? { itemId: w.items[1]!.id } : {});

  for (const op of ['take', 'leave', 'pick'] as const) {
    it(`${op}: flag off 404, no scope 403, no or bad key 400 (logged), success logged once, repeat answers the same`, async () => {
      const w = await world();
      const path = pathOf(w, op);
      if (op === 'leave')
        await prisma.jobCrew.create({ data: { jobId: w.open.id, userId: w.taker.id, username: 'Taker' } });

      // Flag off: 404 not_enabled before anything else (no token needed, nothing logged)
      delete process.env['DESKTOP_WRITES'];
      let r = await write(w.taker.token, path, { body: body(w, op) });
      expect([r.status, r.body.code]).toEqual([404, 'not_enabled']);
      expectValid(op, r);
      r = await request(app).post(path).send({});
      expect([r.status, r.body.code]).toEqual([404, 'not_enabled']);
      process.env['DESKTOP_WRITES'] = 'on';
      // Writes on but the tabs off: still 404 not_enabled (no writes without the tabs that show them)
      delete process.env['DESKTOP_TABS'];
      r = await write(w.taker.token, path, { body: body(w, op) });
      expect([r.status, r.body.code]).toEqual([404, 'not_enabled']);
      expectValid(op, r);
      process.env['DESKTOP_TABS'] = 'on';

      // No token: 401; a token without the write scope: 403 missing_scope
      await request(app).post(path).set('Idempotency-Key', newKey()).send({}).expect(401);
      const old = 'asopd_' + 'r'.repeat(43);
      await prisma.desktopToken.create({
        data: {
          userId: w.taker.user.id,
          tokenHash: sha256(old),
          scopes: JSON.stringify(['events:read', 'events:write', 'loot:read', 'jobs:read']),
          label: 'Old',
        },
      });
      r = await write(old, path, { body: body(w, op) });
      expect([r.status, r.body.code]).toEqual([403, 'missing_scope']);
      expectValid(op, r);
      expect(await prisma.desktopActionLog.count()).toBe(0);

      // No key, a bad key: 400 bad_request, one row each, nothing written
      r = await write(w.taker.token, path, { key: null, body: body(w, op) });
      expect([r.status, r.body.code]).toEqual([400, 'bad_request']);
      expectValid(op, r);
      r = await write(w.taker.token, path, { key: 'short', body: body(w, op) });
      expect([r.status, r.body.code]).toEqual([400, 'bad_request']);
      r = await write(w.taker.token, path, { key: 'has spaces in it', body: body(w, op) });
      expect(r.status).toBe(400);
      expect((await rows()).map((x) => [x.result, x.httpStatus, x.idempotencyKey])).toEqual([
        ['bad_request', 400, null],
        ['bad_request', 400, null],
        ['bad_request', 400, null],
      ]);
      const crewBefore = await prisma.jobCrew.count();
      const awardsBefore = await prisma.lootAssignment.count();

      // Success: WriteResult, auditRef = the one new row
      await prisma.desktopActionLog.deleteMany();
      const key = newKey();
      const first = await write(w.taker.token, path, { key, body: body(w, op) });
      expect(first.status).toBe(200);
      expectValid(op, first);
      const data = first.body.data as DesktopWriteResultDto;
      const logged = await rows();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({
        id: data.auditRef,
        discordId: w.taker.id,
        action: { take: 'job.take', leave: 'job.leave', pick: 'loot.pick' }[op],
        targetType: op === 'pick' ? 'lootSession' : 'job',
        targetId: op === 'pick' ? w.draft.id : w.open.id,
        guildId: w.H.guildId,
        result: 'ok',
        httpStatus: 200,
        idempotencyKey: key,
      });
      expect(logged[0]!.ref).toMatch(/\S/);
      expect(Date.parse(data.serverNow)).toBeGreaterThan(Date.now() - 60_000);

      // Repeat with the same key: the same status and bytes, no second row, nothing written again
      const crewAfter = await prisma.jobCrew.count();
      const awardsAfter = await prisma.lootAssignment.count();
      expect(crewAfter + awardsAfter).not.toBe(crewBefore + awardsBefore);
      const again = await write(w.taker.token, path, { key, body: body(w, op) });
      expect(again.status).toBe(first.status);
      expect(again.text).toBe(first.text);
      expect(await prisma.desktopActionLog.count()).toBe(1);
      expect(await prisma.jobCrew.count()).toBe(crewAfter);
      expect(await prisma.lootAssignment.count()).toBe(awardsAfter);

      // The same key from another device is its own request
      const other = await linkDevice(w.taker.agent, 'Laptop');
      const fromOther = await write(other, path, { key, body: body(w, op) });
      expect(fromOther.status).not.toBe(200); // already done: a refusal, logged as its own row
      expectValid(op, fromOther);
      expect(await prisma.desktopActionLog.count()).toBe(2);
    });
  }

  it('a refusal is answered the same on a repeat; a key older than 24 h runs again', async () => {
    const w = await world();
    const key = newKey();
    const path = pathOf(w, 'leave');
    const first = await write(w.taker.token, path, { key });
    expect([first.status, first.body.code]).toEqual([409, 'not_on_crew']);
    expectValid('leave', first);
    const again = await write(w.taker.token, path, { key });
    expect(again.text).toBe(first.text);
    expect((await rows()).map((r) => [r.result, r.httpStatus])).toEqual([['not_on_crew', 409]]);

    // A day later the key is free again: the request runs (and is logged) anew
    await prisma.desktopActionLog.updateMany({ data: { createdAt: new Date(Date.now() - DAY - 60_000) } });
    await prisma.jobCrew.create({ data: { jobId: w.open.id, userId: w.taker.id, username: 'Taker' } });
    const later = await write(w.taker.token, path, { key });
    expect(later.status).toBe(200);
    expect((await rows()).map((r) => [r.result, r.idempotencyKey])).toEqual([
      ['not_on_crew', null],
      ['ok', key],
    ]);
  });

  it('two requests with one key at once: one runs, the other gets its answer', async () => {
    const w = await world();
    const key = newKey();
    const [a, b] = await Promise.all([
      write(w.taker.token, pathOf(w, 'take'), { key }),
      write(w.taker.token, pathOf(w, 'take'), { key }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.text).toBe(b.text);
    expect(await prisma.jobCrew.count({ where: { jobId: w.open.id, userId: w.taker.id } })).toBe(1);
    expect(await prisma.desktopActionLog.count()).toBe(1);
  });

  it(`rate limit: ${DESKTOP_WRITES_PER_MINUTE} writes a minute per device, then 429 rate_limited`, async () => {
    const w = await world();
    const path = pathOf(w, 'leave');
    for (let i = 0; i < DESKTOP_WRITES_PER_MINUTE; i++) {
      const r = await write(w.taker.token, path);
      expect(r.status).toBe(409); // refusals count too
    }
    const key = newKey();
    const limited = await write(w.taker.token, path, { key });
    expect([limited.status, limited.body.code]).toEqual([429, 'rate_limited']);
    expect(limited.headers['retry-after']).toBe('60');
    expectValid('leave', limited);
    const all = await rows();
    expect(all).toHaveLength(DESKTOP_WRITES_PER_MINUTE + 1);
    // The limited attempt is logged without its key, so the app can send it again later
    expect(all.at(-1)).toMatchObject({ result: 'rate_limited', httpStatus: 429, idempotencyKey: null });
    expect((await write(w.taker.token, path)).status).toBe(429);

    // Per device: the person's other device isn't limited
    const other = await linkDevice(w.taker.agent, 'Laptop');
    expect((await write(other, path)).status).toBe(409);

    // A minute later the device may write again (the same key too)
    await prisma.desktopActionLog.updateMany({ data: { createdAt: new Date(Date.now() - 61_000) } });
    await prisma.jobCrew.create({ data: { jobId: w.open.id, userId: w.taker.id, username: 'Taker' } });
    expect((await write(w.taker.token, path, { key })).status).toBe(200);
  });

  it('rows older than 90 days are pruned on a write', async () => {
    const w = await world();
    const { resetDesktopWritesPrune } = await import('../lib/desktopWrites.js');
    resetDesktopWritesPrune();
    await prisma.desktopActionLog.create({
      data: {
        discordId: w.taker.id,
        tokenId: 'x',
        action: 'job.take',
        targetType: 'job',
        targetId: 'j',
        guildId: w.H.guildId,
        result: 'ok',
        httpStatus: 200,
        ref: 'R',
        createdAt: new Date(Date.now() - 91 * DAY),
      },
    });
    await write(w.taker.token, pathOf(w, 'leave'));
    await settle();
    expect((await rows()).map((r) => r.targetId)).toEqual([w.open.id]);
  });

  it('after 24 h a row keeps its audit line but loses its key and stored answer', async () => {
    const w = await world();
    const { pruneActionLog, resetDesktopWritesPrune } = await import('../lib/desktopWrites.js');
    const key = newKey();
    await write(w.taker.token, pathOf(w, 'take'), { key }).expect(200);
    const fresh = newKey();
    await write(w.taker.token, pathOf(w, 'take', w.single.id), { key: fresh }).expect(200);
    const [old] = await rows({ idempotencyKey: key });
    expect(old!.storedResponse).toContain('Taker'); // the answer names the crew
    await prisma.desktopActionLog.update({
      where: { id: old!.id },
      data: { createdAt: new Date(Date.now() - DAY - 60_000) },
    });

    // On a write (at most hourly)…
    resetDesktopWritesPrune();
    await write(w.rival.token, pathOf(w, 'leave'));
    await settle();
    const after = await prisma.desktopActionLog.findUniqueOrThrow({ where: { id: old!.id } });
    expect(after).toMatchObject({ action: 'job.take', result: 'ok', httpStatus: 200, idempotencyKey: null });
    expect(after.storedResponse).toBeNull();
    // …the row within 24 h keeps both
    const [recent] = await rows({ idempotencyKey: fresh });
    expect(recent!.storedResponse).not.toBeNull();

    // The same, called directly a day later
    await pruneActionLog(Date.now() + DAY + 60_000);
    expect(await prisma.desktopActionLog.count({ where: { storedResponse: { not: Prisma.DbNull } } })).toBe(0);
    expect(await prisma.desktopActionLog.count({ where: { idempotencyKey: { not: null } } })).toBe(0);
    expect(await prisma.desktopActionLog.count()).toBe(3);
  });

  it('a key reused for a different change is 400 bad_request, never the other answer', async () => {
    const w = await world();
    const key = newKey();
    const first = await write(w.taker.token, pathOf(w, 'take'), { key }).expect(200);
    for (const other of [pathOf(w, 'leave'), pathOf(w, 'take', w.single.id)]) {
      const r = await write(w.taker.token, other, { key });
      expect([r.status, r.body.code]).toEqual([400, 'bad_request']);
      expect(r.body.error).toBe('That Idempotency-Key was used for a different change.');
      expectValid('take', r);
    }
    const r = await write(w.taker.token, pathOf(w, 'pick'), { key, body: { itemId: w.items[0]!.id } });
    expect([r.status, r.body.code]).toEqual([400, 'bad_request']);
    // Nothing written or logged by those; the first answer still replays
    expect(await prisma.desktopActionLog.count()).toBe(1);
    expect(await prisma.jobCrew.count({ where: { userId: w.taker.id } })).toBe(1);
    expect(await prisma.lootAssignment.count()).toBe(0);
    expect((await write(w.taker.token, pathOf(w, 'take'), { key })).text).toBe(first.text);
  });

  it('a row left pending by a crash frees its key after 60 s', async () => {
    const w = await world();
    const token = await prisma.desktopToken.findFirstOrThrow({ where: { userId: w.taker.user.id } });
    const key = newKey();
    const stuck = await prisma.desktopActionLog.create({
      data: {
        discordId: w.taker.id,
        tokenId: token.id,
        action: 'job.take',
        targetType: 'job',
        targetId: w.open.id,
        guildId: w.H.guildId,
        result: 'pending',
        httpStatus: 0,
        ref: 'R',
        idempotencyKey: key,
        createdAt: new Date(Date.now() - 61_000),
      },
    });
    const r = await write(w.taker.token, pathOf(w, 'take'), { key });
    expect(r.status).toBe(200);
    expectValid('take', r);
    expect(await prisma.desktopActionLog.findUniqueOrThrow({ where: { id: stuck.id } })).toMatchObject({
      result: 'error',
      httpStatus: 500,
      idempotencyKey: null,
    });
    expect((await rows({ idempotencyKey: key })).map((x) => [x.id === r.body.data.auditRef, x.result])).toEqual([
      [true, 'ok'],
    ]);

    // A pending row younger than that is still being handled: wait, then 409 with no code
    const busyKey = newKey();
    await prisma.desktopActionLog.create({
      data: {
        discordId: stuck.discordId,
        tokenId: stuck.tokenId,
        action: stuck.action,
        targetType: stuck.targetType,
        targetId: stuck.targetId,
        guildId: stuck.guildId,
        result: 'pending',
        httpStatus: 0,
        ref: 'R',
        idempotencyKey: busyKey,
        createdAt: new Date(Date.now() - 50_000),
      },
    });
    const busy = await write(w.taker.token, pathOf(w, 'take'), { key: busyKey });
    expect([busy.status, busy.body.code]).toEqual([409, undefined]);
    expectValid('take', busy);
  }, 20_000);
});

// ── W1: take / leave a job ────────────────────────────────────────────────────

describe('W1 jobs', () => {
  it('take: crew joined, the bot told as the website does, the row answered', async () => {
    const w = await world();
    const r = await write(w.taker.token, pathOf(w, 'take'));
    expect(r.status).toBe(200);
    const job = (r.body.data as DesktopWriteResultDto).job!;
    expect(job).toMatchObject({
      id: w.open.id,
      guildId: w.H.guildId,
      guildTag: 'HST',
      title: 'Haul to Area18',
      taken: 1,
      mine: 'crew',
      canTake: false,
      crew: [{ discordId: w.taker.id, username: 'Taker' }],
    });
    await settle();
    expect(botCalls).toEqual([{ path: `/trigger/job/${w.open.id}`, body: { taken: w.taker.id } }]);
    expect(await prisma.jobCrew.findFirst({ where: { jobId: w.open.id } })).toMatchObject({
      userId: w.taker.id,
      username: 'Taker',
      guildId: w.H.guildId,
    });

    // The website agrees with the row
    const web = await w.taker.agent.get(`/api/guilds/${w.H.guildId}/jobs?view=mine`).expect(200);
    expect(web.body.data.map((j: { id: string }) => j.id)).toEqual([w.open.id]);

    // Leave: off the crew, the bot told (no taken), the row as an open job again
    botCalls = [];
    const l = await write(w.taker.token, pathOf(w, 'leave'));
    expect(l.status).toBe(200);
    expectValid('leave', l);
    expect((l.body.data as DesktopWriteResultDto).job).toMatchObject({
      taken: 0,
      mine: 'none',
      canTake: true,
      crew: [],
    });
    await settle();
    expect(botCalls).toEqual([{ path: `/trigger/job/${w.open.id}`, body: undefined }]);
  });

  it('refusals: full, already on it, not on the crew, closed, own job, not visible, no viewer role, Job Board off', async () => {
    const w = await world();
    const expectRefusal = async (r: request.Response, op: Op, status: number, code: string | undefined) => {
      expect([r.status, r.body.code]).toEqual([status, code]);
      expectValid(op, r);
    };
    // Full
    await prisma.jobCrew.create({ data: { jobId: w.single.id, userId: w.rival.id, username: 'Rival' } });
    await expectRefusal(await write(w.taker.token, pathOf(w, 'take', w.single.id)), 'take', 409, 'job_full');
    // Already on it
    await write(w.taker.token, pathOf(w, 'take')).expect(200);
    await expectRefusal(await write(w.taker.token, pathOf(w, 'take')), 'take', 409, 'already_taken');
    // Not on the crew
    await expectRefusal(await write(w.rival.token, pathOf(w, 'leave')), 'leave', 409, 'not_on_crew');
    // Own job: refused in words
    const own = await write(w.poster.token, pathOf(w, 'take'));
    await expectRefusal(own, 'take', 409, undefined);
    expect(own.body.error).toBe("That's your own job.");
    // Closed
    await prisma.job.update({ where: { id: w.single.id }, data: { status: 'DONE' } });
    await prisma.jobCrew.deleteMany({ where: { jobId: w.single.id } });
    await expectRefusal(await write(w.rival.token, pathOf(w, 'take', w.single.id)), 'take', 409, 'gone');
    // Not visible from this server, or no such job
    await expectRefusal(await write(w.taker.token, pathOf(w, 'take', w.elsewhere.id)), 'take', 404, 'gone');
    await expectRefusal(await write(w.taker.token, pathOf(w, 'leave', 'nope')), 'leave', 404, 'gone');
    // No viewer role (the website's 403)
    await expectRefusal(await write(w.plain.token, pathOf(w, 'take')), 'take', 403, undefined);
    // Job Board off
    await prisma.guildSettings.update({ where: { guildId: w.H.id }, data: { jobsEnabled: false } });
    await expectRefusal(await write(w.rival.token, pathOf(w, 'take')), 'take', 404, undefined);

    // One row per attempt, refusals with their code (or 'refused' without one)
    expect((await rows()).map((r) => [r.action, r.result, r.httpStatus])).toEqual([
      ['job.take', 'job_full', 409],
      ['job.take', 'ok', 200],
      ['job.take', 'already_taken', 409],
      ['job.leave', 'not_on_crew', 409],
      ['job.take', 'refused', 409],
      ['job.take', 'gone', 409],
      ['job.take', 'gone', 404],
      ['job.leave', 'gone', 404],
      ['job.take', 'refused', 403],
      ['job.take', 'refused', 404],
    ]);
    expect(await prisma.jobCrew.count({ where: { userId: { in: [w.rival.id, w.plain.id, w.poster.id] } } })).toBe(0);
  });

  it('the website take/leave answers as before', async () => {
    const w = await world();
    const take = await w.taker.agent.post(`/api/guilds/${w.H.guildId}/jobs/${w.open.id}/take`).expect(200);
    expect(take.body.data.crew).toEqual([{ userId: w.taker.id, username: 'Taker' }]);
    const again = await w.taker.agent.post(`/api/guilds/${w.H.guildId}/jobs/${w.open.id}/take`).expect(409);
    expect(again.body).toEqual({ success: false, error: "You're already on this job." });
    await w.rival.agent.post(`/api/guilds/${w.H.guildId}/jobs/${w.open.id}/leave`).expect(200); // not on it: still 200
    await w.taker.agent.post(`/api/guilds/${w.H.guildId}/jobs/${w.open.id}/leave`).expect(200);
    await settle();
    expect(botCalls.map((c) => c.path)).toEqual([
      `/trigger/job/${w.open.id}`,
      `/trigger/job/${w.open.id}`,
      `/trigger/job/${w.open.id}`,
    ]);
    expect(await prisma.desktopActionLog.count()).toBe(0); // the website doesn't log here
  });
});

// ── W2: pick on my snake-draft turn ──────────────────────────────────────────

describe('W2 loot pick', () => {
  it('picks for me, then runs the website cascade: queue auto-pick, turn notice, draft answered', async () => {
    const w = await world();
    const r = await write(w.taker.token, pathOf(w, 'pick'), { body: { itemId: w.items[0]!.id } });
    expect(r.status).toBe(200);
    expectValid('pick', r);
    const award = await prisma.lootAssignment.findFirst({ where: { itemId: w.items[0]!.id } });
    expect(award).toMatchObject({ userId: w.taker.id, username: 'Taker (rsvp)', pickNumber: 0 });
    // Rival had the Armor queued: picked for them; round 2 starts with rival again (snake), queue empty now
    expect(await prisma.lootAssignment.findFirst({ where: { itemId: w.items[2]!.id } })).toMatchObject({
      userId: w.rival.id,
      pickNumber: 1,
    });
    const draft = (r.body.data as DesktopWriteResultDto).draft!;
    expect(draft).toMatchObject({
      sessionId: w.draft.id,
      guildTag: 'HST',
      eventName: 'Host op',
      myTurn: false,
      picksBeforeMe: 1,
      round: 2,
      totalRounds: 2,
      itemsLeftCount: 3,
    });
    expect(draft.itemsLeft.map((i) => i.name)).toEqual(['Pistol', 'Visor', 'Helmet']);
    await settle();
    expect(botCalls.map((c) => c.path)).toEqual([`/trigger/snake-turn/${w.op.id}`]);

    // The tab agrees with the answer's draft
    const tab = await request(app).get('/api/desktop/loot').set(auth(w.taker.token)).expect(200);
    expect(tab.body.data.drafts.find((d: { sessionId: string }) => d.sessionId === w.draft.id)).toEqual(draft);
  });

  it('a standalone draft: the last pick completes it, draft null, the bot told', async () => {
    const w = await world();
    const r = await write(w.taker.token, pathOf(w, 'pick', w.solo.id), { body: { itemId: w.soloItem.id } });
    expect(r.status).toBe(200);
    expectValid('pick', r);
    expect((r.body.data as DesktopWriteResultDto).draft).toBeNull();
    expect(await prisma.lootAssignment.findFirst({ where: { itemId: w.soloItem.id } })).toMatchObject({
      userId: w.taker.id,
      username: 'Taker (participant)',
    });
    expect(await prisma.lootSession.findUnique({ where: { id: w.solo.id } })).toMatchObject({ status: 'COMPLETED' });
    await settle();
    expect(botCalls.map((c) => c.path).sort()).toEqual([
      `/trigger/loot-complete/${w.solo.id}`,
      `/trigger/loot/${w.solo.id}`,
    ]);
  });

  it('refusals: not my turn, already taken, not in the session, completed, not a draft, wrong server, Loot off, no itemId', async () => {
    const w = await world();
    const pick = (p: Person, itemId: unknown, session?: string) =>
      write(p.token, pathOf(w, 'pick', session), { body: { itemId } });
    const expectRefusal = (r: request.Response, status: number, code: string | undefined) => {
      expect([r.status, r.body.code]).toEqual([status, code]);
      expectValid('pick', r);
    };
    expectRefusal(await pick(w.rival, w.items[1]!.id), 409, 'not_your_turn');
    // An award someone else got, plus a skipped turn: position 2, rival's (round 2 runs backwards)
    await prisma.lootAssignment.create({ data: { itemId: w.items[4]!.id, userId: 'someone', username: 'S' } });
    await prisma.lootSession.update({ where: { id: w.draft.id }, data: { skipCount: 1 } });
    expectRefusal(await pick(w.taker, w.items[1]!.id), 409, 'not_your_turn');
    await prisma.lootSession.update({ where: { id: w.draft.id }, data: { skipCount: 2 } }); // position 3: taker
    expectRefusal(await pick(w.taker, w.items[4]!.id), 409, 'already_taken');
    expectRefusal(await pick(w.taker, w.soloItem.id), 404, 'gone'); // another session's item
    expectRefusal(await pick(w.taker, 'no-such-item'), 404, 'gone');
    expectRefusal(await pick(w.taker, undefined), 400, 'bad_request');
    expectRefusal(await pick(w.taker, w.items[1]!.id, 'no-such-session'), 404, 'gone');
    // Completed
    await prisma.lootSession.update({ where: { id: w.draft.id }, data: { status: 'COMPLETED' } });
    expectRefusal(await pick(w.taker, w.items[1]!.id), 409, 'not_your_turn');
    // Not a snake draft
    await prisma.lootSession.update({ where: { id: w.draft.id }, data: { status: 'OPEN', method: 'RANDOM_ROLL' } });
    expectRefusal(await pick(w.taker, w.items[1]!.id), 409, 'not_your_turn');
    // A session of another server than the path's
    await prisma.lootSession.update({
      where: { id: w.draft.id },
      data: { method: 'SNAKE_DRAFT', guildId: w.O.guildId },
    });
    expectRefusal(await pick(w.taker, w.items[1]!.id), 404, 'gone');
    await prisma.lootSession.update({ where: { id: w.draft.id }, data: { guildId: w.H.guildId } });
    // Loot off
    await prisma.guildSettings.update({ where: { guildId: w.H.id }, data: { lootEnabled: false } });
    expectRefusal(await pick(w.taker, w.items[1]!.id), 404, undefined);

    expect(await prisma.lootAssignment.count({ where: { userId: w.taker.id } })).toBe(0);
    expect((await rows()).map((r) => r.result)).toEqual([
      'not_your_turn',
      'not_your_turn',
      'already_taken',
      'gone',
      'gone',
      'bad_request',
      'gone',
      'not_your_turn',
      'not_your_turn',
      'gone',
      'refused',
    ]);
  });

  it('two picks at once on my turn: exactly one lands', async () => {
    const w = await world();
    await prisma.lootDraftQueue.deleteMany(); // no auto-pick, so the turn stays with rival after one pick
    const [a, b] = await Promise.all([
      write(w.taker.token, pathOf(w, 'pick'), { body: { itemId: w.items[0]!.id } }),
      write(w.taker.token, pathOf(w, 'pick'), { body: { itemId: w.items[1]!.id } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    expect(refused.body.code).toBe('not_your_turn');
    expectValid('pick', a);
    expectValid('pick', b);
    expect(await prisma.lootAssignment.count({ where: { userId: w.taker.id } })).toBe(1);
    expect((await rows()).map((r) => r.result).sort()).toEqual(['not_your_turn', 'ok']);
  });

  it('two people at once on the same item: only the one whose turn it is gets it', async () => {
    const w = await world();
    const [a, b] = await Promise.all([
      write(w.taker.token, pathOf(w, 'pick'), { body: { itemId: w.items[1]!.id } }),
      write(w.rival.token, pathOf(w, 'pick'), { body: { itemId: w.items[1]!.id } }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(409);
    expect(await prisma.lootAssignment.findMany({ where: { itemId: w.items[1]!.id } })).toHaveLength(1);
  });
});

// ── events:write: logged, answers unchanged ──────────────────────────────────

describe('events:write sign-up routes', () => {
  it('answer as before (no key, no limit, no code added) and each call writes one row', async () => {
    const w = await world();
    const ev = await createEvent(w.H.guildId, w.poster.id, {
      startTime: new Date(Date.now() + 2 * 3600_000),
      status: 'ACTIVE',
      roles: '[{"id":"p","name":"Pilot","count":1}]',
    });
    const path = (what: string) => `/api/desktop/guilds/${w.H.guildId}/events/${ev.id}/${what}`;
    const sent: request.Response[] = [];
    sent.push(await request(app).put(path('rsvp')).set(auth(w.taker.token)).send({ role: 'p' }));
    sent.push(await request(app).put(path('rsvp')).set(auth(w.rival.token)).send({ role: 'p' }));
    sent.push(await request(app).put(path('waitlist')).set(auth(w.rival.token)).send({ role: 'p' }));
    sent.push(await request(app).delete(path('waitlist')).set(auth(w.rival.token)));
    sent.push(await request(app).delete(path('rsvp')).set(auth(w.taker.token)));
    sent.push(await request(app).put(path('rsvp')).set(auth(w.plain.token)).send({ role: 'p' }));
    expect(sent.map((r) => r.status)).toEqual([200, 409, 200, 200, 200, 403]);
    for (const r of sent) expect(r.body.code).toBeUndefined();
    expect(sent[1]!.body.error).toMatch(/filled up/);

    // The website's own route answers the same way for the same request
    const web = await w.rival.agent.put(`/api/guilds/${w.H.guildId}/events/${ev.id}/rsvp`).send({ role: 'p' });
    expect(web.status).toBe(200);
    await w.rival.agent.delete(`/api/guilds/${w.H.guildId}/events/${ev.id}/rsvp`).expect(200);

    expect(
      (await rows()).map((r) => [r.action, r.result, r.httpStatus, r.targetType, r.targetId, r.idempotencyKey]),
    ).toEqual([
      ['event.rsvp.put', 'ok', 200, 'event', ev.id, null],
      ['event.rsvp.put', 'refused', 409, 'event', ev.id, null],
      ['event.waitlist.put', 'ok', 200, 'event', ev.id, null],
      ['event.waitlist.delete', 'ok', 200, 'event', ev.id, null],
      ['event.rsvp.delete', 'ok', 200, 'event', ev.id, null],
      ['event.rsvp.put', 'refused', 403, 'event', ev.id, null],
    ]);

    // Events off: the same 404 as before, logged
    await prisma.guildSettings.update({ where: { guildId: w.H.id }, data: { eventBotEnabled: false } });
    const off = await request(app).put(path('rsvp')).set(auth(w.taker.token)).send({ role: 'p' });
    expect(off.status).toBe(404);
    expect(off.body).toEqual({ success: false, error: 'Events are off in that server' });
    expect(await prisma.desktopActionLog.count()).toBe(7);
  });

  it('do not count towards the writes rate limit', async () => {
    const w = await world();
    const ev = await createEvent(w.H.guildId, w.poster.id, {
      startTime: new Date(Date.now() + 2 * 3600_000),
      status: 'ACTIVE',
    });
    const path = `/api/desktop/guilds/${w.H.guildId}/events/${ev.id}/rsvp`;
    for (let i = 0; i < DESKTOP_WRITES_PER_MINUTE + 2; i++) {
      await request(app).put(path).set(auth(w.taker.token)).send({ role: null }).expect(200);
    }
    // A full minute of sign-ups, then a job: not limited
    expect((await write(w.taker.token, pathOf(w, 'take'))).status).toBe(200);
    for (let i = 1; i < DESKTOP_WRITES_PER_MINUTE; i++) await write(w.taker.token, pathOf(w, 'leave'));
    expect((await write(w.taker.token, pathOf(w, 'leave'))).status).toBe(429);
  });

  it('are not rate limited and work with DESKTOP_WRITES off', async () => {
    const w = await world();
    delete process.env['DESKTOP_WRITES'];
    const ev = await createEvent(w.H.guildId, w.poster.id, {
      startTime: new Date(Date.now() + 2 * 3600_000),
      status: 'ACTIVE',
    });
    const path = `/api/desktop/guilds/${w.H.guildId}/events/${ev.id}/rsvp`;
    for (let i = 0; i < DESKTOP_WRITES_PER_MINUTE + 2; i++) {
      await request(app).put(path).set(auth(w.taker.token)).send({ role: null }).expect(200);
    }
    expect(await prisma.desktopActionLog.count({ where: { result: 'ok' } })).toBe(DESKTOP_WRITES_PER_MINUTE + 2);
  });
});

// ── The Desktop apps page ─────────────────────────────────────────────────────

describe('GET /api/me/desktop-actions', () => {
  it('lists my last 20 actions, newest first, with the device name; never anyone else’s', async () => {
    const w = await world();
    await write(w.taker.token, pathOf(w, 'take')).expect(200);
    await write(w.taker.token, pathOf(w, 'take')).expect(409);
    await write(w.rival.token, pathOf(w, 'leave')).expect(409);
    const mine = (await w.taker.agent.get('/api/me/desktop-actions').expect(200)).body.data as DesktopActionDto[];
    expect(mine.map((a) => [a.action, a.result, a.httpStatus, a.device])).toEqual([
      ['job.take', 'already_taken', 409, 'Gaming PC'],
      ['job.take', 'ok', 200, 'Gaming PC'],
    ]);
    // A signed-out device keeps its name; a removed one shows as null
    await w.taker.agent
      .delete(
        `/api/me/devices/${(await prisma.desktopToken.findFirstOrThrow({ where: { userId: w.taker.user.id } })).id}`,
      )
      .expect(200);
    expect((await w.taker.agent.get('/api/me/desktop-actions').expect(200)).body.data[0].device).toBe('Gaming PC');
    await prisma.desktopToken.deleteMany({ where: { userId: w.taker.user.id } });
    expect((await w.taker.agent.get('/api/me/desktop-actions').expect(200)).body.data[0].device).toBeNull();

    for (let i = 0; i < 25; i++)
      await prisma.desktopActionLog.create({
        data: {
          discordId: w.taker.id,
          tokenId: 'x',
          action: 'job.leave',
          targetType: 'job',
          targetId: String(i),
          guildId: w.H.guildId,
          result: 'not_on_crew',
          httpStatus: 409,
          ref: 'R',
        },
      });
    expect((await w.taker.agent.get('/api/me/desktop-actions').expect(200)).body.data).toHaveLength(20);
    await request(app).get('/api/me/desktop-actions').expect(401);
  });
});
