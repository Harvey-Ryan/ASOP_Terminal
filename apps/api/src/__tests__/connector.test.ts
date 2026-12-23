// Claude connector (v1.83.0): signing in with the MCP SDK's own OAuth client
// against the running API, tokens, who may do what, drafts, pictures.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import sharp from 'sharp';
import { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createEvent, createGuild, createUser } from './factories.js';

// The person's Discord servers (user id → servers they manage), instead of asking Discord.
const manages = new Map<string, string[]>();
vi.mock('../lib/userGuilds.js', async (orig) => ({
  ...(await orig<typeof import('../lib/userGuilds.js')>()),
  getUserGuilds: async (userId: string) =>
    (manages.get(userId) ?? []).map((id) => ({ id, name: id, icon: null, owner: true, permissions: '0' })),
}));

const prisma = new PrismaClient();
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'asop-connector-'));
let app: Express;
let http: HttpServer;
let base: string;
const triggers: string[] = [];
vi.mock('../lib/triggerBot.js', () => ({ triggerBot: (p: string) => void triggers.push(p) }));

const realFetch = globalThis.fetch;
const env = { ...process.env };

beforeAll(async () => {
  process.env['UPLOADS_DIR'] = uploads;
  app = (await import('../server/app.js')).createServer();
  await new Promise<void>((r) => (http = app.listen(0, '127.0.0.1', () => r())));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
beforeEach(() => {
  process.env['CLAUDE_CONNECTOR_ENABLED'] = 'on';
  process.env['WEB_URL'] = base;
  manages.clear();
  triggers.length = 0;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});
afterAll(async () => {
  process.env = env;
  fs.rmSync(uploads, { recursive: true, force: true });
  await new Promise((r) => http.close(r));
});

/** A server in the rollout, and someone signed in to the website who manages it (unless told not to). */
async function person(opts: { manager?: boolean } = {}) {
  const guild = await createGuild();
  process.env['CLAUDE_CONNECTOR_SERVER_IDS'] = guild.guildId;
  const user = await createUser();
  if (opts.manager !== false) manages.set(user.id, [guild.guildId]);
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: null });
  return { guild, user, agent };
}
type Person = Awaited<ReturnType<typeof person>>;

/** Connects the way Claude does: discovery, registering, PKCE, the approval page, the code. */
async function connect(p: Person) {
  let client: unknown, verifier: string, tokens: { access_token: string; refresh_token: string } | undefined;
  let sentTo: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { redirect_uris: [CALLBACK], client_name: 'Claude', token_endpoint_auth_method: 'none' },
    state: () => 'st&te=1',
    clientInformation: () => client as never,
    saveClientInformation: (c) => void (client = c),
    tokens: () => tokens as never,
    saveTokens: (t) => void (tokens = t as never),
    redirectToAuthorization: (u) => void (sentTo = u),
    saveCodeVerifier: (v) => void (verifier = v),
    codeVerifier: () => verifier,
  };
  expect(await auth(provider, { serverUrl: `${base}/api/mcp` })).toBe('REDIRECT');
  const page = new URL(
    (
      await request(base)
        .get(sentTo!.pathname + sentTo!.search)
        .expect(302)
    ).headers['location']!,
  );
  expect(page.origin + page.pathname).toBe(`${base}/dashboard/connect/claude`);
  const req = page.searchParams.get('request')!;
  const pending = await p.agent.get(`/api/me/connector/pending/${req}`).expect(200);
  expect(pending.body.data).toMatchObject({ returnsTo: 'claude.ai', servers: ['Test Guild'] });
  const back = new URL(
    (await p.agent.post('/api/me/connector/answer').send({ request: req, approve: true }).expect(200)).body.data.url,
  );
  expect(back.origin + back.pathname).toBe(CALLBACK);
  expect(back.searchParams.get('state')).toBe('st&te=1');
  const code = back.searchParams.get('code')!;
  expect(await auth(provider, { serverUrl: `${base}/api/mcp`, authorizationCode: code })).toBe('AUTHORIZED');
  return { ...tokens!, code, verifier: verifier!, request: req };
}

async function mcp(token: string) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    return { error: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
  };
  return { c, call };
}
const token = (body: Record<string, string>) =>
  request(app)
    .post('/api/oauth/token')
    .type('form')
    .send({ client_id: 'asop-claude', ...body });
const ping = (t?: string) =>
  request(app)
    .post('/api/mcp')
    .set(t ? { Authorization: `Bearer ${t}` } : {})
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method: 'ping' });

const briefing = {
  objective: 'Get Gabe out.',
  sections: [{ kind: 'text', title: 'Situation', body: '- One\n- Two' }],
};

describe('switch and sign-in', () => {
  it('is off, connections included, unless CLAUDE_CONNECTOR_ENABLED=on', async () => {
    const p = await person();
    const t = await connect(p);
    process.env['CLAUDE_CONNECTOR_ENABLED'] = 'off';
    await ping(t.access_token).expect(404);
    await request(app).get('/.well-known/oauth-authorization-server').expect(404);
    await request(app).get('/api/oauth/authorize').expect(404);
    await token({ grant_type: 'refresh_token', refresh_token: t.refresh_token }).expect(404);
    await p.agent.get('/api/me/connector').expect(404);
  });

  it('answers 401 with where to sign in, and takes neither a cookie nor another kind of token', async () => {
    const p = await person();
    const r = await ping().expect(401);
    expect(r.headers['www-authenticate']).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/api/mcp"`,
    );
    await p.agent.post('/api/mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' }).expect(401);
    await ping('asopd_something').expect(401);
    const t = await connect(p);
    await ping(t.access_token).expect(200);
    await ping(t.refresh_token).expect(401);
    // …and the token opens nothing else.
    await request(app).get('/api/me/connector').set('Authorization', `Bearer ${t.access_token}`).expect(401);
    await request(app).get('/api/desktop/me').set('Authorization', `Bearer ${t.access_token}`).expect(401);
    expect(await prisma.connectorGrant.count({ where: { accessHash: t.access_token } })).toBe(0); // hashed
  });

  it('only ever sends people back to Claude', async () => {
    const q = {
      client_id: 'asop-claude',
      response_type: 'code',
      redirect_uri: CALLBACK,
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
    };
    const go = (over: Record<string, string>) =>
      request(app)
        .get('/api/oauth/authorize')
        .query({ ...q, ...over });
    await go({}).expect(302);
    for (const over of [
      { redirect_uri: 'https://evil.example/cb' },
      { redirect_uri: `${CALLBACK}/../x` },
      { redirect_uri: `${CALLBACK}?x=1` },
      { client_id: 'other' },
      { code_challenge_method: 'plain' },
      { code_challenge: 'short' },
      { resource: 'https://elsewhere.example/api/mcp' },
    ] as Record<string, string>[]) {
      const r = await go(over).expect(400);
      expect(r.headers['location']).toBeUndefined();
    }
    await request(app)
      .post('/api/oauth/register')
      .send({ redirect_uris: [CALLBACK, 'https://evil.example/cb'] })
      .expect(400);
  });

  it('a code works once, with its own verifier; used twice, the connection ends', async () => {
    const p = await person();
    const t = await connect(p);
    await token({
      grant_type: 'authorization_code',
      code: t.code,
      redirect_uri: CALLBACK,
      code_verifier: t.verifier,
    }).expect(400);
    await ping(t.access_token).expect(401);

    // A fresh code with the wrong verifier, or one a minute old.
    const start = async () => {
      const r = await request(app).get('/api/oauth/authorize').query({
        client_id: 'asop-claude',
        response_type: 'code',
        redirect_uri: CALLBACK,
        code_challenge: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU',
        code_challenge_method: 'S256',
      });
      const req = new URL(r.headers['location']!).searchParams.get('request');
      const a = await p.agent.post('/api/me/connector/answer').send({ request: req, approve: true }).expect(200);
      await p.agent.post('/api/me/connector/answer').send({ request: req, approve: true }).expect(404);
      return new URL(a.body.data.url).searchParams.get('code')!;
    };
    const r = await token({
      grant_type: 'authorization_code',
      code: await start(),
      redirect_uri: CALLBACK,
      code_verifier: 'x'.repeat(43),
    }).expect(400);
    expect(r.body.error).toBe('invalid_grant');
  });

  it('refreshing replaces both tokens; a lost answer can be repeated, a leaked old token ends it', async () => {
    const t = await connect(await person());
    const refresh = (refresh_token: string) => token({ grant_type: 'refresh_token', refresh_token });
    const two = (await refresh(t.refresh_token).expect(200)).body;
    await ping(t.access_token).expect(401);
    await ping(two.access_token).expect(200);
    const again = (await refresh(t.refresh_token).expect(200)).body; // within the minute
    await ping(again.access_token).expect(200);
    await prisma.connectorGrant.updateMany({ data: { rotatedAt: new Date(Date.now() - 61_000) } });
    expect((await refresh(t.refresh_token).expect(400)).body.error).toBe('invalid_grant');
    await ping(again.access_token).expect(401);
    await refresh(again.refresh_token).expect(400);
  });

  it('two refreshes at once both get working answers or a clean refusal, never a broken connection', async () => {
    const t = await connect(await person());
    const rs = await Promise.all(
      [1, 2].map(() => token({ grant_type: 'refresh_token', refresh_token: t.refresh_token })),
    );
    const live = await Promise.all(
      rs.filter((r) => r.status === 200).map(async (r) => (await ping(r.body.access_token)).status),
    );
    expect(live).toContain(200);
    expect(await prisma.connectorGrant.count({ where: { revokedAt: null } })).toBe(1);
  });

  it('runs out: an hour for access, 60 days unused for all of it; people disconnect their own', async () => {
    const p = await person();
    const t = await connect(p);
    await prisma.connectorGrant.updateMany({ data: { accessExpiresAt: new Date(Date.now() - 1) } });
    await ping(t.access_token).expect(401);
    const two = (await token({ grant_type: 'refresh_token', refresh_token: t.refresh_token }).expect(200)).body;
    const other = await person();
    const [g] = (await p.agent.get('/api/me/connector').expect(200)).body.data;
    expect(Object.keys(g).sort()).toEqual(['createdAt', 'id', 'lastUsedAt']);
    await other.agent.delete(`/api/me/connector/${g.id}`).expect(404);
    await ping(two.access_token).expect(200);
    await prisma.connectorGrant.updateMany({ data: { lastUsedAt: new Date(Date.now() - 61 * 24 * 3600_000) } });
    await token({ grant_type: 'refresh_token', refresh_token: two.refresh_token }).expect(400);
    await p.agent.delete(`/api/me/connector/${g.id}`).expect(200);
    await ping(two.access_token).expect(401);
  });

  it('refusing goes back to Claude with no code; someone who writes no briefings has nothing to approve', async () => {
    const ask = async () => {
      const r = await request(app)
        .get('/api/oauth/authorize')
        .query({
          client_id: 'asop-claude',
          response_type: 'code',
          redirect_uri: CALLBACK,
          code_challenge: 'a'.repeat(43),
          code_challenge_method: 'S256',
        });
      return new URL(r.headers['location']!).searchParams.get('request');
    };
    const p = await person({ manager: false });
    const req = await ask();
    expect((await p.agent.get(`/api/me/connector/pending/${req}`).expect(200)).body.data.servers).toEqual([]);
    await p.agent.post('/api/me/connector/answer').send({ request: req, approve: true }).expect(403);
    await request(app).post('/api/me/connector/answer').send({ request: req, approve: true }).expect(401);
    const no = await p.agent.post('/api/me/connector/answer').send({ request: req, approve: false }).expect(200);
    const to = new URL(no.body.data.url);
    expect([to.searchParams.get('error'), to.searchParams.get('code')]).toEqual(['access_denied', null]);
  });
});

describe('tools', () => {
  it('lists its tools; none can publish or delete', async () => {
    const { c } = await mcp((await connect(await person())).access_token);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'list_servers',
      'list_events',
      'list_templates',
      'get_briefing',
      'list_images',
      'import_image',
      'create_template',
      'save_briefing_draft',
    ]);
  });

  it('works only in rollout servers where the person writes briefings, checked on every call', async () => {
    const p = await person();
    const elsewhere = await createGuild();
    const theirs = await createEvent(elsewhere.guildId, 'x');
    manages.set(p.user.id, [p.guild.guildId, elsewhere.guildId]);
    const { call } = await mcp((await connect(p)).access_token);
    expect((await call('list_servers')).data.servers).toEqual([{ serverId: p.guild.guildId, name: 'Test Guild' }]);
    expect((await call('list_events', { serverId: elsewhere.guildId })).error).toBe(true); // manager, not in the rollout
    expect((await call('get_briefing', { eventId: theirs.id })).text).toBe('No such event in this server.');
    expect((await call('save_briefing_draft', { eventId: theirs.id, briefing })).error).toBe(true);
    // The Event Bot off, or the role gone: nothing any more.
    const s = await prisma.guildSettings.create({ data: { guildId: p.guild.id, eventBotEnabled: false } });
    expect((await call('list_events')).error).toBe(true);
    await prisma.guildSettings.update({ where: { id: s.id }, data: { eventBotEnabled: true } });
    expect((await call('list_events')).error).toBe(false);
    manages.set(p.user.id, []);
    expect((await call('list_events')).error).toBe(true);
    expect((await call('constructor')).text).toBe('There is no tool called constructor.');
  });

  it('saves an unpublished draft on an event, and tells nobody', async () => {
    const p = await person();
    const ev = await createEvent(p.guild.guildId, 'x', {
      name: 'TSG run',
      roles: JSON.stringify([{ id: 'r1', name: 'Trench', count: 3 }]),
    });
    await prisma.eventRsvp.create({ data: { eventId: ev.id, userId: '77', username: 'SecretKade', role: 'r1' } });
    const { call } = await mcp((await connect(p)).access_token);
    const list = await call('list_events');
    expect(list.data.events).toEqual([
      expect.objectContaining({
        eventId: ev.id,
        name: 'TSG run',
        briefing: 'none',
        roles: [{ id: 'r1', name: 'Trench', count: 3 }],
      }),
    ]);
    expect(list.text).not.toContain('SecretKade');
    const saved = await call('save_briefing_draft', { eventId: ev.id, briefing });
    expect(saved.data.link).toBe(`${base}/dashboard/servers/${p.guild.guildId}/events/${ev.id}/briefing?mode=edit`);
    const row = await prisma.eventBriefing.findUniqueOrThrow({ where: { eventId: ev.id } });
    expect([row.publishedAt, row.updatedBy]).toEqual([null, p.user.discordId]);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: ev.id } })).briefingPublishedAt).toBeNull();
    expect(triggers).toEqual([]);
    // The website's editor reads it like any other.
    const page = await p.agent.get(`/api/guilds/${p.guild.guildId}/events/${ev.id}/briefing`).expect(200);
    expect(page.body.data.briefing.content.sections[0]).toMatchObject({ title: 'Situation', body: '- One\n- Two' });
  });

  it('replaces a draft only with its version, never an edit made since or a published briefing', async () => {
    const p = await person();
    const ev = await createEvent(p.guild.guildId, 'x');
    const { call } = await mcp((await connect(p)).access_token);
    const first = await call('save_briefing_draft', { eventId: ev.id, briefing });
    expect((await call('save_briefing_draft', { eventId: ev.id, briefing })).text).toContain('already has a draft');
    const next = { ...briefing, objective: 'Second' };
    const second = await call('save_briefing_draft', {
      eventId: ev.id,
      briefing: next,
      replaceVersion: first.data.version,
    });
    expect(second.error).toBe(false);
    const site = `/api/guilds/${p.guild.guildId}/events/${ev.id}/briefing`;
    await p.agent
      .put(site)
      .send({ content: { ...briefing, objective: 'By hand' } })
      .expect(200);
    expect(
      (await call('save_briefing_draft', { eventId: ev.id, briefing, replaceVersion: second.data.version })).text,
    ).toContain('changed meanwhile');
    await p.agent.post(`${site}/publish`).send({ published: true }).expect(200);
    const now = await call('get_briefing', { eventId: ev.id });
    expect(now.data).toMatchObject({ status: 'published', briefing: { objective: 'By hand' } });
    expect(
      (await call('save_briefing_draft', { eventId: ev.id, briefing, replaceVersion: now.data.version })).text,
    ).toContain('is published');
    expect((await call('get_briefing', { eventId: ev.id })).data.briefing.objective).toBe('By hand');
  });

  it('makes a template once and saves a briefing on it, which new events then get', async () => {
    const p = await person();
    const { call } = await mcp((await connect(p)).access_token);
    const t = await call('create_template', { name: 'TSG', roles: [{ name: 'Trench', count: 3 }] });
    expect((await call('create_template', { name: 'tsg' })).text).toContain(t.data.templateId);
    const roster = (roleId: string) => ({
      ...briefing,
      sections: [{ kind: 'roster', title: 'Teams', groups: [{ title: 'Trench', roleId }] }],
    });
    const templateId = t.data.templateId as string;
    expect((await call('save_briefing_draft', { templateId, briefing: roster('nope') })).text).toContain(
      "names a role this template doesn't have",
    );
    const ok = await call('save_briefing_draft', { templateId, briefing: roster(t.data.roles[0].id) });
    expect(ok.error).toBe(false);
    expect((await call('save_briefing_draft', { templateId, briefing })).text).toContain('already has a draft');
    expect((await call('save_briefing_draft', { templateId, briefing, replaceVersion: ok.data.version })).error).toBe(
      false,
    );
    expect((await call('list_templates')).data.templates).toEqual([
      expect.objectContaining({ templateId, name: 'TSG', hasBriefing: true }),
    ]);
    expect(await prisma.event.count()).toBe(0);
  });

  it("says what's wrong instead of cutting it, and saves nothing", async () => {
    const p = await person();
    const ev = await createEvent(p.guild.guildId, 'x');
    const { call } = await mcp((await connect(p)).access_token);
    const r = await call('save_briefing_draft', {
      eventId: ev.id,
      briefing: {
        objective: 'x'.repeat(401),
        sections: [{ kind: 'image', title: 'Map', imageUrl: 'https://i.imgur.com/a.png' }],
      },
    });
    expect(r.text).toContain('objective is 401 characters; the most is 400');
    expect(r.text).toContain('section 1 imageUrl must be a picture from this server');
    expect(await prisma.eventBriefing.count()).toBe(0);
  });
});

describe('import_image', () => {
  const serve = (make: () => globalThis.Response | Promise<globalThis.Response>) => {
    const asked: { url: string; redirect?: string }[] = [];
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      if (String(url).startsWith(base)) return realFetch(url, init);
      asked.push({ url: String(url), redirect: init?.redirect });
      return make();
    }) as typeof fetch;
    return asked;
  };
  const files = (g: string) => (fs.existsSync(path.join(uploads, g)) ? fs.readdirSync(path.join(uploads, g)) : []);

  it('copies a picture into the library, re-encoded, ready for a briefing', async () => {
    const p = await person();
    const ev = await createEvent(p.guild.guildId, 'x');
    const { call } = await mcp((await connect(p)).access_token);
    const png = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#357' } })
      .png()
      .toBuffer();
    const asked = serve(() => new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } }));
    const r = await call('import_image', { sourceUrl: 'https://i.imgur.com/NeU0hbF.jpeg' });
    expect(r.data.url).toMatch(new RegExp(`^/uploads/${p.guild.guildId}/.+\\.webp$`));
    expect(asked).toEqual([{ url: 'https://i.imgur.com/NeU0hbF.jpeg', redirect: 'manual' }]);
    expect(files(p.guild.guildId)).toHaveLength(1);
    await request(app).get(r.data.url).expect(200).expect('Content-Type', /webp/);
    expect((await call('list_images')).data.images).toEqual([expect.objectContaining({ url: r.data.url })]);
    const saved = await call('save_briefing_draft', {
      eventId: ev.id,
      briefing: { objective: 'x', sections: [{ kind: 'image', title: 'Map', body: 'Here', imageUrl: r.data.url }] },
    });
    expect(saved.error).toBe(false);
  });

  it('never asks other addresses, follows no redirect, keeps nothing that is not a picture', async () => {
    const p = await person();
    const { call } = await mcp((await connect(p)).access_token);
    const asked = serve(() => new Response('no'));
    for (const sourceUrl of [
      'http://i.imgur.com/a.png',
      'https://169.254.169.254/latest/meta-data',
      'https://i.imgur.com.evil.example/a.png',
      'https://i.imgur.com@evil.example/a.png',
      'https://i.imgur.com:8443/a.png',
      'file:///etc/passwd',
      'https://localhost/a.png',
      7,
    ])
      expect((await call('import_image', { sourceUrl })).text).toContain('Pictures can only come from');
    expect(asked).toEqual([]);

    const good = { sourceUrl: 'https://i.imgur.com/a.png' };
    serve(() => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    expect((await call('import_image', good)).text).toContain('status 302');
    serve(() => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }));
    expect((await call('import_image', good)).text).toContain('not a JPEG');
    serve(() => new Response('not really', { headers: { 'content-type': 'image/png' } }));
    expect((await call('import_image', good)).text).toContain('Could not read that image');
    // No size given, and it never ends.
    serve(
      () =>
        new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024 * 1024)) }), {
          headers: { 'content-type': 'image/png' },
        }),
    );
    expect((await call('import_image', good)).text).toContain('too big');
    expect(files(p.guild.guildId)).toEqual([]);
    expect(await prisma.serverImage.count()).toBe(0);
  });
});
