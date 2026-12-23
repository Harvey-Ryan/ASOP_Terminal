// v1.69.0: the desktop app's Home panels. `/me` access tiers, recent loot rolls
// (who sees which rows, and who sees whether they were delivered), and the
// opt-in "in game" presence (sharing, the 180 s rule, viewer-only, debounce).
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { DESKTOP_SCOPES } from '@dem/shared';
import type {
  DesktopLootRecentDto,
  DesktopPresenceDto,
  DesktopAccessDto,
  DesktopRolesDto,
  DesktopOrgNoticesDto,
} from '@dem/shared';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { sha256 } from '../lib/desktopAuth.js';
import { resetDesktopAccessCache } from '../lib/desktopHome.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const DAY = 86_400_000;

afterEach(() => {
  vi.unstubAllGlobals();
  resetDiscordRest();
  resetUserGuilds();
  resetDesktopAccessCache();
});

let n = 0;
async function person(name: string) {
  const user = await createUser({
    discordId: String(400000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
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
 * H hosts (viewer h-view, creator h-off, tag HST); A is an ally H shares an
 * event with (viewer a-view, creator a-off); L has Loot off; N has no viewer
 * or creator roles at all.
 */
async function world(busy: Busy = {}) {
  const H = await createGuild({ name: 'Host' });
  const A = await createGuild({ name: 'Ally' });
  const L = await createGuild({ name: 'Loot off' });
  const N = await createGuild({ name: 'No roles' });
  await createGuildSettings(H.id, { viewerRoles: '["h-view"]', eventCreatorRoles: '["h-off"]', allianceTag: 'HST' });
  await createGuildSettings(A.id, { viewerRoles: '["a-view"]', eventCreatorRoles: '["a-off"]', allianceTag: 'ALY' });
  await createGuildSettings(L.id, { viewerRoles: '["l-view"]', lootEnabled: false });
  await createGuildSettings(N.id, {});

  const mgr = await person('Manager');
  const officer = await person('Officer');
  const viewer = await person('Viewer');
  const plain = await person('Plain');
  const ally = await person('Ally');
  const allyOfficer = await person('AllyOfficer');
  const both = await person('Both');
  const stranger = await person('Stranger');
  const servers: Servers = {
    [H.guildId]: {
      members: {
        [mgr.id]: [],
        [officer.id]: ['h-off'],
        [viewer.id]: ['h-view'],
        [plain.id]: [],
        [both.id]: ['h-view'],
      },
      managers: [mgr.id],
    },
    [A.guildId]: { members: { [ally.id]: ['a-view'], [allyOfficer.id]: ['a-off'] } },
    [L.guildId]: { members: { [both.id]: ['l-view'] } },
    [N.guildId]: { members: { [stranger.id]: [] } },
  };
  const names = Object.fromEntries(
    [mgr, officer, viewer, plain, ally, allyOfficer, both, stranger].map((p) => [p.id, p.name]),
  );
  fakeDiscord(servers, names, busy);
  return { H, A, L, N, mgr, officer, viewer, plain, ally, allyOfficer, both, stranger };
}
type World = Awaited<ReturnType<typeof world>>;

async function award(sessionId: string, item: string, winner: Person, at: Date, extra: Record<string, unknown> = {}) {
  const it = await prisma.lootItem.create({ data: { sessionId, name: item, quantity: 2 } });
  return prisma.lootAssignment.create({
    data: { itemId: it.id, userId: winner.id, username: winner.name, assignedAt: at, ...extra },
  });
}

async function lootWorld(w: World) {
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  const op = await createEvent(w.H.guildId, w.mgr.id, { name: 'Host op', startTime: ago(1) });
  const s1 = await prisma.lootSession.create({ data: { eventId: op.id, guildId: w.H.guildId, method: 'RANDOM_ROLL' } });
  await award(s1.id, 'Gold', w.viewer, ago(0.5), { rollValue: 88, delivered: true });
  await award(s1.id, 'Silver', w.officer, ago(1), { rollValue: 12 });
  const s2 = await prisma.lootSession.create({ data: { guildId: w.H.guildId, name: 'Salvage run', method: 'DKP' } });
  await award(s2.id, 'Hull scraps', w.plain, ago(2), { dkpSpent: 40 });
  await award(s2.id, 'Old prize', w.plain, ago(10));
  const joint = await createEvent(w.H.guildId, w.mgr.id, { name: 'Joint op', startTime: ago(3) });
  await prisma.eventGuildShare.create({
    data: { eventId: joint.id, guildId: w.A.id, sourceType: 'DIRECT', status: 'ACCEPTED' },
  });
  const s3 = await prisma.lootSession.create({ data: { eventId: joint.id, guildId: w.H.guildId } });
  await award(s3.id, 'Shared prize', w.ally, ago(3), { delivered: true });
  const lOp = await createEvent(w.L.guildId, w.mgr.id, { name: 'L op', startTime: ago(1) });
  const s4 = await prisma.lootSession.create({ data: { eventId: lOp.id, guildId: w.L.guildId } });
  await award(s4.id, 'Hidden', w.both, ago(1));
}

const loot = async (token: string, q = '') =>
  (await request(app).get(`/api/desktop/loot/recent${q}`).set(auth(token)).expect(200)).body
    .data as DesktopLootRecentDto;
const presence = async (token: string) =>
  (await request(app).get('/api/desktop/presence').set(auth(token)).expect(200)).body.data as DesktopPresenceDto;
const beat = (token: string, body: object) => request(app).put('/api/desktop/presence').set(auth(token)).send(body);

describe('GET /me access', () => {
  it("gives each ASOP server's tier and module switches, by the website's checks", async () => {
    const w = await world();
    const access = async (p: Person) =>
      (
        await request(app)
          .get('/api/desktop/me')
          .set(auth(await linkDevice(p)))
          .expect(200)
      ).body.data.access as DesktopAccessDto[];
    const hostRow = (tier: string) => ({
      guildId: w.H.guildId,
      name: 'Host',
      tag: 'HST',
      tier,
      modules: { events: true, loot: true, jobs: true, market: true },
    });
    expect(await access(w.mgr)).toEqual([hostRow('manager')]);
    expect(await access(w.officer)).toEqual([hostRow('creator')]);
    expect(await access(w.viewer)).toEqual([hostRow('viewer')]);
    expect(await access(w.plain)).toEqual([hostRow('member')]);
    expect((await access(w.both)).map((a) => [a.name, a.tier, a.modules.loot])).toEqual([
      ['Host', 'viewer', true],
      ['Loot off', 'viewer', false],
    ]);
    // No viewer or creator roles set: everyone there is a member.
    expect((await access(w.stranger)).map((a) => a.tier)).toEqual(['member']);
  });
});

describe('GET /org-notices (v1.77.0)', () => {
  const notices = async (p: Person) =>
    (
      await request(app)
        .get('/api/desktop/org-notices')
        .set(auth(await linkDevice(p)))
        .expect(200)
    ).body.data as DesktopOrgNoticesDto;

  it('gives the live notice and hangout of each server the reader can see, and nothing else', async () => {
    const w = await world();
    const until = new Date(Date.now() + 2 * DAY);
    await prisma.guildSettings.update({
      where: { guildId: w.H.id },
      data: { gameNotice: 'Mining op Saturday', gameNoticeUntil: until, gameHangout: 'Levski (Nyx)' },
    });
    // L's notice has ended: only its hangout is left. N has a notice nobody there can view.
    await prisma.guildSettings.update({
      where: { guildId: w.L.id },
      data: { gameNotice: 'Old news', gameNoticeUntil: new Date(Date.now() - 60_000), gameHangout: 'Checkmate (Pyro)' },
    });
    await prisma.guildSettings.update({
      where: { guildId: w.N.id },
      data: { gameNotice: 'Hidden', gameNoticeUntil: until },
    });
    const host = {
      guildId: w.H.guildId,
      tag: 'HST',
      name: 'Host',
      notice: 'Mining op Saturday',
      noticeUntil: until.toISOString(),
      hangout: 'Levski (Nyx)',
    };
    expect((await notices(w.viewer)).servers).toEqual([host]);
    expect((await notices(w.both)).servers).toEqual([
      host,
      {
        guildId: w.L.guildId,
        tag: 'Loot off',
        name: 'Loot off',
        notice: null,
        noticeUntil: null,
        hangout: 'Checkmate (Pyro)',
      },
    ]);
    // A member without the viewer role sees none of it; nor does a stranger in a server without viewer roles.
    expect((await notices(w.plain)).servers).toEqual([]);
    expect((await notices(w.stranger)).servers).toEqual([]);
    // A server with nothing set is left out.
    expect((await notices(w.ally)).servers).toEqual([]);
  });
});

describe('GET /roles', () => {
  const roles = async (token: string) =>
    (await request(app).get('/api/desktop/roles').set(auth(token)).expect(200)).body.data as DesktopRolesDto;

  it("gives the person's own roles in each of their ASOP servers, named, @everyone left out", async () => {
    const w = await world();
    expect(await roles(await linkDevice(w.officer))).toMatchObject({
      servers: [{ guildId: w.H.guildId, roles: [{ id: 'h-off', name: 'Role h-off' }] }],
      serversUnavailable: false,
    });
    const both = await roles(await linkDevice(w.both));
    expect(both.servers.map((s) => s.roles.map((r) => r.id))).toEqual([['h-view'], ['l-view']]);
    // No roles: the server is listed with none.
    expect((await roles(await linkDevice(w.plain))).servers).toEqual([{ guildId: w.H.guildId, roles: [] }]);
  });

  it('leaves out a server whose role list Discord cannot give, and says so', async () => {
    const busy = { busyRoles: [] as string[] };
    const w = await world(busy);
    busy.busyRoles.push(w.L.guildId);
    const r = await roles(await linkDevice(w.both));
    expect(r.servers.map((s) => s.guildId)).toEqual([w.H.guildId]);
    expect(r.serversUnavailable).toBe(true);
  });

  it('asks a token from before v1.73.0 to sign in again', async () => {
    const w = await world();
    const token = await linkDevice(w.viewer);
    await prisma.desktopToken.updateMany({
      where: { userId: w.viewer.user.id },
      data: { scopes: JSON.stringify(DESKTOP_SCOPES.filter((s) => s !== 'roles:read')) },
    });
    const res = await request(app).get('/api/desktop/roles').set(auth(token)).expect(403);
    expect(res.body.code).toBe('missing_scope');
  });
});

describe('busy Discord never shows a wrong tier', () => {
  it('leaves out a server whose roles could not be read, and says so', async () => {
    const H0 = { busy: [] as string[] };
    const w = await world(H0);
    H0.busy.push(w.H.guildId); // the fake reads the list on every call
    const me = async (p: Person) =>
      (
        await request(app)
          .get('/api/desktop/me')
          .set(auth(await linkDevice(p)))
          .expect(200)
      ).body.data as {
        access: DesktopAccessDto[];
        serversUnavailable: boolean;
      };
    // Plain and the viewer can't be checked in H: not reported as members.
    expect(await me(w.plain)).toMatchObject({ access: [], serversUnavailable: true });
    // Both: H unknown, L still known.
    const b = await me(w.both);
    expect(b.access.map((a) => a.name)).toEqual(['Loot off']);
    expect(b.serversUnavailable).toBe(true);
    // The manager comes from the server list, not roles: still known.
    expect(await me(w.mgr)).toMatchObject({ access: [{ tier: 'manager' }], serversUnavailable: false });
    // Loot and presence say so too, without counting H as hidden.
    const tv = await linkDevice(w.viewer);
    expect(await loot(tv)).toMatchObject({ rolls: [], hiddenGuilds: 0, serversUnavailable: true });
    expect(await presence(tv)).toMatchObject({ players: [], hiddenGuilds: 0, serversUnavailable: true });
  });

  it('counts a server whose member list could not be read in presence', async () => {
    const opts = { busyLists: [] as string[] };
    const w = await world(opts);
    const tm = await linkDevice(w.mgr);
    await beat(await linkDevice(w.viewer), { inGame: true, sharing: true }).expect(200);
    expect(await presence(tm)).toMatchObject({ serversUnavailable: false, players: [{ username: 'Viewer' }] });
    resetDiscordRest();
    resetDesktopAccessCache();
    opts.busyLists.push(w.H.guildId);
    expect(await presence(tm)).toMatchObject({ serversUnavailable: true, players: [] });
  });
});

describe('GET /loot/recent', () => {
  it('shows each tier the right rows, and delivery only to the host server’s creators and officers', async () => {
    const w = await world();
    await lootWorld(w);
    const hostItems = ['Gold', 'Silver', 'Hull scraps', 'Shared prize'];

    for (const p of [w.mgr, w.officer]) {
      const d = await loot(await linkDevice(p));
      expect(d.rolls.map((r) => r.itemName)).toEqual(hostItems);
      expect(d.rolls.map((r) => r.delivered)).toEqual([true, false, false, true]);
      expect(d.hiddenGuilds).toBe(0);
      expect(Math.abs(Date.parse(d.serverNow) - Date.now())).toBeLessThan(5_000);
    }

    const v = await loot(await linkDevice(w.viewer));
    expect(v.rolls.map((r) => r.itemName)).toEqual(hostItems);
    expect(v.rolls.every((r) => r.delivered === null)).toBe(true);
    expect(v.rolls.filter((r) => r.mine).map((r) => r.itemName)).toEqual(['Gold']);
    expect(v.rolls[0]).toMatchObject({
      guildId: w.H.guildId,
      guildTag: 'HST',
      eventName: 'Host op',
      itemName: 'Gold',
      quantity: 2,
      method: 'RANDOM_ROLL',
      winner: { discordId: w.viewer.id, username: 'Viewer' },
      rollValue: 88,
      dkpSpent: null,
      mine: true,
    });
    expect(v.rolls[2]).toMatchObject({ eventName: 'Salvage run', method: 'DKP', dkpSpent: 40 });

    // The ally sees the shared event's loot only, in their own server; not delivery, even as its creator.
    for (const p of [w.ally, w.allyOfficer]) {
      const d = await loot(await linkDevice(p));
      expect(d.rolls.map((r) => [r.itemName, r.guildId, r.guildTag, r.delivered])).toEqual([
        ['Shared prize', w.A.guildId, 'ALY', null],
      ]);
    }

    // No viewer role: nothing, and the server is counted as hidden.
    const pl = await loot(await linkDevice(w.plain));
    expect(pl).toMatchObject({ rolls: [], hiddenGuilds: 1 });
    // Loot off in L hides it (and its rows) even for a viewer there.
    const b = await loot(await linkDevice(w.both));
    expect(b.rolls.map((r) => r.itemName)).toEqual(hostItems);
    expect(b.hiddenGuilds).toBe(1);
    const st = await loot(await linkDevice(w.stranger));
    expect(st).toMatchObject({ rolls: [], hiddenGuilds: 1 });
  });

  it('takes days and limit, within bounds', async () => {
    const w = await world();
    await lootWorld(w);
    const t = await linkDevice(w.mgr);
    expect((await loot(t, '?limit=2')).rolls.map((r) => r.itemName)).toEqual(['Gold', 'Silver']);
    expect((await loot(t, '?days=1')).rolls.map((r) => r.itemName)).toEqual(['Gold']);
    expect((await loot(t, '?days=30')).rolls.map((r) => r.itemName)).toContain('Old prize');
    expect((await loot(t, '?days=-3&limit=abc')).rolls).toHaveLength(4); // defaults
  });
});

describe('presence', () => {
  it('opt-in: only sharing players in game, in servers where the reader is a viewer', async () => {
    const w = await world();
    const tm = await linkDevice(w.mgr);
    const tv = await linkDevice(w.viewer);
    const tp = await linkDevice(w.plain);
    const ta = await linkDevice(w.ally);

    // Nobody shares by default.
    expect(await presence(tm)).toMatchObject({ players: [], me: { sharing: false, inGame: false }, hiddenGuilds: 0 });
    // In game but not sharing: nobody sees it, and nothing in game is stored.
    expect((await beat(tv, { inGame: true, sharing: false }).expect(200)).body.data.me).toEqual({
      sharing: false,
      inGame: false,
    });
    expect((await presence(tm)).players).toEqual([]);

    await beat(tv, { inGame: true, sharing: true }).expect(200);
    await beat(tp, { inGame: true, sharing: true }).expect(200);
    await beat(ta, { inGame: true, sharing: true }).expect(200);
    const m = await presence(tm);
    expect(m.players.map((p) => [p.username, p.guildTags])).toEqual([
      ['Plain', ['HST']],
      ['Viewer', ['HST']],
    ]);
    expect(m.players[1]!.since).not.toBeNull();
    expect(m.players[1]!.discordId).toBe(w.viewer.id);
    expect((await presence(tv)).me).toEqual({ sharing: true, inGame: true });

    // A member without a viewer role sees nobody, though they share themselves.
    const p = await presence(tp);
    expect(p).toMatchObject({ players: [], hiddenGuilds: 1, me: { sharing: true, inGame: true } });
    // The ally (not in H) sees only people in their own server: themselves.
    expect((await presence(ta)).players.map((x) => x.username)).toEqual(['Ally']);

    // Turning sharing off hides them at once, even within the debounce window.
    await beat(tv, { inGame: true, sharing: false }).expect(200);
    expect((await presence(tm)).players.map((x) => x.username)).toEqual(['Plain']);
    // Leaving the game, likewise.
    await beat(tp, { inGame: false, sharing: true }).expect(200);
    expect((await presence(tm)).players).toEqual([]);
    expect(await prisma.desktopPresence.findUnique({ where: { discordId: w.plain.id } })).toMatchObject({
      inGame: false,
      since: null,
    });
  });

  it('a heartbeat older than 180 s means not in game; since lasts while heartbeats keep coming', async () => {
    const w = await world();
    const tm = await linkDevice(w.mgr);
    const tv = await linkDevice(w.viewer);
    await beat(tv, { inGame: true, sharing: true }).expect(200);
    const first = await prisma.desktopPresence.findUniqueOrThrow({ where: { discordId: w.viewer.id } });

    // A heartbeat 60 s later keeps `since`.
    await prisma.desktopPresence.update({
      where: { discordId: w.viewer.id },
      data: { lastSeen: new Date(Date.now() - 60_000), since: new Date(first.since!.getTime() - 60_000) },
    });
    await beat(tv, { inGame: true, sharing: true }).expect(200);
    const second = await prisma.desktopPresence.findUniqueOrThrow({ where: { discordId: w.viewer.id } });
    expect(second.since!.getTime()).toBe(first.since!.getTime() - 60_000);
    expect(second.lastSeen.getTime()).toBeGreaterThan(Date.now() - 5_000);

    // Silent for 181 s (the app crashed): gone from the list.
    await prisma.desktopPresence.update({
      where: { discordId: w.viewer.id },
      data: { lastSeen: new Date(Date.now() - 181_000) },
    });
    expect((await presence(tm)).players).toEqual([]);
    // Back again: a new stretch in game.
    await beat(tv, { inGame: true, sharing: true }).expect(200);
    const third = await prisma.desktopPresence.findUniqueOrThrow({ where: { discordId: w.viewer.id } });
    expect(third.since!.getTime()).toBeGreaterThan(Date.now() - 5_000);
    expect((await presence(tm)).players.map((x) => x.username)).toEqual(['Viewer']);
  });

  it('ignores heartbeats that change nothing within 20 s, and refuses bad bodies', async () => {
    const w = await world();
    const tv = await linkDevice(w.viewer);
    expect((await beat(tv, { inGame: true, sharing: true }).expect(200)).body.data.written).toBe(true);
    const a = await prisma.desktopPresence.findUniqueOrThrow({ where: { discordId: w.viewer.id } });
    expect((await beat(tv, { inGame: true, sharing: true }).expect(200)).body.data.written).toBe(false);
    const b = await prisma.desktopPresence.findUniqueOrThrow({ where: { discordId: w.viewer.id } });
    expect(b.lastSeen.getTime()).toBe(a.lastSeen.getTime());
    // 25 s later it's written.
    await prisma.desktopPresence.update({
      where: { discordId: w.viewer.id },
      data: { lastSeen: new Date(Date.now() - 25_000) },
    });
    expect((await beat(tv, { inGame: true, sharing: true }).expect(200)).body.data.written).toBe(true);
    expect(await prisma.desktopPresence.count()).toBe(1); // one row per person

    await beat(tv, { inGame: 'yes', sharing: true }).expect(400);
    await beat(tv, {}).expect(400);
  });
});

describe('RSI handles in presence', () => {
  it('shows a verified handle from a shared server to anyone who can see the list, never the profile handle', async () => {
    const w = await world();
    const member = (p: Person, guildId: string, rsiHandle: string, rsiVerified = true) =>
      prisma.guildMember.create({ data: { userId: p.user.id, guildId, rsiHandle, rsiVerified } });
    await member(w.viewer, w.H.id, 'Viewer_SC');
    await member(w.officer, w.H.id, 'Officer_SC', false); // not verified
    await member(w.plain, w.A.id, 'Plain_SC'); // verified, but in a server the readers don't share
    await prisma.user.update({ where: { id: w.plain.user.id }, data: { rsiHandle: 'Plain_Profile' } });
    for (const p of [w.viewer, w.officer, w.plain]) await beat(await linkDevice(p), { inGame: true, sharing: true });

    for (const reader of [w.mgr, w.viewer, w.both]) {
      const d = await presence(await linkDevice(reader));
      expect(d.players.map((p) => [p.username, p.rsiHandle])).toEqual([
        ['Officer', null],
        ['Plain', null],
        ['Viewer', 'Viewer_SC'],
      ]);
    }
  });
});

describe('scopes', () => {
  it('a token from before v1.69.0 is told to sign in again', async () => {
    const w = await world();
    const old = 'asopd_' + 'p'.repeat(43);
    await prisma.desktopToken.create({
      data: {
        userId: w.viewer.user.id,
        tokenHash: sha256(old),
        scopes: '["blueprints:read","blueprints:write","alerts:read","events:read","events:write"]',
        label: 'Old',
      },
    });
    for (const r of [
      await request(app).get('/api/desktop/loot/recent').set(auth(old)),
      await request(app).get('/api/desktop/presence').set(auth(old)),
      await beat(old, { inGame: true, sharing: true }),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('missing_scope');
    }
    expect(await prisma.desktopPresence.count()).toBe(0);
    // /me needs no scope and still works for it.
    await request(app).get('/api/desktop/me').set(auth(old)).expect(200);
    await request(app).get('/api/desktop/loot/recent').expect(401);
  });
});

describe('Your data', () => {
  it('lists the presence row and delete removes it', async () => {
    const w = await world();
    const tv = await linkDevice(w.viewer);
    await beat(tv, { inGame: true, sharing: true }).expect(200);
    const data = JSON.parse((await w.viewer.agent.get('/api/me/data').expect(200)).text);
    expect(data.desktopApps.inGamePresence).toMatchObject({ sharing: true, inGame: true });
    await w.viewer.agent.post('/api/me/delete').send({ confirm: w.viewer.user.username }).expect(200);
    expect(await prisma.desktopPresence.count()).toBe(0);
  });
});
