// Overlay tabs (reads): GET /api/desktop/loot|trades|jobs and the website's
// GET /api/me/glance/loot|trades|jobs. Every live answer (both mounts, every
// tier, module off, missing scope, flag off) and every example in
// packages/shared/openapi/examples is validated against the contract
// (packages/shared/openapi/desktop-tabs.json); the two mounts answer
// byte-equal JSON; the website routes that answer the same questions
// (loot/my-picks, the trade badges, jobs view=mine) agree with the tabs.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import { PrismaClient } from '@prisma/client';
import type { DesktopJobsTabDto, DesktopLootTabDto, DesktopTradesTabDto, JobDto, MyPickDto } from '@dem/shared';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { resetDesktopAccessCache } from '../lib/desktopHome.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const DAY = 86_400_000;

// ── The contract ──────────────────────────────────────────────────────────────

const OPENAPI = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/shared/openapi');
const contract = JSON.parse(readFileSync(resolve(OPENAPI, 'desktop-tabs.json'), 'utf8')) as object;
// strict: false, because an OpenAPI document holds keywords JSON Schema doesn't know (and the
// contract has a few stray description fragments, reported separately).
const ajv = new Ajv2020({ strict: false, allErrors: true });
const addFormats = addFormatsImport as unknown as (a: Ajv2020) => void;
addFormats(ajv);
ajv.addSchema(contract, 'tabs');
const ptr = (p: string) => p.replace(/~/g, '~0').replace(/\//g, '~1');
const okSchema = (path: string) => `tabs#/paths/${ptr(path)}/get/responses/200/content/application~1json/schema`;
const SCHEMAS = {
  loot: okSchema('/desktop/loot'),
  trades: okSchema('/desktop/trades'),
  jobs: okSchema('/desktop/jobs'),
  events: okSchema('/desktop/events'),
  error: 'tabs#/components/schemas/ErrorEnvelope',
} as const;
function expectValid(kind: keyof typeof SCHEMAS, body: unknown) {
  const validate = ajv.getSchema(SCHEMAS[kind]);
  if (!validate) throw new Error(`no schema ${SCHEMAS[kind]}`);
  const ok = validate(body);
  expect(ok ? [] : validate.errors, `${kind} body matches desktop-tabs.json`).toEqual([]);
}

// ── People, servers and a fake Discord (as desktopHome.test.ts) ──────────────

let n = 0;
async function person(name: string) {
  const user = await createUser({
    discordId: String(500000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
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
  // managedGuildIds: null, so the website asks Discord who manages what, like the token does.
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: null });
  const approver = request.agent(app);
  await approver.post('/test/login').send({ userId: user.id, managedGuildIds: [] });
  const start = (await request(app).post('/api/desktop/device/start').send({ label: 'PC' }).expect(200)).body.data;
  await approver.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  const token = (
    await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200)
  ).body.data.token as string;
  return { user, agent, token, id: user.discordId, name };
}
type Person = Awaited<ReturnType<typeof person>>;

type Servers = Record<string, { members: Record<string, string[]>; managers?: string[] }>;
function fakeDiscord(servers: Servers) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.includes('/users/@me/guilds')) {
        const me = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer t-/, '');
        return json(
          Object.entries(servers)
            .filter(([, s]) => me in s.members)
            .map(([id, s]) => ({
              id,
              name: 'Server',
              icon: null,
              owner: false,
              permissions: s.managers?.includes(me) ? '32' : '0',
            })),
        );
      }
      const one = /\/guilds\/([^/]+)\/members\/([^/?]+)$/.exec(u);
      if (one) {
        const roles = servers[one[1]!]?.members[one[2]!];
        return roles ? json({ user: { id: one[2], username: 'x' }, roles }) : new Response('{}', { status: 404 });
      }
      return new Response('{}', { status: 404 });
    }),
  );
}

/**
 * H hosts everything (manager mgr, creator officer, viewer viewer, plain
 * member plain); A is H's ally (allyViewer). Stranger is in no ASOP server
 * (the outsider), but is in one draft's order and posts a GLOBAL job from O.
 */
async function world() {
  const H = await createGuild({ name: 'Host' });
  const A = await createGuild({ name: 'Ally' });
  const O = await createGuild({ name: 'Other' });
  await createGuildSettings(H.id, { viewerRoles: '["h-view"]', eventCreatorRoles: '["h-off"]', allianceTag: 'HST' });
  await createGuildSettings(A.id, { viewerRoles: '["a-view"]', allianceTag: 'ALY' });
  await createGuildSettings(O.id, {});
  await prisma.guildAlly.create({
    data: { guildAId: H.id, guildBId: A.id, status: 'ACCEPTED', requestedByGuildId: H.id },
  });

  const mgr = await person('Manager');
  const officer = await person('Officer');
  const viewer = await person('Viewer');
  const plain = await person('Plain');
  const allyViewer = await person('AllyViewer');
  const stranger = await person('Stranger');
  fakeDiscord({
    [H.guildId]: {
      members: { [mgr.id]: [], [officer.id]: ['h-off'], [viewer.id]: ['h-view'], [plain.id]: [] },
      managers: [mgr.id],
    },
    [A.guildId]: { members: { [allyViewer.id]: ['a-view'] } },
  });
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  // Loot: an event snake draft in H (viewer, plain, officer, stranger); viewer picked, plain is up.
  const op = await createEvent(H.guildId, mgr.id, {
    name: 'Host op',
    status: 'ENDED',
    startTime: ago(1),
    confirmedAttendees: JSON.stringify([viewer.id, officer.id]),
  });
  for (const p of [viewer, plain, officer])
    await prisma.eventRsvp.create({ data: { eventId: op.id, userId: p.id, username: p.name } });
  const draft = await prisma.lootSession.create({
    data: {
      eventId: op.id,
      guildId: H.guildId,
      method: 'SNAKE_DRAFT',
      draftStarted: true,
      draftOrder: JSON.stringify([viewer.id, plain.id, officer.id, stranger.id]),
    },
  });
  const items = [];
  for (const [i, name] of ['Rifle', 'Pistol', 'Armor', 'Visor'].entries())
    items.push(await prisma.lootItem.create({ data: { sessionId: draft.id, name, sortOrder: i, quantity: 1 } }));
  await prisma.lootAssignment.create({
    data: { itemId: items[0]!.id, userId: viewer.id, username: viewer.name, pickNumber: 0, assignedAt: ago(0.1) },
  });
  // A finished random roll last week in H, one award not delivered yet.
  const roll = await createEvent(H.guildId, mgr.id, { name: 'Roll op', status: 'ENDED', startTime: ago(3) });
  const rollSession = await prisma.lootSession.create({
    data: { eventId: roll.id, guildId: H.guildId, status: 'COMPLETED', completedAt: ago(2), createdAt: ago(3) },
  });
  const gold = await prisma.lootItem.create({ data: { sessionId: rollSession.id, name: 'Gold', quantity: 3 } });
  await prisma.lootAssignment.create({
    data: { itemId: gold.id, userId: officer.id, username: officer.name, rollValue: 77, assignedAt: ago(2) },
  });
  // A standalone draft in H that hasn't started (plain is in it).
  await prisma.lootSession.create({
    data: {
      guildId: H.guildId,
      name: 'Hangar clear-out',
      method: 'SNAKE_DRAFT',
      totalRounds: 3,
      draftOrder: JSON.stringify([officer.id, plain.id]),
    },
  });

  // Trades: plain sells in H; viewer and allyViewer ask; messages both ways.
  const entry = await prisma.inventoryEntry.create({
    data: {
      guildId: H.guildId,
      userId: plain.id,
      username: plain.name,
      itemType: 'COMMODITY',
      itemName: 'Quantanium',
      quantity: 30,
    },
  });
  const t1 = await prisma.trade.create({
    data: {
      inventoryEntryId: entry.id,
      listingSnapshot: {},
      buyerGuildId: H.guildId,
      buyerId: viewer.id,
      buyerUsername: viewer.name,
      quantityRequested: 6.5,
    },
  });
  await prisma.trade.create({
    data: {
      inventoryEntryId: entry.id,
      listingSnapshot: {},
      buyerGuildId: A.guildId,
      buyerId: allyViewer.id,
      buyerUsername: allyViewer.name,
      quantityRequested: 2,
      status: 'DECLINED',
    },
  });
  await prisma.trade.create({
    data: {
      inventoryEntryId: entry.id,
      listingSnapshot: {},
      buyerGuildId: H.guildId,
      buyerId: officer.id,
      buyerUsername: officer.name,
      quantityRequested: 1,
      status: 'ACCEPTED',
      updatedAt: ago(20),
    },
  });
  await prisma.tradeMessage.create({
    data: { tradeId: t1.id, senderId: viewer.id, senderUsername: 'Viewer', body: 'Hi' },
  });
  await prisma.tradeMessage.create({
    data: { tradeId: t1.id, senderId: viewer.id, senderUsername: 'Viewer', body: 'Still?' },
  });
  await prisma.tradeMessage.create({
    data: { tradeId: t1.id, senderId: plain.id, senderUsername: 'Plain', body: 'Yes' },
  });

  // Jobs: officer posts in H (viewer crews), an ALLIES job from A, a GLOBAL job from O, a full one.
  const in7 = new Date(Date.now() + 7 * DAY);
  const job = (guildId: string, poster: Person, extra: Record<string, unknown> = {}) =>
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
  const crewed = await job(H.guildId, officer, { title: 'Haul to Area18', slots: 3, reward: '60k aUEC' });
  await prisma.jobCrew.create({
    data: { jobId: crewed.id, userId: viewer.id, username: viewer.name, guildId: H.guildId },
  });
  await job(A.guildId, allyViewer, { title: 'Ally escort', kind: 'ESCORT', visibility: 'ALLIES' });
  await job(O.guildId, stranger, { title: 'Global salvage', kind: 'SALVAGE', visibility: 'GLOBAL' });
  const full = await job(H.guildId, mgr, { title: 'Full mining', kind: 'MINING', slots: 1 });
  await prisma.jobCrew.create({ data: { jobId: full.id, userId: plain.id, username: plain.name } });
  await job(H.guildId, officer, { title: 'Done last week', status: 'DONE', closedAt: ago(2) });

  return { H, A, O, mgr, officer, viewer, plain, allyViewer, stranger, draft };
}
type World = Awaited<ReturnType<typeof world>>;
const tiers = (w: World) =>
  [
    ['outsider', w.stranger],
    ['member', w.plain],
    ['viewer', w.viewer],
    ['creator', w.officer],
    ['manager', w.mgr],
  ] as const;

const AREAS = ['loot', 'trades', 'jobs'] as const;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const desktop = (p: Person, area: string) => request(app).get(`/api/desktop/${area}`).set(auth(p.token));
const glance = (p: Person, area: string) => p.agent.get(`/api/me/glance/${area}`);

beforeEach(() => {
  process.env['DESKTOP_TABS'] = 'on';
  // One clock for both mounts, so serverNow (and every "7 days") is the same.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date());
});
afterEach(() => {
  delete process.env['DESKTOP_TABS'];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetDiscordRest();
  resetUserGuilds();
  resetDesktopAccessCache();
});

async function both(p: Person, area: (typeof AREAS)[number]) {
  resetDesktopAccessCache();
  const d = await desktop(p, area).expect(200);
  resetDesktopAccessCache();
  const g = await glance(p, area).expect(200);
  expectValid(area, d.body);
  expectValid(area, g.body);
  expect(g.text, `${area}: both mounts answer the same bytes`).toBe(d.text);
  return d.body.data;
}

describe('every tier, both mounts', () => {
  it('answers valid, identical bodies', async () => {
    const w = await world();
    for (const [, p] of tiers(w)) for (const area of AREAS) await both(p, area);
  });

  it('Loot: drafts, wins, last op and delivery follow the website rule', async () => {
    const w = await world();
    const lootOf = async (p: Person) => (await both(p, 'loot')) as DesktopLootTabDto;

    const plain = await lootOf(w.plain);
    // Plain is a member, but the current picker: the event draft shows, with its items
    expect(plain.drafts.map((d) => [d.eventName, d.myTurn, d.picksBeforeMe, d.round, d.totalRounds])).toEqual([
      ['Host op', true, 0, 1, 2],
      ['Hangar clear-out', false, null, 1, 3],
    ]);
    expect(plain.drafts[0]!.itemsLeft.map((i) => i.name)).toEqual(['Pistol', 'Armor', 'Visor']);
    expect(plain.drafts[0]!.pickPath).toBe(`guilds/${w.H.guildId}/loot/sessions/${w.draft.id}/pick`);
    expect(plain.canSeeUndelivered).toBe(false);
    expect(plain.hiddenGuilds).toBe(1);

    const viewer = await lootOf(w.viewer);
    // Order V P O S S O P V, plain is up at position 1: six picks before the viewer's second pick
    expect(viewer.drafts.map((d) => [d.myTurn, d.picksBeforeMe])).toEqual([[false, 6]]);
    expect(viewer.wins.map((x) => [x.itemName, x.mine, x.delivered])).toEqual([['Rifle', true, null]]);
    expect(viewer.lastOp?.eventName).toBe('Host op');
    expect(viewer.lastOp?.rows.map((r) => [r.itemName, r.winner?.username ?? null, r.mine])).toEqual([
      ['Rifle', 'Viewer', true],
      ['Pistol', null, false],
      ['Armor', null, false],
      ['Visor', null, false],
    ]);
    expect(viewer.lastOp?.rows.every((r) => r.delivered === null)).toBe(true);
    expect(viewer.undelivered).toEqual([]);

    // Officer (creator) and manager hand loot out: delivery and the not-delivered list
    for (const p of [w.officer, w.mgr]) {
      const t = await lootOf(p);
      expect(t.canSeeUndelivered).toBe(true);
      // Oldest first
      expect(t.undelivered.map((u) => [u.itemName, u.winner.username])).toEqual([
        ['Gold', 'Officer'],
        ['Rifle', 'Viewer'],
      ]);
    }
    expect((await lootOf(w.officer)).wins.map((x) => [x.itemName, x.delivered])).toEqual([['Gold', false]]);

    // The outsider is in the draft order, but neither the picker nor a confirmed attendee
    const outsider = await lootOf(w.stranger);
    expect(outsider.drafts).toEqual([]);
    expect(outsider.lastOp).toBeNull();
  });

  it('Trades: buyer or seller only, pending and unread counts', async () => {
    const w = await world();
    const seller = (await both(w.plain, 'trades')) as DesktopTradesTabDto;
    // The accepted trade from 20 days ago is left out; PENDING first
    expect(seller.incoming.map((t) => [t.other.username, t.status, t.unread])).toEqual([
      ['Viewer', 'PENDING', 2],
      ['AllyViewer', 'DECLINED', 0],
    ]);
    expect(seller.incoming[0]!.lastMessageAt).not.toBeNull();
    expect([seller.pendingIncoming, seller.unreadTotal, seller.hiddenGuilds]).toEqual([1, 2, 0]);
    const buyer = (await both(w.viewer, 'trades')) as DesktopTradesTabDto;
    expect(buyer.outgoing.map((t) => [t.other.username, t.itemName, t.unread])).toEqual([['Plain', 'Quantanium', 1]]);
    expect(JSON.stringify(buyer)).not.toContain('Still?'); // message text is never sent
    const outsider = (await both(w.stranger, 'trades')) as DesktopTradesTabDto;
    expect([outsider.incoming, outsider.outgoing]).toEqual([[], []]);
  });

  it('Jobs: open jobs through my servers, my posts, my crews', async () => {
    const w = await world();
    const jobsOf = async (p: Person) => (await both(p, 'jobs')) as DesktopJobsTabDto;
    const viewer = await jobsOf(w.viewer);
    // H's own jobs it can take, the ally's ALLIES job, and the GLOBAL one; not the full one or one it crews
    expect(viewer.open.map((j) => [j.title, j.guildId === w.H.guildId, j.canTake]).sort()).toEqual(
      [
        ['Ally escort', true, true],
        ['Global salvage', true, true],
      ].sort(),
    );
    expect(viewer.crewing.map((j) => [j.title, j.mine, j.crew.length])).toEqual([['Haul to Area18', 'crew', 1]]);
    const officer = await jobsOf(w.officer);
    expect(officer.posted.map((j) => [j.title, j.status, j.mine])).toEqual([
      ['Haul to Area18', 'OPEN', 'poster'],
      ['Done last week', 'DONE', 'poster'],
    ]);
    // A member without a viewer role, and the outsider, see no job board
    for (const p of [w.plain, w.stranger]) {
      const t = await jobsOf(p);
      expect([t.open, t.posted, t.crewing]).toEqual([[], [], []]);
    }
    expect((await jobsOf(w.plain)).hiddenGuilds).toBe(1);
    // The ally's viewer sees H's jobs only where H allows it
    const ally = await jobsOf(w.allyViewer);
    expect(ally.open.map((j) => j.title).sort()).toEqual(['Global salvage']);
  });
});

describe('a module switched off', () => {
  it('hides that area and counts the server in hiddenGuilds', async () => {
    const w = await world();
    await prisma.guildSettings.update({
      where: { guildId: w.H.id },
      data: { lootEnabled: false, jobsEnabled: false, exchangeEnabled: false },
    });
    const loot = (await both(w.viewer, 'loot')) as DesktopLootTabDto;
    expect([loot.drafts, loot.wins, loot.lastOp, loot.hiddenGuilds]).toEqual([[], [], null, 1]);
    const jobs = (await both(w.viewer, 'jobs')) as DesktopJobsTabDto;
    expect([jobs.open, jobs.crewing, jobs.hiddenGuilds]).toEqual([[], [], 1]);
    // Trades have no module check on the website either
    expect(((await both(w.viewer, 'trades')) as DesktopTradesTabDto).outgoing).toHaveLength(1);
    resetDesktopAccessCache();
    const me = (await request(app).get('/api/desktop/me').set(auth(w.viewer.token)).expect(200)).body.data;
    expect(me.access[0].modules).toEqual({ events: true, loot: false, jobs: false, market: false });
  });
});

describe('refusals', () => {
  it('a token without the scope gets 403 missing_scope', async () => {
    const w = await world();
    await prisma.desktopToken.updateMany({
      where: { userId: w.viewer.user.id },
      data: { scopes: JSON.stringify(['events:read', 'presence:read']) },
    });
    for (const area of AREAS) {
      const res = await desktop(w.viewer, area).expect(403);
      expectValid('error', res.body);
      expect(res.body.code).toBe('missing_scope');
    }
  });

  it('flag off: 404 not_enabled on both mounts, even without signing in', async () => {
    const w = await world();
    delete process.env['DESKTOP_TABS'];
    for (const area of AREAS) {
      for (const res of [
        await desktop(w.viewer, area),
        await glance(w.viewer, area),
        await request(app).get(`/api/desktop/${area}`),
      ]) {
        expect(res.status).toBe(404);
        expectValid('error', res.body);
        expect(res.body.code).toBe('not_enabled');
      }
    }
  });

  it('signed out: the glance mount answers 401', async () => {
    for (const area of AREAS) await request(app).get(`/api/me/glance/${area}`).expect(401);
  });
});

describe('the website answers the same', () => {
  it('loot/my-picks: drafts on the tab match the snake part', async () => {
    const w = await world();
    for (const [, p] of tiers(w)) {
      const tab = (await both(p, 'loot')) as DesktopLootTabDto;
      const picks = (await p.agent.get('/api/guilds/loot/my-picks').expect(200)).body.data as MyPickDto[];
      const snake = picks.filter((x) => x.method === 'SNAKE_DRAFT');
      for (const d of tab.drafts) {
        const pick = snake.find((x) => x.sessionId === d.sessionId);
        expect(pick, `${p.name}: ${d.eventName} is in my-picks`).toBeDefined();
        expect([pick!.isMyTurn, pick!.itemCount, pick!.guildId, pick!.eventId]).toEqual([
          d.myTurn,
          d.itemsLeftCount,
          d.guildId,
          d.eventId,
        ]);
      }
    }
  });

  it('trade badges: pending-count and unread-count match the tab', async () => {
    const w = await world();
    for (const [, p] of tiers(w)) {
      const tab = (await both(p, 'trades')) as DesktopTradesTabDto;
      // Every trade in this world is in H (listings) or asked from H/A; add the servers up
      let pending = 0;
      let unread = 0;
      for (const g of [w.H, w.A, w.O]) {
        pending += (await p.agent.get(`/api/guilds/${g.guildId}/marketplace/trades/pending-count`).expect(200)).body
          .data.count;
        unread += (await p.agent.get(`/api/guilds/${g.guildId}/marketplace/trades/unread-count`).expect(200)).body.data
          .count;
      }
      expect([tab.pendingIncoming, tab.unreadTotal], p.name).toEqual([pending, unread]);
    }
  });

  it('jobs view=mine: posted and crewing rows match the website', async () => {
    const w = await world();
    for (const [, p] of tiers(w)) {
      const tab = (await both(p, 'jobs')) as DesktopJobsTabDto;
      const res = await p.agent.get(`/api/guilds/${w.H.guildId}/jobs?view=mine`);
      if (res.status !== 200) {
        expect([...tab.posted, ...tab.crewing], `${p.name} has no board in H`).toEqual([]);
        continue;
      }
      const web = res.body.data as JobDto[];
      for (const row of [...tab.posted, ...tab.crewing]) {
        const j = web.find((x) => x.id === row.id);
        expect(j, `${p.name}: ${row.title}`).toBeDefined();
        expect([row.title, row.kind, row.slots, row.status, row.poster.discordId, row.expiresAt]).toEqual([
          j!.title,
          j!.kind,
          j!.slots,
          j!.status,
          j!.posterId,
          j!.expiresAt,
        ]);
        expect(row.crew.map((c) => c.discordId)).toEqual(j!.crew.map((c) => c.userId));
      }
    }
  });
});

describe('the Events tab and the examples', () => {
  it('GET /api/desktop/events matches EventsTab', async () => {
    const w = await world();
    await createEvent(w.H.guildId, w.mgr.id, { name: 'Next op', startTime: new Date(Date.now() + 3600_000) });
    for (const [, p] of tiers(w)) {
      resetDesktopAccessCache();
      const res = await request(app).get('/api/desktop/events').set(auth(p.token)).expect(200);
      expectValid('events', res.body);
    }
  });

  it('every example in packages/shared/openapi/examples is valid', () => {
    for (const area of ['loot', 'trades', 'jobs', 'events'] as const) {
      const body = JSON.parse(readFileSync(resolve(OPENAPI, 'examples', `${area}.json`), 'utf8')) as unknown;
      expectValid(area, body);
    }
  });

  it('the validator does refuse a wrong body', () => {
    const body = JSON.parse(readFileSync(resolve(OPENAPI, 'examples', 'loot.json'), 'utf8'));
    delete body.data.drafts[0].pickPath;
    const validate = ajv.getSchema(SCHEMAS.loot)!;
    expect(validate(body)).toBe(false);
  });
});
