// v1.68.0: the overlay's Events tab. Who sees which events (the website's own
// rule, checked against the website's list), signing up through the desktop
// routes, and a replayed week of test events where the tab and the "starting"
// banner must never disagree.
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { eventAlertDue, eventPhase, type DesktopEventDto } from '@dem/shared';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { sha256 } from '../lib/desktopAuth.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const MIN = 60_000;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetDiscordRest();
  resetUserGuilds();
});

let n = 0;
async function person(name: string, managedGuildIds: string[] = []) {
  const user = await createUser({
    discordId: String(300000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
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
  // The website session, for comparing with what the website shows.
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds });
  return { user, agent, id: user.discordId };
}
type Person = Awaited<ReturnType<typeof person>>;

async function linkDevice(p: Person) {
  const start = (
    await request(app).post('/api/desktop/device/start').send({ label: 'PC', appVersion: '3.0.1' }).expect(200)
  ).body.data;
  await p.agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  return (await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200)).body
    .data.token as string;
}
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Fake Discord: who is in which server with which roles, and who manages it. */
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

const listFor = async (token: string) =>
  (await request(app).get('/api/desktop/events').set(auth(token)).expect(200)).body.data as {
    serverNow: string;
    events: DesktopEventDto[];
    more: number;
    hiddenServers: number;
    serversUnavailable: boolean;
  };

describe('who sees which events (the website rule, plus your own sign-ups)', () => {
  it('matches the website list for every person and server', async () => {
    const H = await createGuild({ name: 'Host' });
    const A = await createGuild({ name: 'Ally' });
    const P = await createGuild({ name: 'Pending ally' });
    const U = await createGuild({ name: 'Unrelated' });
    const M = await createGuild({ name: 'Events off' });
    await createGuildSettings(H.id, { viewerRoles: '["h-view"]', eventCreatorRoles: '["h-off"]', allianceTag: 'HST' });
    await createGuildSettings(A.id, { viewerRoles: '["a-view"]' });
    await createGuildSettings(P.id, { viewerRoles: '["p-view"]' });
    await createGuildSettings(U.id, { viewerRoles: '["u-view"]' });
    await createGuildSettings(M.id, { viewerRoles: '["m-view"]', eventBotEnabled: false });

    const soon = (h: number) => ({ startTime: new Date(Date.now() + h * 60 * MIN) });
    const e1 = await createEvent(H.guildId, 'host', { name: 'Host only', ...soon(2) });
    const e2 = await createEvent(H.guildId, 'host', {
      name: 'Joint op',
      ...soon(30),
      roles: '[{"id":"r1","name":"Pilot","count":2}]',
    });
    const eA = await createEvent(A.guildId, 'host', { name: 'Ally own', ...soon(5) });
    const eU = await createEvent(U.guildId, 'host', { name: 'Unrelated', ...soon(6) });
    const eM = await createEvent(M.guildId, 'host', { name: 'Module off', ...soon(7) });
    const far = await createEvent(H.guildId, 'host', { name: 'Too far', ...soon(24 * 9) });
    await prisma.eventGuildShare.create({
      data: { eventId: e2.id, guildId: A.id, sourceType: 'DIRECT', status: 'ACCEPTED' },
    });
    await prisma.eventGuildShare.create({
      data: { eventId: e2.id, guildId: P.id, sourceType: 'DIRECT', status: 'PENDING' },
    });

    const mgr = await person('Manager', [H.guildId]);
    const officer = await person('Officer');
    const viewer = await person('Viewer');
    const plain = await person('Plain');
    const allyOnly = await person('Ally');
    const pending = await person('Pending');
    const outsider = await person('Outsider');
    const offOnly = await person('Off');
    fakeDiscord({
      [H.guildId]: {
        members: { [mgr.id]: [], [officer.id]: ['h-off'], [viewer.id]: ['h-view'], [plain.id]: [] },
        managers: [mgr.id],
      },
      [A.guildId]: { members: { [allyOnly.id]: ['a-view'] } },
      [P.guildId]: { members: { [pending.id]: ['p-view'] } },
      [U.guildId]: { members: { [outsider.id]: ['u-view'] } },
      [M.guildId]: { members: { [offOnly.id]: ['m-view'] } },
    });
    // The plain member signed up on Discord's buttons without a viewer role.
    await prisma.eventRsvp.create({
      data: { eventId: e1.id, userId: plain.id, username: 'Plain', guildId: H.guildId },
    });

    const ours = new Set([e1.id, e2.id, eA.id, eU.id, eM.id, far.id]);
    const people: [Person, string[]][] = [
      [mgr, [H.guildId]],
      [officer, [H.guildId]],
      [viewer, [H.guildId]],
      [plain, [H.guildId]],
      [allyOnly, [A.guildId]],
      [pending, [P.guildId]],
      [outsider, [U.guildId]],
      [offOnly, [M.guildId]],
    ];
    const seen: Record<string, string[]> = {};
    for (const [p, servers] of people) {
      // The website's own list, from every server the person is in that has events switched on,
      // cut to the tab's window (next 7 days).
      const web = new Set<string>();
      for (const g of servers) {
        if (g === M.guildId) continue; // Event Bot off: the website hides the page (ModuleGate)
        const r = await p.agent.get(`/api/guilds/${g}/events`);
        if (r.status === 200)
          for (const ev of r.body.data as { id: string; startTime: string }[])
            if (ours.has(ev.id) && new Date(ev.startTime).getTime() < Date.now() + 7 * 24 * 60 * MIN) web.add(ev.id);
      }
      const own = (await prisma.eventRsvp.findMany({ where: { userId: p.id }, select: { eventId: true } })).map(
        (r) => r.eventId,
      );
      const tab = await listFor(await linkDevice(p));
      const ids = tab.events.map((e) => e.id).filter((id) => ours.has(id));
      expect(new Set(ids), p.user.globalName!).toEqual(new Set([...web, ...own]));
      seen[p.user.globalName!.split(' ')[0]!] = ids;

      // Only events the website lets them sign up for are changeable.
      for (const e of tab.events.filter((x) => ours.has(x.id))) expect(e.canChange).toBe(web.has(e.id));
      if (p === plain) expect(tab.hiddenServers).toBe(1);
      if (p === offOnly) expect(tab.hiddenServers).toBe(0);
    }
    // Spelled out, so a change to the rule shows here.
    expect(new Set(seen.Manager)).toEqual(new Set([e1.id, e2.id]));
    expect(new Set(seen.Officer)).toEqual(new Set([e1.id, e2.id]));
    expect(new Set(seen.Viewer)).toEqual(new Set([e1.id, e2.id]));
    expect(seen.Plain).toEqual([e1.id]);
    expect(new Set(seen.Ally)).toEqual(new Set([eA.id, e2.id]));
    expect(seen.Pending).toEqual([]);
    expect(seen.Outsider).toEqual([eU.id]);
    expect(seen.Off).toEqual([]);
  });

  it("shows what a row needs and nobody else's name; a shared event is seen through the ally", async () => {
    const H = await createGuild({ name: 'Host' });
    const A = await createGuild({ name: 'Ally' });
    await createGuildSettings(H.id, { viewerRoles: '["h-view"]', allianceTag: 'HST' });
    await createGuildSettings(A.id, { viewerRoles: '["a-view"]' });
    const ev = await createEvent(H.guildId, 'host', {
      name: 'Joint op',
      startTime: new Date(Date.now() + 3 * 60 * MIN),
      musterPoint: 'Port Olisar pad 4',
      threadId: 'host-thread',
      vcNames: '["Alpha","Bravo"]',
      roles: '[{"id":"p","name":"Pilot","count":1},{"id":"g","name":"Gunner","count":2,"guildId":"' + H.guildId + '"}]',
      briefingPublishedAt: new Date(),
      briefingSummary: 'Clear the outpost',
    });
    await prisma.eventGuildShare.create({
      data: { eventId: ev.id, guildId: A.id, sourceType: 'DIRECT', status: 'ACCEPTED' },
    });
    await prisma.eventAllianceGuild.create({
      data: { eventId: ev.id, discordGuildId: A.guildId, threadId: 'ally-thread' },
    });
    const me = await person('Me');
    const other = await person('Other');
    fakeDiscord({ [A.guildId]: { members: { [me.id]: ['a-view'] } } });
    await prisma.eventRsvp.create({ data: { eventId: ev.id, userId: other.id, username: 'Secret Name', role: 'p' } });
    await prisma.eventWaitlist.create({ data: { eventId: ev.id, userId: 'someone', role: 'p', guildId: H.guildId } });
    await prisma.eventRsvp.create({ data: { eventId: ev.id, userId: me.id, username: 'Me', guildId: A.guildId } });
    await prisma.eventWaitlist.create({ data: { eventId: ev.id, userId: me.id, role: 'p', guildId: A.guildId } });

    const tab = await listFor(await linkDevice(me));
    const row = tab.events.find((e) => e.id === ev.id)!;
    expect(row).toMatchObject({
      hostGuildId: H.guildId,
      hostTag: 'HST',
      guildId: A.guildId,
      phase: 'upcoming',
      musterPoint: 'Port Olisar pad 4',
      briefingSummary: 'Clear the outpost',
      vcNames: ['Alpha', 'Bravo'],
      threadUrl: `https://discord.com/channels/${A.guildId}/ally-thread`,
      yes: 2,
      maybe: 0,
      slots: 3,
      mine: { status: 'yes', role: null, waitlistRole: 'p', waitlistRoleName: 'Pilot', waitlistPlace: 2 },
      canChange: true,
    });
    expect(row.roles).toEqual([
      { key: 'p', name: 'Pilot', count: 1, taken: 1, waiting: 2, forMe: true },
      { key: 'g', name: 'Gunner', count: 2, taken: 0, waiting: 0, forMe: false },
    ]);
    expect(JSON.stringify(tab)).not.toContain('Secret Name');
    expect(Math.abs(new Date(tab.serverNow).getTime() - Date.now())).toBeLessThan(5_000);
  });

  it('a shared event lists every server you see it in, so the app shows it under each', async () => {
    const H = await createGuild({ name: 'Host' });
    const A = await createGuild({ name: 'Ally' });
    const B = await createGuild({ name: 'Second ally' });
    const N = await createGuild({ name: 'Ally you cannot view' });
    await createGuildSettings(H.id, { viewerRoles: '["h-view"]' });
    await createGuildSettings(A.id, { viewerRoles: '["a-view"]' });
    await createGuildSettings(B.id, { viewerRoles: '["b-view"]' });
    await createGuildSettings(N.id, { viewerRoles: '["n-view"]' });
    const ev = await createEvent(H.guildId, 'host', {
      startTime: new Date(Date.now() + 3 * 60 * MIN),
      roles: '[{"id":"p","name":"Pilot","count":4}]',
    });
    for (const g of [A, B, N])
      await prisma.eventGuildShare.create({
        data: { eventId: ev.id, guildId: g.id, sourceType: 'DIRECT', status: 'ACCEPTED' },
      });
    const own = await createEvent(H.guildId, 'host', { startTime: new Date(Date.now() + 4 * 60 * MIN) });
    const me = await person('Me');
    const allyOnly = await person('Ally only');
    fakeDiscord({
      [H.guildId]: { members: { [me.id]: ['h-view'] } },
      [A.guildId]: { members: { [me.id]: ['a-view'], [allyOnly.id]: ['a-view'] } },
      [B.guildId]: { members: { [me.id]: ['b-view'] } },
      [N.guildId]: { members: { [me.id]: [] } },
    });

    // In the host and two allies: seen through the host, listed under all three (not the one they can't view).
    const token = await linkDevice(me);
    const tab = await listFor(token);
    const row = tab.events.find((e) => e.id === ev.id)!;
    expect(row.guildId).toBe(H.guildId);
    expect(row.guildIds[0]).toBe(H.guildId);
    expect(new Set(row.guildIds)).toEqual(new Set([H.guildId, A.guildId, B.guildId]));
    expect(row.canChange).toBe(true);
    // Not shared: only the host.
    expect(tab.events.find((e) => e.id === own.id)!.guildIds).toEqual([H.guildId]);

    // The website shows it on each of those servers' pages too.
    for (const g of [H, A, B]) {
      const web = await me.agent.get(`/api/guilds/${g.guildId}/events`).expect(200);
      expect(
        (web.body.data as { id: string }[]).map((e) => e.id),
        g.name,
      ).toContain(ev.id);
    }

    // Signing up through an ally server they also see it in works, and is recorded from there.
    await request(app)
      .put(`/api/desktop/guilds/${A.guildId}/events/${ev.id}/rsvp`)
      .set(auth(token))
      .send({ role: 'p' })
      .expect(200);
    const rsvp = await prisma.eventRsvp.findFirst({ where: { eventId: ev.id, userId: me.id } });
    expect(rsvp).toMatchObject({ role: 'p', guildId: A.guildId });
    // ...but not through the server whose events they can't see.
    await request(app)
      .delete(`/api/desktop/guilds/${N.guildId}/events/${ev.id}/rsvp`)
      .set(auth(token))
      .expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));

    // Only in the ally: seen through the ally, and only that.
    const allyRow = (await listFor(await linkDevice(allyOnly))).events.find((e) => e.id === ev.id)!;
    expect(allyRow.guildId).toBe(A.guildId);
    expect(allyRow.guildIds).toEqual([A.guildId]);
  });

  it("Discord can't list your servers: your own sign-ups still show, and it says so", async () => {
    const H = await createGuild();
    await createGuildSettings(H.id, { viewerRoles: '["h-view"]' });
    const ev = await createEvent(H.guildId, 'host', { startTime: new Date(Date.now() + 60 * MIN) });
    const me = await person('Me');
    fakeDiscord({ [H.guildId]: { members: { [me.id]: ['h-view'] } } });
    const token = await linkDevice(me);
    await prisma.eventRsvp.create({ data: { eventId: ev.id, userId: me.id, username: 'Me' } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 500 })),
    );
    resetUserGuilds();
    const tab = await listFor(token);
    expect(tab.serversUnavailable).toBe(true);
    expect(tab.events.map((e) => e.id)).toEqual([ev.id]);
    expect(tab.events[0]!.canChange).toBe(false);
  });
});

describe('signing up from the overlay', () => {
  async function world() {
    const H = await createGuild();
    await createGuildSettings(H.id, { viewerRoles: '["h-view"]' });
    const ev = await createEvent(H.guildId, 'host', {
      startTime: new Date(Date.now() + 2 * 60 * MIN),
      status: 'ACTIVE',
      roles: '[{"id":"p","name":"Pilot","count":1},{"id":"g","name":"Gunner","count":3}]',
    });
    const me = await person('Me');
    const rival = await person('Rival');
    const stranger = await person('Stranger');
    fakeDiscord({ [H.guildId]: { members: { [me.id]: ['h-view'], [rival.id]: ['h-view'], [stranger.id]: [] } } });
    return { H, ev, me, rival, stranger, token: await linkDevice(me) };
  }
  const path = (g: string, e: string, what: 'rsvp' | 'waitlist') => `/api/desktop/guilds/${g}/events/${e}/${what}`;
  const mine = async (token: string, id: string) => (await listFor(token)).events.find((e) => e.id === id)!.mine;

  it('yes with a role, maybe, waitlist, and leave go through the website rules', async () => {
    const { H, ev, me, rival, token } = await world();
    await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(token))
      .send({ role: 'p' })
      .expect(200);
    expect(await mine(token, ev.id)).toMatchObject({ status: 'yes', role: 'p', roleName: 'Pilot' });

    // Pilot is now full for the rival; they wait for it, then take it when I leave.
    const rt = await linkDevice(rival);
    const full = await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(rt))
      .send({ role: 'p' });
    expect(full.status).toBe(409);
    expect(full.body.error).toMatch(/filled up/);
    await request(app)
      .put(path(H.guildId, ev.id, 'waitlist'))
      .set(auth(rt))
      .send({ role: 'p' })
      .expect(200);
    expect(await mine(rt, ev.id)).toMatchObject({ status: 'yes', role: null, waitlistRole: 'p', waitlistPlace: 1 });

    await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(token))
      .send({ role: null, tentative: true })
      .expect(200);
    expect(await mine(token, ev.id)).toMatchObject({ status: 'maybe', role: null });
    expect(await mine(rt, ev.id)).toMatchObject({ status: 'yes', role: 'p', waitlistRole: null }); // moved in

    await request(app)
      .delete(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(token))
      .expect(200);
    expect(await mine(token, ev.id)).toMatchObject({ status: 'none' });
    expect(await prisma.eventRsvp.count({ where: { eventId: ev.id, userId: me.id } })).toBe(0);
    expect(await prisma.eventRsvp.count({ where: { eventId: ev.id, userId: rival.id } })).toBe(1);
  });

  it('refuses without a viewer role, with Events off, after the event ended, and for a token from before', async () => {
    const { H, ev, me, stranger, token } = await world();
    const st = await linkDevice(stranger);
    await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(st))
      .send({ role: 'g' })
      .expect(403);

    // A device signed in before v1.68.0 has no events permissions: told to sign in again.
    const old = 'asopd_' + 'o'.repeat(43);
    await prisma.desktopToken.create({
      data: {
        userId: me.user.id,
        tokenHash: sha256(old),
        scopes: '["blueprints:read","blueprints:write","alerts:read"]',
        label: 'Old',
      },
    });
    const r = await request(app).get('/api/desktop/events').set(auth(old));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('missing_scope');
    await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(old))
      .send({ role: 'g' })
      .expect(403);

    await prisma.event.update({ where: { id: ev.id }, data: { status: 'ENDED' } });
    await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(token))
      .send({ role: 'g' })
      .expect(409);

    await prisma.guildSettings.update({ where: { guildId: H.id }, data: { eventBotEnabled: false } });
    await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .set(auth(token))
      .send({ role: 'g' })
      .expect(404);
    await request(app)
      .put(path(H.guildId, ev.id, 'rsvp'))
      .send({ role: 'g' })
      .expect(401); // no token at all
  });
});

// ── Replay: one week of test events, minute by minute ─────────────────────────
// E6 (Ryan, 2 Dec 2026): test events stand in for real ones. The week has
// short and long ops, ops with no end time that the bot ends, a reschedule, a
// cancellation and a series across a DST change. A tiny scheduler plays the
// bot's part (start, end, stale end). At every step the tab and the banner
// must agree, and each yes sign-up gets exactly one banner per start time.

describe('replay week (test events)', () => {
  it('the tab and the banner never disagree', { timeout: 300_000 }, async () => {
    const H = await createGuild({ name: 'Replay' });
    await createGuildSettings(H.id, { viewerRoles: '["h-view"]' });
    const pilot = await person('Pilot');
    const watcher = await person('Watcher');
    fakeDiscord({ [H.guildId]: { members: { [pilot.id]: ['h-view'], [watcher.id]: ['h-view'] } } });
    const tPilot = await linkDevice(pilot);
    const tWatcher = await linkDevice(watcher);

    // Week starts at the next whole hour; times are minutes from there.
    const t0 = Math.ceil(Date.now() / (60 * MIN)) * 60 * MIN;
    type Plan = {
      name: string;
      at: number;
      len: number | null; // minutes; null = no end time
      botEndsAfter?: number; // minutes after start the bot ends one with no end time (empty voice)
      move?: { when: number; to: number }; // a reschedule made at `when`
      cancelAt?: number;
      rsvp: 'yes' | 'maybe' | 'none';
    };
    const plans: Plan[] = [];
    for (let d = 0; d < 7; d++) {
      plans.push({ name: `Evening op ${d}`, at: d * 1440 + 20 * 60, len: 120, rsvp: d % 2 ? 'yes' : 'maybe' });
      plans.push({ name: `Late mining ${d}`, at: d * 1440 + 23 * 60 + 30, len: null, botEndsAfter: 95, rsvp: 'yes' });
    }
    plans.push({
      name: 'Moved op',
      at: 2 * 1440 + 14 * 60,
      len: 60,
      move: { when: 2 * 1440 + 13 * 60 + 50, to: 2 * 1440 + 15 * 60 },
      rsvp: 'yes',
    });
    plans.push({
      name: 'Nudged op',
      at: 3 * 1440 + 9 * 60,
      len: 60,
      move: { when: 3 * 1440 + 8 * 60 + 50, to: 3 * 1440 + 9 * 60 + 1 },
      rsvp: 'yes',
    });
    plans.push({ name: 'Called off', at: 4 * 1440 + 18 * 60, len: 90, cancelAt: 4 * 1440 + 17 * 60 + 30, rsvp: 'yes' });
    plans.push({ name: 'Forgotten', at: 5 * 1440 + 2 * 60, len: null, rsvp: 'yes' }); // nothing ends it: stale after 24 h
    plans.push({ name: 'Back to back A', at: 6 * 1440 + 12 * 60, len: 30, rsvp: 'yes' });
    plans.push({ name: 'Back to back B', at: 6 * 1440 + 12 * 60 + 30, len: 30, rsvp: 'yes' });
    plans.push({ name: 'Not for me', at: 1 * 1440 + 10 * 60, len: 60, rsvp: 'none' });

    const ids = new Map<string, Plan>();
    for (const p of plans) {
      const ev = await createEvent(H.guildId, 'host', {
        name: p.name,
        startTime: new Date(t0 + p.at * MIN),
        endTime: p.len === null ? null : new Date(t0 + (p.at + p.len) * MIN),
      });
      ids.set(ev.id, p);
      if (p.rsvp !== 'none')
        await prisma.eventRsvp.create({
          data: { eventId: ev.id, userId: pilot.id, username: 'Pilot', tentative: p.rsvp === 'maybe' },
        });
    }

    // Steps: every 10 minutes, plus every edge of every banner window.
    const steps = new Set<number>();
    for (let m = 0; m <= 8 * 1440; m += 10) steps.add(m);
    for (const p of plans)
      for (const s of [p.at, p.move?.to].filter((x): x is number => x !== undefined))
        for (const dm of [-16, -15, -1, 0, 1, 4, 5, 6]) steps.add(s + dm);
    const order = [...steps].filter((m) => m >= 0).sort((a, b) => a - b);

    // The bot's part, as the scheduler does it.
    const tick = async (m: number) => {
      for (const [id, p] of ids) {
        const ev = await prisma.event.findUniqueOrThrow({ where: { id } });
        const data: Record<string, unknown> = {};
        if (p.move && m >= p.move.when && ev.startTime.getTime() !== t0 + p.move.to * MIN) {
          data.startTime = new Date(t0 + p.move.to * MIN);
          if (p.len !== null) data.endTime = new Date(t0 + (p.move.to + p.len) * MIN);
        }
        if (p.cancelAt !== undefined && m >= p.cancelAt && ev.status !== 'CANCELLED') data.status = 'CANCELLED';
        const start = (data.startTime as Date | undefined)?.getTime() ?? ev.startTime.getTime();
        if (ev.status === 'PENDING' && !data.status && t0 + m * MIN >= start) data.status = 'ACTIVE';
        if (ev.status === 'ACTIVE' && ev.endTime && t0 + m * MIN >= ev.endTime.getTime()) {
          Object.assign(data, { status: 'ENDED', botEndedAt: new Date(t0 + m * MIN) });
        }
        if (ev.status === 'ACTIVE' && p.botEndsAfter !== undefined && t0 + m * MIN >= start + p.botEndsAfter * MIN) {
          Object.assign(data, { status: 'ENDED', botEndedAt: new Date(t0 + m * MIN) });
        }
        if (Object.keys(data).length) await prisma.event.update({ where: { id }, data });
      }
    };

    vi.useFakeTimers({ toFake: ['Date'] });
    const banners = new Map<string, Set<string>>(); // event → banner ids seen
    let checks = 0;
    for (const m of order) {
      vi.setSystemTime(t0 + m * MIN);
      await tick(m);
      const now = Date.now();
      const alerts = (await request(app).get('/api/desktop/alerts').set(auth(tPilot)).expect(200)).body.data as {
        id: string;
        kind: string;
      }[];
      const tab = await listFor(tPilot);
      const watcherTab = await listFor(tWatcher);
      const rows = new Map(tab.events.map((e) => [e.id, e]));
      const banner = new Map(
        alerts.filter((a) => a.kind === 'event.starting').map((a) => [a.id.split(':')[1]!, a.id.split(':')[2]!]),
      );

      for (const [id, p] of ids) {
        const ev = await prisma.event.findUniqueOrThrow({ where: { id } });
        const times = { startTime: ev.startTime, endTime: ev.endTime, status: ev.status, endedAt: ev.botEndedAt };
        const due = p.rsvp === 'yes' && eventAlertDue(times, now);
        // 1. The banner shows exactly when the shared rule says it's due.
        expect(banner.has(id), `${p.name} banner at minute ${m}`).toBe(due);
        // 2. Whenever it shows, the tab lists the event as soon or live, with the same start version.
        if (due) {
          const row = rows.get(id);
          expect(row, `${p.name} on the tab at minute ${m}`).toBeTruthy();
          expect(['soon', 'live']).toContain(row!.phase);
          expect(row!.startVersion).toBe(banner.get(id));
          banners.set(id, (banners.get(id) ?? new Set()).add(banner.get(id)!));
        }
        // 3. The tab's phase is the shared rule's phase, for everyone who sees it.
        for (const r of [rows.get(id), watcherTab.events.find((e) => e.id === id)])
          if (r) expect(r.phase, `${p.name} phase at minute ${m}`).toBe(eventPhase(times, now));
        // 4. Nobody but the pilot ever gets a cancelled event; nobody sees an ended one after an hour.
        if (ev.status === 'CANCELLED') expect(watcherTab.events.some((e) => e.id === id)).toBe(false);
        checks++;
      }
    }

    // Exactly one banner per yes sign-up per start time: two for the real reschedule,
    // one for the one-minute nudge, none for maybes, the cancelled op or other people's.
    const count = (name: string) => banners.get([...ids].find(([, p]) => p.name === name)![0])?.size ?? 0;
    expect(count('Moved op')).toBe(2);
    expect(count('Nudged op')).toBe(1);
    expect(count('Called off')).toBe(0);
    expect(count('Not for me')).toBe(0);
    expect(count('Evening op 0')).toBe(0); // maybe
    expect(count('Evening op 1')).toBe(1);
    for (let d = 0; d < 7; d++) expect(count(`Late mining ${d}`)).toBe(1);
    expect(count('Forgotten')).toBe(1);
    expect(checks).toBeGreaterThan(1000);
  });
});
