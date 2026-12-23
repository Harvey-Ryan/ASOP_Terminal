// v1.21.1: a server's tournaments are for people who can see its events.
import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import { createServer } from '../server/app.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { prisma } from '../lib/prisma.js';
import { createUser, createGuild, createGuildSettings } from './factories.js';

const app = createServer();
const prevToken = process.env['DISCORD_TOKEN'];
afterEach(() => {
  vi.unstubAllGlobals();
  if (prevToken === undefined) delete process.env['DISCORD_TOKEN'];
  else process.env['DISCORD_TOKEN'] = prevToken;
});

function discordRoles(roles: string[]) {
  resetDiscordRest();
  process.env['DISCORD_TOKEN'] = 'test-token';
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ user: { id: 'x' }, roles }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
}

async function setup(enabled = true, tournamentHideElo = false) {
  const g = await createGuild({ guildId: String(Date.now()) + String(Math.floor(Math.random() * 1000)) });
  await createGuildSettings(g.id, {
    viewerRoles: JSON.stringify(['viewer']),
    tournamentsEnabled: enabled,
    tournamentHideElo,
  });
  const login = async (managed: string[]) => {
    const user = await createUser();
    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: managed });
    return agent;
  };
  const t = await prisma.tournament.create({
    data: { guildId: g.guildId, name: 'Cup', status: 'REGISTRATION', size: 8, createdById: 'x' },
  });
  return { g: g.guildId, t: t.id, officer: await login([g.guildId]), member: await login([]) };
}

const reads = (g: string, t: string) =>
  [
    `tournaments`,
    `tournaments/rankings`,
    `tournaments/seasons`,
    `tournaments/players/1/history`,
    `tournaments/${t}`,
    `tournaments/${t}/elo-summary`,
  ].map((p) => `/api/guilds/${g}/${p}`);

describe('Tournament access', () => {
  it('members of the server can read and sign up; outsiders cannot', async () => {
    const { g, t, member } = await setup();
    discordRoles([]);
    for (const url of reads(g, t)) await member.get(url).expect(403);
    await member.post(`/api/guilds/${g}/tournaments/${t}/register`).send({}).expect(403);
    await member.delete(`/api/guilds/${g}/tournaments/${t}/register`).expect(403);
    expect(await prisma.tournamentParticipant.count({ where: { tournamentId: t } })).toBe(0);

    discordRoles(['viewer']);
    for (const url of reads(g, t)) {
      const res = await member.get(url);
      expect([200, 404], url).toContain(res.status); // 404: no such player / rating yet
    }
    await member.get(`/api/guilds/${g}/tournaments`).expect(200);
    await member.get(`/api/guilds/${g}/tournaments/${t}`).expect(200);
  });

  it('switched off: hidden from members, still there for managers', async () => {
    const { g, officer, member } = await setup(false);
    discordRoles(['viewer']);
    await member.get(`/api/guilds/${g}/tournaments`).expect(404);
    await officer.get(`/api/guilds/${g}/tournaments`).expect(200);
  });

  // v1.70.0: the website read "Hide tournament ELO" from the officer-only
  // settings route, so members never got it and saw every rating.
  it('Hide tournament ELO: the ELO routes refuse everyone; members learn it from my-permissions', async () => {
    const { g, t, officer, member } = await setup(true, true);
    discordRoles(['viewer']);
    const season = await prisma.tournamentSeason.create({
      data: { guildId: g, name: 'S1' },
    });
    await prisma.tournamentPlayerRating.create({
      data: { guildId: g, discordId: '1', displayName: 'Ace', rating: 1350 },
    });
    const eloRoutes = [
      `tournaments/rankings`,
      `tournaments/seasons/${season.id}/standings`,
      `tournaments/players/1/history`,
      `tournaments/${t}/elo-summary`,
    ].map((p) => `/api/guilds/${g}/${p}`);
    for (const agent of [member, officer]) {
      for (const url of eloRoutes) {
        const res = await agent.get(url);
        expect(res.status, url).toBe(403);
        expect(res.body.code, url).toBe('elo_hidden');
        expect(JSON.stringify(res.body), url).not.toContain('1350');
      }
    }
    // The rest of the tournament pages still work.
    await member.get(`/api/guilds/${g}/tournaments`).expect(200);
    await member.get(`/api/guilds/${g}/tournaments/${t}`).expect(200);

    const perms = await member.get(`/api/guilds/${g}/my-permissions`).expect(200);
    expect(perms.body.data.tournamentHideElo).toBe(true);
    // Members still can't read the settings themselves.
    await member.get(`/api/guilds/${g}/settings`).expect(403);

    // A manager can still reset the ratings while they are hidden.
    await officer.delete(`/api/guilds/${g}/tournaments/rankings`).expect(200);
    expect(await prisma.tournamentPlayerRating.count({ where: { guildId: g } })).toBe(0);
  });

  it('Hide tournament ELO off: members get the ratings and my-permissions says so', async () => {
    const { g, member } = await setup();
    discordRoles(['viewer']);
    await prisma.tournamentPlayerRating.create({
      data: { guildId: g, discordId: '1', displayName: 'Ace', rating: 1350 },
    });
    const res = await member.get(`/api/guilds/${g}/tournaments/rankings`).expect(200);
    expect(res.body.data.players[0].rating).toBe(1350);
    const perms = await member.get(`/api/guilds/${g}/my-permissions`).expect(200);
    expect(perms.body.data.tournamentHideElo).toBe(false);
  });

  it('signed out: 401; the demo routes are gone', async () => {
    const { g, t, officer } = await setup();
    await request(app).get(`/api/guilds/${g}/tournaments`).expect(401);
    await officer.post(`/api/guilds/${g}/tournaments/demo`).send({}).expect(404);
    await officer.post(`/api/guilds/${g}/tournaments/${t}/demo/participants`).send({}).expect(404);
  });
});
