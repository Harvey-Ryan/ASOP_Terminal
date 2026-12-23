// v1.66.0: desktop apps (Smart Citizen) signing in with a device code, syncing
// owned blueprints, reading a server's blueprint owners, and overlay alerts.
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { useBlueprintUuidsForTests } from '../lib/ownedBlueprints.js';
import { sha256 } from '../lib/desktopAuth.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();

afterEach(() => {
  vi.unstubAllGlobals();
  resetDiscordRest();
  resetUserGuilds();
  useBlueprintUuidsForTests(null);
});

let n = 0;
async function person(name = 'Pilot') {
  const user = await createUser({
    discordId: String(200000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
    globalName: `${name} ${n}`,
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
  return { user, agent, id: user.discordId };
}

/** Signs a person's desktop app in through the real device-code flow and returns its token. */
async function linkDevice(p: Awaited<ReturnType<typeof person>>, label = 'Gaming PC') {
  const start = (await request(app).post('/api/desktop/device/start').send({ label, appVersion: '3.1.0' }).expect(200))
    .body.data;
  await p.agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  const tok = (await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200))
    .body.data;
  return tok.token as string;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Fake Discord: who is in which server with which roles (and, optionally, their nickname and global name). */
function fakeDiscord(
  servers: Record<string, { members: Record<string, string[]> }>,
  opts: {
    busy?: boolean;
    profiles?: Record<string, { nick?: string | null; global_name?: string | null }>;
    /** Holds single-member lookups until resolved, to prove a route doesn't wait for them. */
    memberGate?: Promise<void>;
  } = {},
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.includes('/users/@me/guilds')) {
        const h = new Headers(init?.headers).get('authorization') ?? '';
        const me = h.replace(/^Bearer t-/, '');
        return json(
          Object.entries(servers)
            .filter(([, s]) => me in s.members)
            .map(([id]) => ({ id, name: 'Server', icon: null, owner: false, permissions: '0' })),
        );
      }
      if (opts.busy) return new Response('{}', { status: 500 });
      const one = /\/guilds\/([^/]+)\/members\/([^/?]+)$/.exec(u);
      if (one) {
        if (opts.memberGate) await opts.memberGate;
        const roles = servers[one[1]!]?.members[one[2]!];
        const p = opts.profiles?.[one[2]!];
        return roles
          ? json({
              user: { id: one[2], username: 'x', global_name: p?.global_name ?? null },
              nick: p?.nick ?? null,
              roles,
            })
          : new Response('{}', { status: 404 });
      }
      const list = /\/guilds\/([^/]+)\/members\?/.exec(u);
      if (list)
        return json(
          Object.entries(servers[list[1]!]?.members ?? {}).map(([id, roles]) => ({
            user: { id, username: `user${id.slice(-3)}`, global_name: null },
            nick: null,
            roles,
          })),
        );
      return new Response('{}', { status: 404 });
    }),
  );
}

const change = (name: string, owned: boolean, changedAt: string, source = 'LOG') => ({
  name,
  owned,
  changedAt,
  source,
  channel: 'LIVE',
});

describe('device sign-in', () => {
  it('pending until approved, the token is handed over once, and it never sets a cookie', async () => {
    const p = await person();
    const start = await request(app)
      .post('/api/desktop/device/start')
      .send({ label: 'Rig\u0007', appVersion: '3.1.0' });
    expect(start.status).toBe(200);
    expect(start.headers['set-cookie']).toBeUndefined();
    const { deviceCode, userCode, verifyUrl } = start.body.data;
    expect(userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(verifyUrl).toContain('/dashboard/link?code=');

    await request(app).post('/api/desktop/device/token').send({ deviceCode }).expect(428);
    // The website shows what is asking (typed in any case, without the dash).
    const pending = await p.agent.get(`/api/me/devices/pending/${userCode.replace('-', '').toLowerCase()}`).expect(200);
    expect(pending.body.data).toMatchObject({ label: 'Rig', appVersion: '3.1.0' });
    await request(app).post('/api/me/devices/approve').send({ userCode, approve: true }).expect(401); // not signed in
    await p.agent.post('/api/me/devices/approve').send({ userCode, approve: true }).expect(200);
    await p.agent.post('/api/me/devices/approve').send({ userCode, approve: true }).expect(404); // already answered

    const tok = await request(app).post('/api/desktop/device/token').send({ deviceCode }).expect(200);
    expect(tok.headers['set-cookie']).toBeUndefined();
    expect(tok.body.data).toMatchObject({
      discordId: p.id,
      scopes: [
        'blueprints:read',
        'blueprints:write',
        'alerts:read',
        'events:read',
        'events:write',
        'loot:read',
        'presence:read',
        'presence:write',
        'market:read',
        'jobs:read',
        'jobs:write',
        'loot:write',
        'web:link',
        'roles:read',
        'help:read',
        'help:write',
        'party:read',
        'party:write',
        'models:read',
        'models:write',
      ],
    });
    const token = tok.body.data.token as string;
    // Only the hash is stored.
    const row = await prisma.desktopToken.findFirstOrThrow({ where: { userId: p.user.id } });
    expect(row.tokenHash).toBe(sha256(token));
    expect(JSON.stringify(row)).not.toContain(token);
    // Handed over once.
    await request(app).post('/api/desktop/device/token').send({ deviceCode }).expect(410);

    fakeDiscord({}); // in no ASOP server: `access` is empty (v1.69.0)
    const me = await request(app).get('/api/desktop/me').set(auth(token)).expect(200);
    expect(me.body.data).toMatchObject({ discordId: p.id, access: [] });
    expect(me.headers['set-cookie']).toBeUndefined();
  });

  it('a refused or expired code gives no token', async () => {
    const p = await person();
    const a = (await request(app).post('/api/desktop/device/start').send({}).expect(200)).body.data;
    await p.agent.post('/api/me/devices/approve').send({ userCode: a.userCode, approve: false }).expect(200);
    await request(app).post('/api/desktop/device/token').send({ deviceCode: a.deviceCode }).expect(403);

    const b = (await request(app).post('/api/desktop/device/start').send({}).expect(200)).body.data;
    await prisma.deviceAuthRequest.update({
      where: { userCode: b.userCode },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    await p.agent.get(`/api/me/devices/pending/${b.userCode}`).expect(404);
    await request(app).post('/api/desktop/device/token').send({ deviceCode: b.deviceCode }).expect(410);
    await request(app).post('/api/desktop/device/token').send({ deviceCode: 'asopdc_nope' }).expect(410);
    expect(await prisma.desktopToken.count()).toBe(0);
  });

  it('a token works only on /api/desktop; signed out, revoked or idle it stops working', async () => {
    const p = await person();
    const token = await linkDevice(p);
    // Not a cookie: other routes don't know it.
    await request(app).get('/api/me/fleet').set(auth(token)).expect(401);
    await request(app).get('/api/me/data').set(auth(token)).expect(401);
    await request(app).get('/api/admin/overview').set(auth(token)).expect(401);
    await request(app).get('/api/desktop/me').set(auth('asopd_wrong')).expect(401);
    await request(app)
      .get('/api/desktop/me')
      .set(auth(token.replace('asopd_', 'Bearer ')))
      .expect(401);

    // Listed on the website, and signed out from there.
    const list = (await p.agent.get('/api/me/devices').expect(200)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ label: 'Gaming PC', appVersion: '3.1.0' });
    expect(JSON.stringify(list)).not.toContain('Hash');
    const other = await person();
    await other.agent.delete(`/api/me/devices/${list[0].id}`).expect(404); // not theirs
    await p.agent.delete(`/api/me/devices/${list[0].id}`).expect(200);
    await request(app).get('/api/desktop/me').set(auth(token)).expect(401);

    // Idle for 91 days.
    const t2 = await linkDevice(p, 'Laptop');
    await prisma.desktopToken.updateMany({
      where: { tokenHash: sha256(t2) },
      data: { lastUsedAt: new Date(Date.now() - 91 * 86_400_000) },
    });
    await request(app).get('/api/desktop/me').set(auth(t2)).expect(401);

    // The app's own sign-out.
    const t3 = await linkDevice(p, 'Desk');
    await request(app).post('/api/desktop/sign-out').set(auth(t3)).expect(200);
    await request(app).get('/api/desktop/me').set(auth(t3)).expect(401);
  });

  it('a token without a scope is refused that action', async () => {
    const p = await person();
    const token = 'asopd_' + crypto.randomBytes(32).toString('base64url');
    await prisma.desktopToken.create({
      data: { userId: p.user.id, tokenHash: sha256(token), scopes: '["alerts:read"]', label: 'Overlay only' },
    });
    await request(app).get('/api/desktop/alerts').set(auth(token)).expect(200);
    await request(app)
      .put('/api/desktop/blueprints')
      .set(auth(token))
      .send({ batchId: crypto.randomUUID(), changes: [] })
      .expect(403);
    await request(app).get('/api/desktop/blueprints').set(auth(token)).expect(403);
  });

  it('unknown desktop paths answer JSON 404, not the website', async () => {
    const r = await request(app).get('/api/desktop/nothing-here').expect(404);
    expect(r.body).toMatchObject({ success: false });
  });
});

describe('owned blueprint sync', () => {
  it('a retried upload writes nothing and returns the same answer', async () => {
    const p = await person();
    const token = await linkDevice(p);
    const batchId = crypto.randomUUID();
    const body = { batchId, changes: [change('Defiance Helmet Tactical', true, '2026-11-20T17:15:41.684Z')] };
    const first = (await request(app).put('/api/desktop/blueprints').set(auth(token)).send(body).expect(200)).body.data;
    expect(first).toMatchObject({ applied: 1, stale: 0, unresolved: 1, rejected: [] });
    const before = await prisma.ownedBlueprint.findFirstOrThrow({ where: { discordId: p.id } });
    const again = (await request(app).put('/api/desktop/blueprints').set(auth(token)).send(body).expect(200)).body.data;
    expect(again).toEqual(first);
    const after = await prisma.ownedBlueprint.findFirstOrThrow({ where: { discordId: p.id } });
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it('newest change wins; a late older event is stale; a newer receipt re-adds; ties go to MANUAL', async () => {
    const p = await person();
    const token = await linkDevice(p);
    const put = async (...changes: ReturnType<typeof change>[]) =>
      (
        await request(app)
          .put('/api/desktop/blueprints')
          .set(auth(token))
          .send({ batchId: crypto.randomUUID(), changes })
          .expect(200)
      ).body.data;
    const owned = async () =>
      (await request(app).get('/api/desktop/blueprints').set(auth(token)).expect(200)).body.data[0].owned as boolean;

    await put(change('P4-AR Rifle', true, '2026-11-20T10:00:00Z'));
    expect(await put(change('P4-AR Rifle', false, '2026-11-20T10:05:00Z', 'MANUAL'))).toMatchObject({ applied: 1 });
    expect(await owned()).toBe(false);
    // The 10:00 log line uploaded late doesn't undo the 10:05 removal.
    expect(await put(change('P4-AR Rifle', true, '2026-11-20T10:00:00Z'))).toMatchObject({ applied: 0, stale: 1 });
    expect(await owned()).toBe(false);
    // Received again at 11:00: owned again.
    await put(change('p4-ar  rifle', true, '2026-11-20T11:00:00Z'));
    expect(await owned()).toBe(true);
    // Same moment: MANUAL beats LOG, whichever arrives first.
    await put(change('P4-AR Rifle', false, '2026-11-20T12:00:00Z', 'MANUAL'));
    expect(await put(change('P4-AR Rifle', true, '2026-11-20T12:00:00Z', 'LOG'))).toMatchObject({ stale: 1 });
    expect(await owned()).toBe(false);
    // Within one upload, order doesn't matter.
    await put(
      change('Arclight', false, '2026-11-21T09:00:00Z', 'MANUAL'),
      change('Arclight', true, '2026-11-21T08:00:00Z'),
    );
    const rows = (await request(app).get('/api/desktop/blueprints').set(auth(token)).expect(200)).body.data;
    expect(rows.find((r: { nameKey: string }) => r.nameKey === 'arclight').owned).toBe(false);
  });

  it('bad rows are refused one by one; times before blueprints existed or in the future are handled', async () => {
    const p = await person();
    const token = await linkDevice(p);
    const r = (
      await request(app)
        .put('/api/desktop/blueprints')
        .set(auth(token))
        .send({
          batchId: crypto.randomUUID(),
          changes: [
            change('Old', true, '2025-01-01T00:00:00Z'),
            { ...change('Ptu', true, '2026-11-20T00:00:00Z'), channel: 'PTU' },
            change('Local time', true, '2026-11-20T10:00:00'),
            change('Future', true, '2030-01-01T00:00:00Z'),
            'nonsense',
          ],
        })
        .expect(200)
    ).body.data;
    expect(r.rejected.map((x: { index: number }) => x.index)).toEqual([0, 1, 2, 4]);
    expect(r.applied).toBe(1);
    const row = await prisma.ownedBlueprint.findFirstOrThrow({ where: { discordId: p.id } });
    expect(row.changedAt.getTime()).toBeLessThanOrEqual(Date.now());
    await request(app).put('/api/desktop/blueprints').set(auth(token)).send({ batchId: 'x', changes: [] }).expect(400);
    await request(app)
      .put('/api/desktop/blueprints')
      .set(auth(token))
      .send({ batchId: crypto.randomUUID(), changes: Array(501).fill(change('A', true, '2026-11-20T00:00:00Z')) })
      .expect(413);
  });

  it('names are matched to game blueprints when the game data has them', async () => {
    const p = await person();
    const token = await linkDevice(p);
    useBlueprintUuidsForTests(new Map([['defiance helmet tactical', 'uuid-helmet']]));
    const r = (
      await request(app)
        .put('/api/desktop/blueprints')
        .set(auth(token))
        .send({
          batchId: crypto.randomUUID(),
          changes: [
            change('Defiance  Helmet Tactical', true, '2026-11-20T00:00:00Z'),
            change('Unknown Thing', true, '2026-11-20T00:00:00Z'),
          ],
        })
        .expect(200)
    ).body.data;
    expect(r).toMatchObject({ applied: 2, unresolved: 1 });
    const rows = await prisma.ownedBlueprint.findMany({ where: { discordId: p.id }, orderBy: { nameKey: 'asc' } });
    expect(rows.map((x) => x.blueprintUuid)).toEqual(['uuid-helmet', null]);
  });
});

describe("a server's blueprint owners (restricted roles)", () => {
  async function setup(settings: Record<string, unknown> = {}) {
    const guild = await createGuild();
    await createGuildSettings(guild.id, { viewerRoles: '["r-viewer"]', ...settings });
    const viewer = await person('Viewer');
    const member = await person('Member');
    const owner = await person('Owner');
    const hider = await person('Hider');
    const outsider = await person('Outsider');
    const tokens = {
      viewer: await linkDevice(viewer),
      member: await linkDevice(member),
      outsider: await linkDevice(outsider),
      owner: await linkDevice(owner),
      hider: await linkDevice(hider),
    };
    for (const t of [tokens.owner, tokens.hider])
      await request(app)
        .put('/api/desktop/blueprints')
        .set(auth(t))
        .send({ batchId: crypto.randomUUID(), changes: [change('Arclight', true, '2026-11-20T00:00:00Z')] })
        .expect(200);
    await hider.agent
      .put('/api/me/blueprint-sharing')
      .send({ hiddenGuildIds: [guild.guildId] })
      .expect(400); // test ids aren't snowflakes
    await prisma.blueprintSharing.create({
      data: { discordId: hider.id, hiddenGuildIds: JSON.stringify([guild.guildId]) },
    });
    const servers = {
      [guild.guildId]: {
        members: { [viewer.id]: ['r-viewer'], [member.id]: [], [owner.id]: [], [hider.id]: [] } as Record<
          string,
          string[]
        >,
      },
    };
    return { guild, viewer, member, owner, hider, outsider, tokens, servers };
  }
  const ask = (guildId: string, token: string) =>
    request(app).get(`/api/desktop/guilds/${guildId}/blueprints?name=arclight`).set(auth(token));

  it('a viewer sees owners, minus those who hid this server', async () => {
    const s = await setup();
    fakeDiscord(s.servers);
    const r = await ask(s.guild.guildId, s.tokens.viewer).expect(200);
    expect(r.body.data.owners.map((o: { discordId: string }) => o.discordId)).toEqual([s.owner.id]);
    expect(r.body.data.selfReported).toBe(true);
    const g = (await request(app).get('/api/desktop/guilds').set(auth(s.tokens.viewer)).expect(200)).body.data;
    expect(g).toEqual([
      { guildId: s.guild.guildId, name: 'Test Guild', canViewBlueprints: true, sharing: true, nickname: null },
    ]);
  });

  const guildsOf = async (token: string) =>
    (await request(app).get('/api/desktop/guilds').set(auth(token)).expect(200)).body.data as {
      guildId: string;
      nickname?: string | null;
    }[];

  it("the server list gives the person's server nickname", async () => {
    const s = await setup();
    fakeDiscord(s.servers, { profiles: { [s.viewer.id]: { nick: 'Ace of Spades', global_name: 'Global Ace' } } });
    expect(await guildsOf(s.tokens.viewer)).toEqual([expect.objectContaining({ nickname: 'Ace of Spades' })]);
  });

  it('without a server nickname, the server list falls back to the Discord global name', async () => {
    const s = await setup();
    fakeDiscord(s.servers, { profiles: { [s.viewer.id]: { nick: null, global_name: 'Global Ace' } } });
    expect(await guildsOf(s.tokens.viewer)).toEqual([expect.objectContaining({ nickname: 'Global Ace' })]);
  });

  it("an uncached nickname is null, the list doesn't wait for Discord, and the next request has it", async () => {
    // No viewer or creator roles set: the permission check never looks the member up,
    // so nothing is cached when the list is built.
    const guild = await createGuild();
    await createGuildSettings(guild.id);
    const p = await person('Fresh');
    const token = await linkDevice(p);
    let release!: () => void;
    const memberGate = new Promise<void>((r) => (release = r));
    fakeDiscord(
      { [guild.guildId]: { members: { [p.id]: [] } } },
      { profiles: { [p.id]: { nick: 'Night Owl' } }, memberGate },
    );
    // Discord's member lookup is held open: the answer comes back anyway, with null.
    const first = await guildsOf(token);
    expect(first).toEqual([expect.objectContaining({ guildId: guild.guildId, nickname: null })]);
    const memberCalls = () =>
      vi.mocked(globalThis.fetch).mock.calls.filter(([u]) => /\/guilds\/[^/]+\/members\/[^/?]+$/.test(String(u)))
        .length;
    await vi.waitFor(() => expect(memberCalls()).toBe(1)); // the background warm-up, one call
    release();
    await vi.waitFor(async () =>
      expect(await guildsOf(token)).toEqual([expect.objectContaining({ nickname: 'Night Owl' })]),
    );
    expect(memberCalls()).toBe(1); // served from the cache, no second Discord call
  });

  it('a member without a viewer role, or someone not in the server, is refused', async () => {
    const s = await setup();
    fakeDiscord(s.servers);
    await ask(s.guild.guildId, s.tokens.member).expect(403);
    await ask(s.guild.guildId, s.tokens.outsider).expect(403);
  });

  it('the Blueprints module switched off, or hidden by a platform admin, refuses everyone', async () => {
    const s = await setup({ blueprintsEnabled: false });
    fakeDiscord(s.servers);
    await ask(s.guild.guildId, s.tokens.viewer).expect(403);
    const t = await setup();
    await prisma.adminConfig.upsert({
      where: { id: 1 },
      create: { id: 1, hiddenModules: '["blueprintsEnabled"]' },
      update: { hiddenModules: '["blueprintsEnabled"]' },
    });
    fakeDiscord(t.servers);
    const { forgetHiddenModules } = await import('../lib/hiddenModules.js');
    forgetHiddenModules();
    await ask(t.guild.guildId, t.tokens.viewer).expect(403);
    await prisma.adminConfig.deleteMany();
    forgetHiddenModules();
  });

  it('a server that requires an RSI org refuses an unverified viewer', async () => {
    const s = await setup({ rsiOrgTag: 'TEST' });
    fakeDiscord(s.servers);
    await ask(s.guild.guildId, s.tokens.viewer).expect(403);
    await prisma.guildMember.create({ data: { userId: s.viewer.user.id, guildId: s.guild.id, rsiVerified: true } });
    await ask(s.guild.guildId, s.tokens.viewer).expect(200);
  });

  it("Discord unavailable answers 503 'try again', not 403", async () => {
    const s = await setup();
    fakeDiscord(s.servers, { busy: true });
    const r = await ask(s.guild.guildId, s.tokens.viewer);
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('5');
  });
});

describe('overlay alerts', () => {
  it('an event you said yes to, 15 minutes out; maybes and others get none; ack hides it everywhere', async () => {
    const guild = await createGuild();
    const yes = await person();
    const maybe = await person();
    const tYes = await linkDevice(yes);
    const tYes2 = await linkDevice(yes, 'Second PC');
    const tMaybe = await linkDevice(maybe);
    const ev = await createEvent(guild.guildId, 'host', { startTime: new Date(Date.now() + 10 * 60_000) });
    const far = await createEvent(guild.guildId, 'host', { startTime: new Date(Date.now() + 60 * 60_000) });
    await prisma.eventRsvp.createMany({
      data: [
        { eventId: ev.id, userId: yes.id, username: 'Yes' },
        { eventId: far.id, userId: yes.id, username: 'Yes' },
        { eventId: ev.id, userId: maybe.id, username: 'Maybe', tentative: true },
      ],
    });
    const alerts = (await request(app).get('/api/desktop/alerts').set(auth(tYes)).expect(200)).body.data;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'event.starting', guildId: guild.guildId });
    expect((await request(app).get('/api/desktop/alerts').set(auth(tMaybe)).expect(200)).body.data).toEqual([]);

    // A one-minute nudge keeps the same alert; a real reschedule makes a new one.
    const id = alerts[0].id as string;
    await prisma.event.update({ where: { id: ev.id }, data: { startTime: new Date(ev.startTime.getTime() + 30_000) } });
    const nudged = (await request(app).get('/api/desktop/alerts').set(auth(tYes)).expect(200)).body.data;
    const sameWindow =
      Math.floor(ev.startTime.getTime() / 120_000) === Math.floor((ev.startTime.getTime() + 30_000) / 120_000);
    if (sameWindow) expect(nudged[0].id).toBe(id);

    await request(app).post('/api/desktop/alerts/ack').set(auth(tYes)).send({ id: nudged[0].id }).expect(200);
    expect((await request(app).get('/api/desktop/alerts').set(auth(tYes2)).expect(200)).body.data).toEqual([]);
    await prisma.event.update({ where: { id: ev.id }, data: { startTime: new Date(Date.now() + 5 * 60_000) } });
    expect((await request(app).get('/api/desktop/alerts').set(auth(tYes2)).expect(200)).body.data).toHaveLength(1);
    await request(app).post('/api/desktop/alerts/ack').set(auth(tYes)).send({ id: 'not-an-alert' }).expect(400);
  });

  it('switched-off kinds are left out; trade requests only when switched on', async () => {
    const guild = await createGuild();
    const seller = await person();
    const token = await linkDevice(seller);
    const ev = await createEvent(guild.guildId, 'host', { startTime: new Date(Date.now() + 5 * 60_000) });
    await prisma.eventRsvp.create({ data: { eventId: ev.id, userId: seller.id, username: 'S' } });
    const entry = await prisma.inventoryEntry.create({
      data: {
        guildId: guild.guildId,
        userId: seller.id,
        username: 'S',
        itemType: 'ITEM',
        itemName: 'Arclight',
        quantity: 1,
        forSale: true,
      },
    });
    await prisma.trade.create({
      data: {
        inventoryEntryId: entry.id,
        listingSnapshot: {},
        buyerGuildId: guild.guildId,
        buyerId: 'buyer',
        buyerUsername: 'Buyer',
        quantityRequested: 1,
      },
    });
    const kinds = async () =>
      (
        (await request(app).get('/api/desktop/alerts').set(auth(token)).expect(200)).body.data as { kind: string }[]
      ).map((a) => a.kind);
    expect(await kinds()).toEqual(['event.starting']);
    await seller.agent
      .put('/api/me/overlay-prefs')
      .send({ overlayEventStarting: false, overlayTradeRequest: true })
      .expect(200);
    expect(await kinds()).toEqual(['trade.request']);
  });
});

describe('Your data', () => {
  it('lists devices without their keys and synced blueprints; delete removes them', async () => {
    const p = await person();
    const token = await linkDevice(p);
    await request(app)
      .put('/api/desktop/blueprints')
      .set(auth(token))
      .send({ batchId: crypto.randomUUID(), changes: [change('Arclight', true, '2026-11-20T00:00:00Z')] })
      .expect(200);
    await request(app).post('/api/desktop/alerts/ack').set(auth(token)).send({ id: 'loot.open:x:1' }).expect(200);
    const res = await p.agent.get('/api/me/data').expect(200);
    expect(res.text).not.toContain(token);
    expect(res.text).not.toContain(sha256(token));
    const data = JSON.parse(res.text).data ?? JSON.parse(res.text);
    expect(data.desktopApps.devices).toHaveLength(1);
    expect(data.desktopApps.ownedBlueprints[0]).toMatchObject({ displayName: 'Arclight', owned: true });
    expect(data.desktopApps.overlayAlertsDismissed).toHaveLength(1);

    await p.agent.post('/api/me/delete').send({ confirm: p.user.username }).expect(200);
    expect(await prisma.desktopToken.count()).toBe(0);
    expect(await prisma.ownedBlueprint.count()).toBe(0);
    expect(await prisma.overlayAlertAck.count()).toBe(0);
    expect(await prisma.blueprintSyncBatch.count()).toBe(0);
    await request(app).get('/api/desktop/me').set(auth(token)).expect(401);
  });
});
