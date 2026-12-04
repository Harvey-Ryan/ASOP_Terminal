// Standalone DKP auctions are for the server's own people (the v1.21.1 rule).
// Previously anyone signed in could list any server's auctions, bidders and
// bids included, and reach the bid route.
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

async function setup() {
  const g = await createGuild({ guildId: String(Date.now()) + String(Math.floor(Math.random() * 1000)) });
  await createGuildSettings(g.id, { viewerRoles: JSON.stringify(['viewer']), dkpEnabled: true });
  const login = async (managed: string[]) => {
    const user = await createUser();
    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: managed });
    return agent;
  };
  const a = await prisma.auction.create({
    data: {
      guildId: g.guildId,
      title: 'Polaris blueprint',
      startedById: 'x',
      closesAt: new Date(Date.now() + 60 * 60_000),
    },
  });
  await prisma.auctionBid.create({
    data: { auctionId: a.id, userId: 'bidder-1', username: 'SecretBidder', amount: 10, maxBid: 40 },
  });
  return { g: g.guildId, a: a.id, officer: await login([g.guildId]), member: await login([]) };
}

describe('Standalone auction access', () => {
  it('outsiders get 403 and see no bidder; members with the viewer role and managers can read', async () => {
    const { g, a, officer, member } = await setup();

    discordRoles([]);
    const list = await member.get(`/api/guilds/${g}/auctions`);
    expect(list.status).toBe(403);
    expect(JSON.stringify(list.body)).not.toContain('SecretBidder');
    await member.post(`/api/guilds/${g}/auctions/${a}/bid`).send({ maxBid: 5 }).expect(403);
    expect(await prisma.auctionBid.count({ where: { auctionId: a } })).toBe(1);

    discordRoles(['viewer']);
    const ok = await member.get(`/api/guilds/${g}/auctions`).expect(200);
    expect(ok.body.data.map((x: { id: string }) => x.id)).toContain(a);

    await officer.get(`/api/guilds/${g}/auctions`).expect(200);
  });
});
