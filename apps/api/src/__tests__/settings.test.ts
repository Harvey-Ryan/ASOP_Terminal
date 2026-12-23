import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
type TestAgent = ReturnType<typeof request.agent>;
import { PrismaClient } from '@prisma/client';
import { createServer } from '../server/app.js';
import { createUser, createGuild, createGuildSettings } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();

afterEach(() => {
  vi.restoreAllMocks();
});

async function makeManagerAgent(guildDiscordId: string): Promise<[TestAgent, string]> {
  const user = await createUser();
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [guildDiscordId] });
  return [agent, user.id];
}

// ── GuildSettings role field round-trips (Prisma) ──────────────────────────
// Verify the JSON-as-String fields behave correctly at the Prisma layer.

describe('GuildSettings JSON role fields — Prisma queries', () => {
  it('eventCreatorRoles defaults to an empty array', async () => {
    const guild = await createGuild();
    const settings = await createGuildSettings(guild.id);

    const row = await prisma.guildSettings.findUnique({
      where: { id: settings.id },
      select: { eventCreatorRoles: true },
    });
    expect(JSON.parse(row!.eventCreatorRoles)).toEqual([]);
  });

  it('eventCreatorRoles round-trips via Prisma update / findUnique', async () => {
    const guild = await createGuild();
    const settings = await createGuildSettings(guild.id);
    const roles = ['111111111111111111', '222222222222222222'];

    await prisma.guildSettings.update({
      where: { id: settings.id },
      data: { eventCreatorRoles: JSON.stringify(roles) },
    });

    const row = await prisma.guildSettings.findUnique({
      where: { id: settings.id },
      select: { eventCreatorRoles: true },
    });
    expect(JSON.parse(row!.eventCreatorRoles)).toEqual(roles);
  });

  it('moduleEditorRoles round-trips via Prisma update / findUnique', async () => {
    const guild = await createGuild();
    const settings = await createGuildSettings(guild.id);
    const roles = ['333333333333333333'];

    await prisma.guildSettings.update({
      where: { id: settings.id },
      data: { moduleEditorRoles: JSON.stringify(roles) },
    });

    const row = await prisma.guildSettings.findUnique({
      where: { id: settings.id },
      select: { moduleEditorRoles: true },
    });
    expect(JSON.parse(row!.moduleEditorRoles)).toEqual(roles);
  });

  it('viewerRoles round-trips via Prisma update / findUnique', async () => {
    const guild = await createGuild();
    const settings = await createGuildSettings(guild.id);
    const roles = ['444444444444444444', '555555555555555555', '666666666666666666'];

    await prisma.guildSettings.update({
      where: { id: settings.id },
      data: { viewerRoles: JSON.stringify(roles) },
    });

    const row = await prisma.guildSettings.findUnique({
      where: { id: settings.id },
      select: { viewerRoles: true },
    });
    expect(JSON.parse(row!.viewerRoles)).toEqual(roles);
  });

  it('all three role fields are independent — writing one does not corrupt others', async () => {
    const guild = await createGuild();
    const settings = await createGuildSettings(guild.id);

    await prisma.guildSettings.update({
      where: { id: settings.id },
      data: {
        eventCreatorRoles: JSON.stringify(['r1']),
        moduleEditorRoles: JSON.stringify(['r2']),
        viewerRoles: JSON.stringify(['r3']),
      },
    });

    const row = await prisma.guildSettings.findUnique({
      where: { id: settings.id },
      select: { eventCreatorRoles: true, moduleEditorRoles: true, viewerRoles: true },
    });

    expect(JSON.parse(row!.eventCreatorRoles)).toEqual(['r1']);
    expect(JSON.parse(row!.moduleEditorRoles)).toEqual(['r2']);
    expect(JSON.parse(row!.viewerRoles)).toEqual(['r3']);
  });
});

// ── GET /api/guilds/:guildId/settings ──────────────────────────────────────

describe('GET /:guildId/settings', () => {
  it('returns 401 without session', async () => {
    const res = await request(app).get('/api/guilds/any/settings');
    expect(res.status).toBe(401);
  });

  it('returns 403 when user is not a guild manager', async () => {
    const guild = await createGuild();
    const user = await createUser();
    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });

    const res = await agent.get(`/api/guilds/${guild.guildId}/settings`);
    expect(res.status).toBe(403);
  });

  it('returns default empty role arrays for a fresh guild (no settings row yet)', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);

    const res = await agent.get(`/api/guilds/${guild.guildId}/settings`);
    expect(res.status).toBe(200);
    expect(res.body.data.eventCreatorRoles).toEqual([]);
    expect(res.body.data.moduleEditorRoles).toEqual([]);
    expect(res.body.data.viewerRoles).toEqual([]);
    expect(res.body.data.forumChannelId).toBeNull();
    expect(res.body.data.voiceCategoryId).toBeNull();
  });

  it('returns stored role arrays correctly', async () => {
    const guild = await createGuild();
    const settings = await createGuildSettings(guild.id);
    await prisma.guildSettings.update({
      where: { id: settings.id },
      data: {
        eventCreatorRoles: JSON.stringify(['ec-1']),
        viewerRoles: JSON.stringify(['vr-1', 'vr-2']),
      },
    });

    const [agent] = await makeManagerAgent(guild.guildId);
    const res = await agent.get(`/api/guilds/${guild.guildId}/settings`);

    expect(res.status).toBe(200);
    expect(res.body.data.eventCreatorRoles).toEqual(['ec-1']);
    expect(res.body.data.viewerRoles).toEqual(['vr-1', 'vr-2']);
  });
});

// ── PATCH /api/guilds/:guildId/settings ────────────────────────────────────

describe('PATCH /:guildId/settings', () => {
  it('writes and reads back eventCreatorRoles', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);
    const roles = ['role-a', 'role-b'];

    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({ eventCreatorRoles: roles });

    expect(res.status).toBe(200);
    expect(res.body.data.eventCreatorRoles).toEqual(roles);

    const get = await agent.get(`/api/guilds/${guild.guildId}/settings`);
    expect(get.body.data.eventCreatorRoles).toEqual(roles);
  });

  it('writes and reads back moduleEditorRoles', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);
    const roles = ['mod-role-1'];

    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({ moduleEditorRoles: roles });

    expect(res.status).toBe(200);
    expect(res.body.data.moduleEditorRoles).toEqual(roles);
  });

  it('writes and reads back viewerRoles', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);
    const roles = ['viewer-role-1', 'viewer-role-2', 'viewer-role-3'];

    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({ viewerRoles: roles });

    expect(res.status).toBe(200);
    expect(res.body.data.viewerRoles).toEqual(roles);
  });

  it('writes and reads back forumChannelId and voiceCategoryId', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);

    const res = await agent
      .patch(`/api/guilds/${guild.guildId}/settings`)
      .send({ forumChannelId: '100000000000000001', voiceCategoryId: '100000000000000002' });

    expect(res.status).toBe(200);
    expect(res.body.data.forumChannelId).toBe('100000000000000001');
    expect(res.body.data.voiceCategoryId).toBe('100000000000000002');
  });

  it('writes and reads back the StarStrings channel (v1.35.0)', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);
    const res = await agent
      .patch(`/api/guilds/${guild.guildId}/settings`)
      .send({ starStringsChannelId: '100000000000000003' });
    expect(res.status).toBe(200);
    expect(res.body.data.starStringsChannelId).toBe('100000000000000003');
    const cleared = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({ starStringsChannelId: null });
    expect(cleared.body.data.starStringsChannelId).toBeNull();
  });

  it('automatic push-to-talk: off by default, saved, checked, managers only (v1.84.0)', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);
    const url = `/api/guilds/${guild.guildId}/settings`;
    expect((await agent.get(url)).body.data).toMatchObject({
      pttAutoEnabled: false,
      pttThreshold: 10,
      pttChannelIds: [],
      pttEventVcs: false,
    });
    const id = '100000000000000007';
    const saved = await agent
      .patch(url)
      .send({ pttAutoEnabled: true, pttThreshold: 15, pttChannelIds: [id, id], pttEventVcs: true });
    const want = { pttAutoEnabled: true, pttThreshold: 15, pttChannelIds: [id], pttEventVcs: true };
    expect(saved.body.data).toMatchObject(want);
    expect((await agent.get(url)).body.data).toMatchObject(want);

    for (const bad of [{ pttThreshold: 1 }, { pttThreshold: 100 }, { pttThreshold: 2.5 }, { pttChannelIds: ['../1'] }])
      expect((await agent.patch(url).send(bad)).status).toBe(400);

    const member = await createUser();
    const other = request.agent(app);
    await other.post('/test/login').send({ userId: member.id, managedGuildIds: [] });
    expect((await other.patch(url).send({ pttAutoEnabled: false })).status).toBe(403);
  });

  it('patches all five fields in a single request — all round-trip correctly', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);

    const payload = {
      forumChannelId: '900000000000000001',
      voiceCategoryId: '900000000000000002',
      eventCreatorRoles: ['ec-role-1', 'ec-role-2'],
      moduleEditorRoles: ['me-role-1'],
      viewerRoles: ['vr-role-1', 'vr-role-2', 'vr-role-3'],
    };

    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send(payload);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject(payload);

    const get = await agent.get(`/api/guilds/${guild.guildId}/settings`);
    expect(get.body.data).toMatchObject(payload);
  });

  it('overwrites roles with empty array (clearing them)', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);

    await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({
      eventCreatorRoles: ['role-to-clear'],
    });
    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({
      eventCreatorRoles: [],
    });

    expect(res.status).toBe(200);
    expect(res.body.data.eventCreatorRoles).toEqual([]);
  });

  it('returns 403 when non-manager tries to set moduleEditorRoles', async () => {
    const guild = await createGuild();
    const user = await createUser();
    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });

    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({ moduleEditorRoles: ['some-role'] });

    expect(res.status).toBe(403);
  });

  it('returns 403 when non-manager tries to set viewerRoles', async () => {
    const guild = await createGuild();
    const user = await createUser();
    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });

    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({ viewerRoles: ['some-role'] });

    expect(res.status).toBe(403);
  });

  // Org notices for the game (v1.77.0).
  it('saves the in-game notice cleaned for the game, its end time and the hangout', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);
    const until = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const res = await agent
      .patch(`/api/guilds/${guild.guildId}/settings`)
      .send({ gameNotice: '  “Mining op” — Saturday 🚀 {8 PM} ', gameNoticeUntil: until, gameHangout: 'levski' });
    expect(res.status).toBe(200);
    expect(res.body.data.gameNotice).toBe('"Mining op" - Saturday 8 PM');
    expect(res.body.data.gameNoticeUntil).toBe(until);
    expect(res.body.data.gameHangout).toBe('Levski (Nyx)');
    const get = await agent.get(`/api/guilds/${guild.guildId}/settings`);
    expect(get.body.data.gameNotice).toBe(res.body.data.gameNotice);

    const cleared = await agent
      .patch(`/api/guilds/${guild.guildId}/settings`)
      .send({ gameNotice: '', gameNoticeUntil: null, gameHangout: null });
    expect(cleared.body.data).toMatchObject({ gameNotice: null, gameNoticeUntil: null, gameHangout: null });
  });

  it('refuses a notice with nothing the game can show, a station not on the list, or more than 30 days', async () => {
    const guild = await createGuild();
    const [agent] = await makeManagerAgent(guild.guildId);
    const url = `/api/guilds/${guild.guildId}/settings`;
    await agent.patch(url).send({ gameNotice: '🚀🚀' }).expect(400);
    await agent.patch(url).send({ gameHangout: 'My Base' }).expect(400);
    // Two stations are called Nyx Gateway: the bare name is not enough.
    await agent.patch(url).send({ gameHangout: 'Nyx Gateway' }).expect(400);
    await agent
      .patch(url)
      .send({ gameNoticeUntil: new Date(Date.now() + 40 * 86_400_000).toISOString() })
      .expect(400);
    await agent.patch(url).send({ gameNoticeUntil: 'soon' }).expect(400);
  });

  it('returns 403 when a non-manager tries to set the in-game notice', async () => {
    const guild = await createGuild();
    const user = await createUser();
    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });
    const res = await agent.patch(`/api/guilds/${guild.guildId}/settings`).send({ gameNotice: 'Hi' });
    expect(res.status).toBe(403);
  });
});

// ── Permission checks using role-based access ──────────────────────────────

describe('Role-based event access (assertEventViewer)', () => {
  it('allows a user with a configured viewerRole to list events', async () => {
    const guild = await createGuild();
    const user = await createUser();
    const settings = await createGuildSettings(guild.id);
    const viewerRoleId = 'viewer-snowflake-999';
    await prisma.guildSettings.update({
      where: { id: settings.id },
      data: { viewerRoles: JSON.stringify([viewerRoleId]) },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify({ user: { id: user.discordId, username: 'u' }, roles: [viewerRoleId] }), {
            status: 200,
          }),
      ),
    );

    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });

    const res = await agent.get(`/api/guilds/${guild.guildId}/events`);
    expect(res.status).toBe(200);
  });

  it('blocks a user whose roles do not match any configured role', async () => {
    const guild = await createGuild();
    const user = await createUser();
    await createGuildSettings(guild.id);

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(
          async () =>
            new Response(
              JSON.stringify({ user: { id: user.discordId, username: 'u' }, roles: ['unrelated-role-id'] }),
              { status: 200 },
            ),
        ),
    );

    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });

    const res = await agent.get(`/api/guilds/${guild.guildId}/events`);
    expect(res.status).toBe(403);
  });
});
