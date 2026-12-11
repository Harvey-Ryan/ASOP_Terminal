// v1.75.0: parties from the desktop app (docs/features/desktop/parties.md).
// Codes, private parties and requests, invites, squads and leads, the lead
// passing on, taking out (new code), the heartbeat (gone, dropped, vitals),
// ending, the switch and old tokens.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { DESKTOP_SCOPES, type DesktopPartyDto, type DesktopPartyWriteDto } from '@dem/shared';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { resetDesktopAccessCache } from '../lib/desktopHome.js';
import { resetPartyLimits } from '../lib/desktopParty.js';
import { createUser, createGuild, createGuildSettings } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const SEC = 1000;

beforeEach(() => {
  vi.stubEnv('DESKTOP_PARTIES', 'on');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetDiscordRest();
  resetUserGuilds();
  resetDesktopAccessCache();
  resetPartyLimits();
});

let n = 0;
async function person(name: string) {
  const user = await createUser({
    discordId: String(800000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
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

/** H: lead, mate, third (viewers), plain (no viewer role). O: other (elsewhere). */
async function world() {
  const H = await createGuild({ name: 'Host' });
  const O = await createGuild({ name: 'Other' });
  await createGuildSettings(H.id, { viewerRoles: '["h-view"]', allianceTag: 'HST' });
  await createGuildSettings(O.id, { viewerRoles: '["o-view"]' });
  const lead = await person('Lead');
  const mate = await person('Mate');
  const third = await person('Third');
  const plain = await person('Plain');
  const other = await person('Other');
  fakeDiscord(
    {
      [H.guildId]: {
        members: { [lead.id]: ['h-view'], [mate.id]: ['h-view'], [third.id]: ['h-view'], [plain.id]: [] },
      },
      [O.guildId]: { members: { [other.id]: ['o-view'] } },
    },
    Object.fromEntries([lead, mate, third, plain, other].map((p) => [p.id, p.name])),
  );
  const t = {
    lead: await linkDevice(lead),
    mate: await linkDevice(mate),
    third: await linkDevice(third),
    plain: await linkDevice(plain),
    other: await linkDevice(other),
  };
  return { lead, mate, third, plain, other, t };
}

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
const call = (token: string, method: Method, path: string, body?: object) => {
  const r = request(app)[method](`/api/desktop${path}`).set(auth(token));
  return body ? r.send(body) : r;
};
const write = async (token: string, method: Method, path: string, body?: object, status = 200) =>
  (await call(token, method, path, body).expect(status)).body.data as DesktopPartyWriteDto;
const state = async (token: string) => (await call(token, 'get', '/party').expect(200)).body.data as DesktopPartyDto;

describe('parties', () => {
  it('are off unless DESKTOP_PARTIES=on, before any sign-in check', async () => {
    vi.stubEnv('DESKTOP_PARTIES', '');
    expect((await request(app).get('/api/desktop/party').expect(404)).body.code).toBe('not_enabled');
  });

  it('a party is made with a code anyone can join with; members see each other', async () => {
    const w = await world();
    const made = await write(w.t.lead, 'post', '/party');
    expect(made.done).toBe('new');
    const code = made.state.party!.code;
    expect(code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    expect(made.state.party).toMatchObject({ youLead: true, private: false, max: 12, leadSquad: '' });

    const joined = await write(w.t.mate, 'post', '/party/join', { code: code.replace('-', '').toLowerCase() });
    expect(joined.done).toBe('joined');
    expect(joined.state.party!.members.map((m) => [m.username, m.leader, m.you, m.state])).toEqual([
      ['Lead', true, false, 'online'],
      ['Mate', false, true, 'online'],
    ]);
    expect((await write(w.t.mate, 'post', '/party/join', { code })).done).toBe('already');
    expect((await call(w.t.third, 'post', '/party/join', { code: 'nope' }).expect(400)).body.code).toBe('bad_request');
    expect((await call(w.t.third, 'post', '/party/join', { code: 'ZZZ-ZZZ' }).expect(404)).body.code).toBe('gone');
    // Someone not in any party: no party, no asks.
    expect(await state(w.t.other)).toMatchObject({ party: null, asks: [], beatMs: 10_000 });
  });

  it('a full party lets nobody else in', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    const party = await prisma.party.findUniqueOrThrow({ where: { code: code.replace('-', '') } });
    for (let i = 0; i < 11; i++)
      await prisma.partyMember.create({ data: { discordId: `90000000${i}`, partyId: party.id, username: `P${i}` } });
    await call(w.t.mate, 'post', '/party/join', { code }).expect(409);
  });

  it('a private party: joining asks the leader, who lets them in; notes are sent once', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party', { private: true })).state.party!.code;
    expect((await write(w.t.mate, 'post', '/party/join', { code })).done).toBe('asked');
    const asks = (await state(w.t.lead)).asks;
    expect(asks).toEqual([expect.objectContaining({ kind: 'request', fromId: w.mate.id, fromName: 'Mate' })]);
    // Only the leader answers a request.
    await call(w.t.mate, 'post', `/party/asks/${asks[0]!.id}`, { yes: true }).expect(403);
    expect((await write(w.t.lead, 'post', `/party/asks/${asks[0]!.id}`, { yes: true })).done).toBe('let-in');
    const mine = await state(w.t.mate);
    expect(mine.party!.code).toBe(code);
    expect(mine.asks).toEqual([expect.objectContaining({ kind: 'yes', fromName: 'Lead' })]);
    expect((await state(w.t.mate)).asks).toEqual([]);

    // A "no" is a note too; an answered request is gone.
    await write(w.t.third, 'post', '/party/join', { code });
    const req2 = (await state(w.t.lead)).asks[0]!;
    expect((await write(w.t.lead, 'post', `/party/asks/${req2.id}`, { yes: false })).done).toBe('no');
    expect((await state(w.t.third)).asks).toEqual([expect.objectContaining({ kind: 'no' })]);
    await call(w.t.lead, 'post', `/party/asks/${req2.id}`, { yes: true }).expect(404);
  });

  it('the leader sets squads and one lead per squad, and hands over the lead', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await write(w.t.mate, 'post', '/party/join', { code });
    await write(w.t.third, 'post', '/party/join', { code });
    const m = (p: { discordId: string }) => `/party/members/${p.discordId}`;

    await call(w.t.mate, 'patch', m(w.third.user), { squad: 'A' }).expect(403);
    await call(w.t.lead, 'patch', m(w.mate.user), { squadLead: true }).expect(400); // no squad yet
    await call(w.t.lead, 'patch', m(w.mate.user), { squad: 'Z' }).expect(400);
    await write(w.t.lead, 'patch', m(w.mate.user), { squad: 'A', squadLead: true });
    await write(w.t.lead, 'patch', m(w.third.user), { squad: 'A', squadLead: true });
    let members = (await state(w.t.mate)).party!.members;
    expect(members.filter((x) => x.squadLead).map((x) => x.username)).toEqual(['Third']);
    expect((await state(w.t.third)).party!.leadSquad).toBe('A');
    // A new squad ends the lead.
    await write(w.t.lead, 'patch', m(w.third.user), { squad: 'B' });
    members = (await state(w.t.mate)).party!.members;
    expect(members.find((x) => x.username === 'Third')).toMatchObject({ squad: 'B', squadLead: false });

    await write(w.t.lead, 'patch', m(w.mate.user), { leader: true });
    expect((await state(w.t.mate)).party).toMatchObject({ youLead: true, leaderId: w.mate.id });
    await call(w.t.lead, 'patch', m(w.third.user), { squad: 'C' }).expect(403);
  });

  it('taking someone out tells them and gives the party a new code', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await write(w.t.mate, 'post', '/party/join', { code });
    await call(w.t.lead, 'delete', `/party/members/${w.lead.id}`).expect(400);
    await call(w.t.lead, 'delete', `/party/members/${w.third.id}`).expect(404);
    const out = await write(w.t.lead, 'delete', `/party/members/${w.mate.id}`);
    expect(out.state.party!.code).not.toBe(code);
    expect(out.state.party!.members).toHaveLength(1);
    const theirs = await state(w.t.mate);
    expect(theirs).toMatchObject({ party: null, asks: [expect.objectContaining({ kind: 'out', fromName: 'Lead' })] });
    await call(w.t.mate, 'post', '/party/join', { code }).expect(404);
  });

  it('a leader who leaves hands over to whoever joined first; the last one out ends it', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await write(w.t.mate, 'post', '/party/join', { code });
    await write(w.t.third, 'post', '/party/join', { code });
    expect((await write(w.t.lead, 'post', '/party/leave')).done).toBe('left');
    expect((await state(w.t.third)).party).toMatchObject({ leaderId: w.mate.id });
    await write(w.t.mate, 'post', '/party/leave');
    await write(w.t.third, 'post', '/party/leave');
    expect(await prisma.party.count()).toBe(0);
    expect((await write(w.t.third, 'post', '/party/leave')).done).toBe('none');
  });

  it('the heartbeat: online, away, vitals for the party only; gone after 45 s, out after 15 min', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await write(w.t.mate, 'post', '/party/join', { code });
    await call(w.t.mate, 'put', '/party/beat', { away: true, vitals: { health: 61.4, oxygen: 20, money: 9 } }).expect(
      200,
    );
    const seen = (await state(w.t.lead)).party!.members.find((m) => m.username === 'Mate')!;
    expect(seen).toMatchObject({ state: 'away', vitals: { health: 61, oxygen: 20 } });
    // A beat without vitals empties them.
    await call(w.t.mate, 'put', '/party/beat', { away: false }).expect(200);
    expect((await state(w.t.lead)).party!.members.find((m) => m.username === 'Mate')!.vitals).toBeNull();
    await call(w.t.mate, 'put', '/party/beat', {}).expect(400);

    await call(w.t.mate, 'put', '/party/beat', { away: false, vitals: { fuel: 5 } }).expect(200);
    await prisma.partyMember.update({
      where: { discordId: w.mate.id },
      data: { lastSeen: new Date(Date.now() - 50 * SEC) },
    });
    const gone = (await state(w.t.lead)).party!.members.find((m) => m.username === 'Mate')!;
    expect(gone).toMatchObject({ state: 'gone', goneMinutes: 0, vitals: null });

    // The leader gone 15 minutes: out, and the lead passes on.
    await prisma.partyMember.update({
      where: { discordId: w.lead.id },
      data: { lastSeen: new Date(Date.now() - 16 * 60 * SEC) },
    });
    await call(w.t.mate, 'put', '/party/beat', { away: false }).expect(200);
    const after = await state(w.t.mate);
    expect(after.party!.members.map((m) => m.username)).toEqual(['Mate']);
    expect(after.party!.youLead).toBe(true);
    expect((await state(w.t.lead)).party).toBeNull();
    // Out of a party, a beat changes nothing.
    expect((await call(w.t.third, 'put', '/party/beat', { away: false }).expect(200)).body.data.party).toBeNull();
  });

  it('invites go to people in your servers; yes moves them into your party', async () => {
    const w = await world();
    await write(w.t.lead, 'post', '/party');
    await write(w.t.third, 'post', '/party'); // Third leads a party of their own
    expect((await call(w.t.lead, 'post', '/party/invites', { discordId: w.other.id }).expect(404)).body.code).toBe(
      'gone',
    );
    expect((await write(w.t.lead, 'post', '/party/invites', { discordId: w.third.id })).done).toBe('invited');
    await call(w.t.mate, 'post', '/party/invites', { discordId: w.third.id }).expect(400); // not in a party
    const invite = (await state(w.t.third)).asks.find((a) => a.kind === 'invite')!;
    expect(invite).toMatchObject({ fromId: w.lead.id, fromName: 'Lead' });
    await call(w.t.mate, 'post', `/party/asks/${invite.id}`, { yes: true }).expect(404);
    const yes = await write(w.t.third, 'post', `/party/asks/${invite.id}`, { yes: true });
    expect(yes.done).toBe('joined');
    expect(yes.state.party!.members.map((m) => m.username)).toEqual(['Lead', 'Third']);
    expect(await prisma.party.count()).toBe(1); // Third's own party ended as they left it

    // A private party: only its leader invites.
    await write(w.t.lead, 'patch', '/party', { private: true });
    await call(w.t.third, 'post', '/party/invites', { discordId: w.mate.id }).expect(403);
    expect((await write(w.t.lead, 'post', '/party/invites', { discordId: w.third.id })).done).toBe('already');
  });

  it('the leader ends the party for everyone, who get a note', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await write(w.t.mate, 'post', '/party/join', { code });
    await call(w.t.mate, 'post', '/party/end').expect(403);
    expect((await write(w.t.lead, 'post', '/party/end')).done).toBe('ended');
    expect(await state(w.t.mate)).toMatchObject({ party: null, asks: [expect.objectContaining({ kind: 'ended' })] });
    expect(await prisma.party.count()).toBe(0);
  });

  it('crew calls and emotes reach the party; an emote to one member reaches only them', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await write(w.t.mate, 'post', '/party/join', { code });
    await write(w.t.third, 'post', '/party/join', { code });
    const top = (await state(w.t.third)).eventsTop;
    expect(top).toBe(0);

    const sent = (await call(w.t.lead, 'post', '/party/calls', { kind: 'call', what: 'form-up' }).expect(200)).body
      .data;
    expect(sent.heard).toBe(2);
    resetPartyLimits();
    await call(w.t.mate, 'post', '/party/calls', { kind: 'emote', what: 'o7', to: w.lead.id }).expect(200);
    const seenBy = async (t: string) =>
      ((await call(t, 'get', '/party?since=0').expect(200)).body.data as DesktopPartyDto).events.map(
        (e) => `${e.fromName}:${e.what}${e.toYou ? ':to-you' : ''}${e.you ? ':you' : ''}`,
      );
    expect(await seenBy(w.t.lead)).toEqual(['Lead:form-up:you', 'Mate:o7:to-you']);
    expect(await seenBy(w.t.mate)).toEqual(['Lead:form-up', 'Mate:o7:you']);
    expect(await seenBy(w.t.third)).toEqual(['Lead:form-up']);
    // No since: no events (an app starting up doesn't replay old calls); since = the newest: nothing new.
    const plain = await state(w.t.third);
    expect(plain.events).toEqual([]);
    expect((await call(w.t.third, 'get', `/party?since=${plain.eventsTop}`)).body.data.events).toEqual([]);
    // The beat carries them too.
    resetPartyLimits();
    await call(w.t.lead, 'post', '/party/calls', { kind: 'call', what: 'hold' }).expect(200);
    const beat = (await call(w.t.third, 'put', '/party/beat', { away: false, since: plain.eventsTop }).expect(200)).body
      .data as DesktopPartyDto;
    expect(beat.events.map((e) => e.what)).toEqual(['hold']);

    resetPartyLimits();
    await call(w.t.lead, 'post', '/party/calls', { kind: 'call', what: 'o7' }).expect(400); // not a crew call
    await call(w.t.lead, 'post', '/party/calls', { kind: 'call', what: 'hold', to: w.mate.id }).expect(400);
    await call(w.t.lead, 'post', '/party/calls', { kind: 'emote', what: 'gg', to: w.other.id }).expect(404);
    await call(w.t.other, 'post', '/party/calls', { kind: 'emote', what: 'gg' }).expect(400); // no party
    // One call per 2 seconds (refused ones don't count).
    await call(w.t.lead, 'post', '/party/calls', { kind: 'emote', what: 'gg' }).expect(200);
    expect((await call(w.t.lead, 'post', '/party/calls', { kind: 'emote', what: 'gg' })).status).toBe(429);
  });

  it('callouts: the leader to everyone or a squad, a squad lead to their own squad only', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await write(w.t.mate, 'post', '/party/join', { code });
    await write(w.t.third, 'post', '/party/join', { code });
    await write(w.t.lead, 'patch', `/party/members/${w.mate.id}`, { squad: 'A', squadLead: true });
    await write(w.t.lead, 'patch', `/party/members/${w.third.id}`, { squad: 'B' });

    expect(
      (await call(w.t.lead, 'post', '/party/callouts', { what: 'move-out', to: 'B' }).expect(200)).body.data.heard,
    ).toBe(1);
    resetPartyLimits();
    await call(w.t.mate, 'post', '/party/callouts', { what: 'hold', to: 'B' }).expect(403); // not their squad
    await call(w.t.third, 'post', '/party/callouts', { what: 'hold', to: 'B' }).expect(403); // not a lead
    await call(w.t.mate, 'post', '/party/callouts', { what: 'hold', to: 'A' }).expect(200);
    resetPartyLimits();
    await call(w.t.lead, 'post', '/party/callouts', { what: 'nope', to: 'all' }).expect(400);
    await call(w.t.lead, 'post', '/party/callouts', { what: 'regroup', to: 'all' }).expect(200);

    const got = async (t: string) =>
      ((await call(t, 'get', '/party?since=0').expect(200)).body.data as DesktopPartyDto).events.map(
        (e) => `${e.what}>${e.toSquad}`,
      );
    expect(await got(w.t.third)).toEqual(['move-out>B', 'regroup>all']);
    expect(await got(w.t.mate)).toEqual(['hold>A', 'regroup>all']);
    expect(await got(w.t.lead)).toEqual(['move-out>B', 'regroup>all']);
  });

  it('calls older than 2 minutes, or from before you joined, are never sent', async () => {
    const w = await world();
    const code = (await write(w.t.lead, 'post', '/party')).state.party!.code;
    await call(w.t.lead, 'post', '/party/calls', { kind: 'call', what: 'gg' }).expect(200);
    await write(w.t.mate, 'post', '/party/join', { code });
    expect((await call(w.t.mate, 'get', '/party?since=0')).body.data.events).toEqual([]);
    await prisma.partyEvent.updateMany({ data: { at: new Date(Date.now() - 3 * 60 * SEC) } });
    expect((await call(w.t.lead, 'get', '/party?since=0')).body.data.events).toEqual([]);
  });

  it('tokens from before parties are asked to sign in again', async () => {
    const w = await world();
    await prisma.desktopToken.updateMany({
      where: { userId: w.lead.user.id },
      data: { scopes: JSON.stringify(DESKTOP_SCOPES.filter((s) => !s.startsWith('party:'))) },
    });
    for (const r of [await call(w.t.lead, 'get', '/party'), await call(w.t.lead, 'post', '/party')]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('missing_scope');
    }
  });
});
