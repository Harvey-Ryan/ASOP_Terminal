// v1.74.0: help calls from the desktop app (docs/features/desktop/help-calls.md).
// Who sees a call (viewers in a server the caller is in, and anyone on their way),
// one open call per person, "on my way", the 30-minute timeout and cancel wiping
// the in-game name, game server and vitals, the limits, the switch and old tokens.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { DESKTOP_SCOPES, type DesktopHelpDto } from '@dem/shared';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { resetDesktopAccessCache } from '../lib/desktopHome.js';
import { resetHelpLimits } from '../lib/desktopHelp.js';
import { createUser, createGuild, createGuildSettings } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const MIN = 60_000;

beforeEach(() => {
  vi.stubEnv('DESKTOP_HELP', 'on');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetDiscordRest();
  resetUserGuilds();
  resetDesktopAccessCache();
  resetHelpLimits();
});

let n = 0;
async function person(name: string) {
  const user = await createUser({
    discordId: String(700000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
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
  return { user, agent, id: user.discordId, name };
}
type Person = Awaited<ReturnType<typeof person>>;

async function linkDevice(p: Person) {
  const start = (await request(app).post('/api/desktop/device/start').send({ label: 'PC' }).expect(200)).body.data;
  await p.agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  return (await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200)).body
    .data.token as string;
}
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Fake Discord: who is in which server with which roles (and display name), and who manages it. */
type Servers = Record<string, { members: Record<string, string[]>; managers?: string[] }>;
/** `busy`: servers whose member lookups and lists fail (Discord 500); `busyLists`: only their member lists; `busyRoles`: their role lists. */
type Busy = { busy?: string[]; busyLists?: string[]; busyRoles?: string[] };
function fakeDiscord(servers: Servers, names: Record<string, string> = {}, opts: Busy = {}) {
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
      const g = /\/guilds\/([^/]+)\/members/.exec(u)?.[1];
      if (g && opts.busy?.includes(g)) return new Response('{}', { status: 500 });
      if (g && opts.busyLists?.includes(g) && u.includes('/members?')) return new Response('{}', { status: 500 });
      const one = /\/guilds\/([^/]+)\/members\/([^/?]+)$/.exec(u);
      if (one) {
        const roles = servers[one[1]!]?.members[one[2]!];
        return roles ? json({ user: { id: one[2], username: 'x' }, roles }) : new Response('{}', { status: 404 });
      }
      const roleList = /\/guilds\/([^/]+)\/roles$/.exec(u);
      if (roleList) {
        if (opts.busyRoles?.includes(roleList[1]!)) return new Response('{}', { status: 500 });
        // Every role id used in the server, named after itself, plus @everyone (id = server id).
        const ids = [...new Set(Object.values(servers[roleList[1]!]?.members ?? {}).flat())];
        return json([
          { id: roleList[1], name: '@everyone', position: 0 },
          ...ids.map((id, i) => ({ id, name: `Role ${id}`, position: i + 1 })),
        ]);
      }
      const list = /\/guilds\/([^/]+)\/members\?/.exec(u);
      if (list)
        return json(
          Object.entries(servers[list[1]!]?.members ?? {}).map(([id, roles]) => ({
            user: { id, username: `user${id.slice(-3)}`, global_name: names[id] ?? null },
            nick: null,
            roles,
          })),
        );
      return new Response('{}', { status: 404 });
    }),
  );
}

/**
 * H: caller, helper (viewers), plain (no viewer role). O: other (a viewer there only).
 */
async function world() {
  const H = await createGuild({ name: 'Host' });
  const O = await createGuild({ name: 'Other' });
  await createGuildSettings(H.id, { viewerRoles: '["h-view"]', allianceTag: 'HST' });
  await createGuildSettings(O.id, { viewerRoles: '["o-view"]' });
  const caller = await person('Caller');
  const helper = await person('Helper');
  const plain = await person('Plain');
  const other = await person('Other');
  const servers: Servers = {
    [H.guildId]: { members: { [caller.id]: ['h-view'], [helper.id]: ['h-view'], [plain.id]: [] } },
    [O.guildId]: { members: { [other.id]: ['o-view'] } },
  };
  fakeDiscord(servers, Object.fromEntries([caller, helper, plain, other].map((p) => [p.id, p.name])));
  const tokens = {
    caller: await linkDevice(caller),
    helper: await linkDevice(helper),
    plain: await linkDevice(plain),
    other: await linkDevice(other),
  };
  return { H, O, caller, helper, plain, other, tokens };
}

const list = async (token: string) =>
  (await request(app).get('/api/desktop/help').set(auth(token)).expect(200)).body.data as DesktopHelpDto;
const open = (token: string, body: object = {}) => request(app).post('/api/desktop/help').set(auth(token)).send(body);

describe('help calls', () => {
  it('are off unless DESKTOP_HELP=on, before any sign-in check', async () => {
    vi.stubEnv('DESKTOP_HELP', '');
    const res = await request(app).get('/api/desktop/help').expect(404);
    expect(res.body.code).toBe('not_enabled');
    await request(app).post('/api/desktop/help').send({}).expect(404);
  });

  it('a call reaches viewers in a server the caller is in, with its live details', async () => {
    const w = await world();
    const res = await open(w.tokens.caller, {
      kind: 'MEDIC',
      system: 'stanton',
      place: 'Daymar <script>',
      ship: 'Cutlass Black',
      seenMinutes: 2,
      handle: 'Caller_RSI',
      shard: 'pub_use1b_7',
      vitals: { health: 41.6, oxygen: 12, fuel: 140, money: 5000 },
    }).expect(200);
    expect(res.body.data).toMatchObject({ again: false, call: { mine: true, kind: 'medic', system: 'Stanton' } });
    expect(res.body.data.call.place).toBe('Daymar script');
    expect(res.body.data.call.vitals).toEqual({ health: 42, oxygen: 12 }); // fuel out of range, money never kept

    const seen = await list(w.tokens.helper);
    expect(seen.calls).toHaveLength(1);
    expect(seen.calls[0]).toMatchObject({
      username: 'Caller',
      handle: 'Caller_RSI',
      shard: 'pub_use1b_7',
      vitals: { health: 42, oxygen: 12 },
      guildTags: ['HST'],
      mine: false,
      imOnIt: false,
      closedAt: null,
    });
    expect(seen.mine).toBeNull();
    expect((await list(w.tokens.caller)).mine).toMatchObject({ kind: 'medic' });
    // No viewer role there, or not in any server the caller is in: nothing.
    expect((await list(w.tokens.plain)).calls).toEqual([]);
    expect((await list(w.tokens.plain)).hiddenGuilds).toBe(1);
    expect((await list(w.tokens.other)).calls).toEqual([]);
  });

  it('one open call per person: a second press updates it, a new call waits 30 s', async () => {
    const w = await world();
    const first = (await open(w.tokens.caller, { place: 'Daymar', system: 'Stanton' }).expect(200)).body.data;
    const again = (await open(w.tokens.caller, { place: 'Yela', system: 'Stanton', kind: 'fuel' }).expect(200)).body
      .data;
    expect(again).toMatchObject({ again: true, call: { id: first.call.id, place: 'Yela', kind: 'fuel' } });
    expect(await prisma.helpCall.count({ where: { discordId: w.caller.id } })).toBe(1);

    await request(app).delete('/api/desktop/help').set(auth(w.tokens.caller)).expect(200);
    const res = await open(w.tokens.caller).expect(429);
    expect(res.body.code).toBe('rate_limited');
  });

  it('"on my way" is for calls you can see, never your own, and shows to the caller', async () => {
    const w = await world();
    const id = (await open(w.tokens.caller, { kind: 'backup' }).expect(200)).body.data.call.id as string;
    const onit = (t: string, callId = id) => request(app).post(`/api/desktop/help/${callId}/onit`).set(auth(t));

    expect((await onit(w.tokens.caller).expect(400)).body.code).toBe('bad_request');
    expect((await onit(w.tokens.other).expect(404)).body.code).toBe('gone');
    expect((await onit(w.tokens.plain).expect(404)).body.code).toBe('gone');
    expect((await onit(w.tokens.helper, 'missing').expect(404)).body.code).toBe('gone');
    const r = (await onit(w.tokens.helper).expect(200)).body.data;
    expect(r).toMatchObject({ imOnIt: true, onIt: [{ discordId: w.helper.id, username: 'Helper' }] });
    await onit(w.tokens.helper).expect(200); // twice is once
    expect(await prisma.helpOnIt.count()).toBe(1);

    const mine = (await list(w.tokens.caller)).mine!;
    expect(mine.onIt.map((o) => o.username)).toEqual(['Helper']);
    // Someone on their way keeps seeing the call even after leaving the caller's servers.
    resetDesktopAccessCache();
    resetDiscordRest();
    fakeDiscord({ [w.H.guildId]: { members: { [w.caller.id]: ['h-view'] } } });
    expect((await list(w.tokens.helper)).calls.map((c) => c.id)).toEqual([id]);
  });

  it('closes by itself after 30 minutes, wiping the in-game name, game server and vitals', async () => {
    const w = await world();
    const id = (
      await open(w.tokens.caller, { handle: 'Caller_RSI', shard: 'pub_x1', vitals: { health: 50 } }).expect(200)
    ).body.data.call.id as string;
    await prisma.helpCall.update({ where: { id }, data: { openedAt: new Date(Date.now() - 31 * MIN) } });

    const seen = await list(w.tokens.helper);
    expect(seen.calls[0]).toMatchObject({ id, closedWhy: 'timeout', handle: null, shard: null, vitals: null });
    expect((await list(w.tokens.caller)).mine).toBeNull();
    const row = await prisma.helpCall.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ closedWhy: 'timeout', handle: null, shard: null, vitals: null, vitalsAt: null });
    // Updates after it closed find no call; "on my way" says it closed.
    const patch = await request(app)
      .patch('/api/desktop/help')
      .set(auth(w.tokens.caller))
      .send({ vitals: { health: 9 } });
    expect(patch.body.data.call).toBeNull();
    await request(app).post(`/api/desktop/help/${id}/onit`).set(auth(w.tokens.helper)).expect(409);

    // Closed calls drop off the list 15 minutes after closing.
    await prisma.helpCall.update({ where: { id }, data: { closedAt: new Date(Date.now() - 16 * MIN) } });
    expect((await list(w.tokens.helper)).calls).toEqual([]);
  });

  it('cancel closes the call and wipes what only an open call keeps', async () => {
    const w = await world();
    await open(w.tokens.caller, { handle: 'Caller_RSI', shard: 'pub_x1', vitals: { oxygen: 5 } }).expect(200);
    const res = await request(app).delete('/api/desktop/help').set(auth(w.tokens.caller)).expect(200);
    expect(res.body.data).toEqual({ cancelled: true });
    const row = await prisma.helpCall.findFirstOrThrow({ where: { discordId: w.caller.id } });
    expect(row).toMatchObject({ closedWhy: 'cancelled', handle: null, shard: null, vitals: null });
    expect((await list(w.tokens.helper)).calls[0]).toMatchObject({ closedWhy: 'cancelled', handle: null });
    expect((await request(app).delete('/api/desktop/help').set(auth(w.tokens.caller))).body.data).toEqual({
      cancelled: false,
    });
  });

  it('live updates change only what was sent; vitals and the game server are kept as numbers and ids', async () => {
    const w = await world();
    await open(w.tokens.caller, { system: 'Pyro', place: 'Ruin Station', handle: 'Caller_RSI' }).expect(200);
    const res = await request(app)
      .patch('/api/desktop/help')
      .set(auth(w.tokens.caller))
      .send({ vitals: { health: 30, fuel: 2 }, shard: 'not an address 10.0.0.1' })
      .expect(200);
    expect(res.body.data.call).toMatchObject({
      system: 'Pyro',
      place: 'Ruin Station',
      handle: 'Caller_RSI',
      vitals: { health: 30, fuel: 2 },
      shard: null,
    });
    await request(app).patch('/api/desktop/help').set(auth(w.tokens.caller)).send([1]).expect(400);
    // Nobody with no open call gets one from a PATCH.
    const none = await request(app).patch('/api/desktop/help').set(auth(w.tokens.helper)).send({ kind: 'medic' });
    expect(none.body.data.call).toBeNull();
    expect(await prisma.helpCall.count({ where: { discordId: w.helper.id } })).toBe(0);
  });

  it('tokens from before help calls are asked to sign in again', async () => {
    const w = await world();
    await prisma.desktopToken.updateMany({
      where: { userId: w.caller.user.id },
      data: { scopes: JSON.stringify(DESKTOP_SCOPES.filter((s) => !s.startsWith('help:'))) },
    });
    for (const r of [
      await request(app).get('/api/desktop/help').set(auth(w.tokens.caller)),
      await open(w.tokens.caller),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('missing_scope');
    }
  });
});
