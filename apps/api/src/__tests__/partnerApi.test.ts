// Partner API (v1.80.0): keys, what a partner sees, the event and roster
// answers (exact shapes), sign-ups through a partner, scopes, idempotency,
// rate limits, sharing and taking events back, and the host's admin routes.
// Change feed, webhooks and proposals: partnerFeed.test.ts.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { createServer } from '../server/app.js';
import { resetPartnerRateLimits } from '../lib/partnerAuth.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const V1 = '/api/v1/partner';

const prevEnabled = process.env['PARTNER_API_ENABLED'];
const prevBot = process.env['BOT_INTERNAL_URL'];
let bot: http.Server;
let triggers: string[] = [];

beforeAll(async () => {
  process.env['PARTNER_API_ENABLED'] = 'on';
  bot = http.createServer((req, res) => {
    triggers.push(req.url ?? '');
    req.resume();
    res.writeHead(202).end();
  });
  await new Promise<void>((r) => bot.listen(0, '127.0.0.1', r));
  process.env['BOT_INTERNAL_URL'] = `http://127.0.0.1:${(bot.address() as AddressInfo).port}`;
});
afterAll(async () => {
  process.env['PARTNER_API_ENABLED'] = prevEnabled;
  process.env['BOT_INTERNAL_URL'] = prevBot;
  await new Promise((r) => bot.close(r));
});
beforeEach(() => {
  resetPartnerRateLimits();
  triggers = [];
});

const ROLES = [
  { id: 'r-pilot', name: 'Pilot', count: 1 },
  { id: 'r-gun', name: 'Gunner', count: 2 },
  { id: 'r-host', name: 'Host only', count: 2 },
];
const PARTNER_DISCORD = '222222222222222222';
const A = '300000000000000001';
const B = '300000000000000002';
const C = '300000000000000003';

/** A host server with its manager signed in, and a partner with a key (all scopes unless given). */
async function setup(opts: { shareMode?: 'auto' | 'pick'; scopes?: string[]; discordGuildId?: string | null } = {}) {
  const guild = await createGuild({ name: 'Fleet Nine One Nine' });
  await createGuildSettings(guild.id, { allianceTag: 'F919' });
  const manager = await createUser({ discordId: '100000000000000001' });
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: manager.id, managedGuildIds: [guild.guildId] });
  const base = `/api/guilds/${guild.guildId}`;
  const made = await agent
    .post(`${base}/partners`)
    .send({
      name: 'Toad Corp',
      tag: 'TOAD',
      discordGuildId: opts.discordGuildId === undefined ? PARTNER_DISCORD : opts.discordGuildId,
      shareMode: opts.shareMode ?? 'pick',
    })
    .expect(201);
  const partnerId = made.body.data.id as string;
  const keyRes = await agent
    .post(`${base}/partners/${partnerId}/keys`)
    .send({ label: 'Toad bot', ...(opts.scopes ? { scopes: opts.scopes } : {}) })
    .expect(201);
  const key = keyRes.body.data.key as string;
  const roles = ROLES.map((r) => (r.id === 'r-host' ? { ...r, guildId: guild.guildId } : r));
  const event = await createEvent(guild.guildId, manager.discordId, {
    name: 'Hathor run',
    description: 'Crystals',
    musterPoint: 'Orison',
    roles: JSON.stringify(roles),
    startTime: new Date(Date.now() + 2 * 3600_000),
  });
  const call = (method: 'get' | 'put' | 'delete' | 'post', path: string, k = key) =>
    request(app)[method](`${V1}${path}`).set('Authorization', `Bearer ${k}`);
  const share = (eventId = event.id) => agent.put(`${base}/events/${eventId}/partners/${partnerId}`);
  return { guild, manager, agent, base, partnerId, key, keyRes: keyRes.body.data, event, call, share };
}
type Setup = Awaited<ReturnType<typeof setup>>;

let idem = 0;
const ikey = () => `test-key-${Date.now()}-${++idem}`;
const signup = (s: Setup, discordId: string, body: Record<string, unknown>, key = ikey(), eventId = s.event.id) =>
  s.call('put', `/events/${eventId}/signups/${discordId}`).set('Idempotency-Key', key).send(body);

describe('switch and keys', () => {
  it('is off (404 not_enabled) unless PARTNER_API_ENABLED=on, the admin routes too', async () => {
    const s = await setup();
    process.env['PARTNER_API_ENABLED'] = 'off';
    try {
      const r = await s.call('get', '/me').expect(404);
      expect(r.body).toEqual({ success: false, error: 'The Partner API is not enabled.', code: 'not_enabled' });
      await s.agent.get(`${s.base}/partners`).expect(404);
    } finally {
      process.env['PARTNER_API_ENABLED'] = 'on';
    }
  });

  it('my-permissions says whether the Partners page is offered', async () => {
    const s = await setup();
    const perms = () => s.agent.get(`${s.base}/my-permissions`).expect(200);
    expect((await perms()).body.data.partnersAvailable).toBe(true);
    process.env['PARTNER_API_ENABLED'] = 'off';
    try {
      expect((await perms()).body.data.partnersAvailable).toBe(false);
    } finally {
      process.env['PARTNER_API_ENABLED'] = 'on';
    }
  });

  it('refuses no key, a wrong key, a revoked or expired key and a suspended partner, all alike', async () => {
    const s = await setup();
    const unauthorized = {
      success: false,
      error: 'Send a valid partner key: Authorization: Bearer asop_pk_…',
      code: 'unauthorized',
    };
    expect((await request(app).get(`${V1}/me`).expect(401)).body).toEqual(unauthorized);
    expect((await s.call('get', '/me', 'asop_pk_nope').expect(401)).body).toEqual(unauthorized);
    // The website's cookie is no key.
    expect((await s.agent.get(`${V1}/me`).expect(401)).body).toEqual(unauthorized);

    await s.call('get', '/me').expect(200);
    await s.agent.patch(`${s.base}/partners/${s.partnerId}`).send({ status: 'suspended' }).expect(200);
    await s.call('get', '/me').expect(401);
    await s.agent.patch(`${s.base}/partners/${s.partnerId}`).send({ status: 'active' }).expect(200);
    await s.call('get', '/me').expect(200);

    await prisma.partnerKey.update({ where: { id: s.keyRes.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await s.call('get', '/me').expect(401);
    await prisma.partnerKey.update({ where: { id: s.keyRes.id }, data: { expiresAt: null } });
    await s.agent.delete(`${s.base}/partners/${s.partnerId}/keys/${s.keyRes.id}`).expect(200);
    await s.call('get', '/me').expect(401);
  });

  it('shows a key once, stores only its hash, and lists it without the secret', async () => {
    const s = await setup();
    expect(s.key).toMatch(/^asop_pk_[A-Za-z0-9_-]{43}$/);
    expect(s.keyRes).toEqual({
      id: expect.any(String),
      label: 'Toad bot',
      prefix: s.key.slice(8, 16),
      scopes: ['events:read', 'roster:read', 'roster:write', 'proposals:write'],
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: expect.any(String),
      key: s.key,
    });
    const row = await prisma.partnerKey.findUniqueOrThrow({ where: { id: s.keyRes.id } });
    expect(row.tokenHash).toHaveLength(64);
    expect(JSON.stringify(row)).not.toContain(s.key);
    const list = await s.agent.get(`${s.base}/partners`).expect(200);
    expect(JSON.stringify(list.body)).not.toContain(s.key);
    expect(list.body.data.partners[0]).toEqual({
      id: s.partnerId,
      name: 'Toad Corp',
      tag: 'TOAD',
      discordGuildId: PARTNER_DISCORD,
      shareMode: 'pick',
      status: 'active',
      createdAt: expect.any(String),
      keys: [Object.fromEntries(Object.entries(s.keyRes).filter(([k]) => k !== 'key'))],
      webhook: null,
    });
  });

  it('only the server managers manage partners; event creators share events', async () => {
    const s = await setup();
    const other = await createUser();
    const outsider = request.agent(app);
    await outsider.post('/test/login').send({ userId: other.id, managedGuildIds: [] });
    await outsider.get(`${s.base}/partners`).expect(403);
    await outsider.post(`${s.base}/partners`).send({ name: 'X', tag: 'X' }).expect(403);
    await outsider.put(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(403);
    await request(app).get(`${s.base}/partners`).expect(401);
  });

  it('checks partner details: tags are unique per server', async () => {
    const s = await setup();
    const dup = await s.agent.post(`${s.base}/partners`).send({ name: 'Other', tag: 'TOAD' }).expect(409);
    expect(dup.body.error).toMatch(/tag/);
    await s.agent.post(`${s.base}/partners`).send({ name: 'Bad', tag: 'has space' }).expect(400);
    // The partner's own server can't be set to the host's (its members' Discord ids would go to the partner).
    const hostId = await createGuild({ guildId: '555555555555555555' });
    const mine = request.agent(app);
    await mine.post('/test/login').send({ userId: s.manager.id, managedGuildIds: [hostId.guildId] });
    await mine
      .post(`/api/guilds/${hostId.guildId}/partners`)
      .send({ name: 'Self', tag: 'SELF', discordGuildId: hostId.guildId })
      .expect(400);
    await s.agent
      .post(`${s.base}/partners/${s.partnerId}/keys`)
      .send({ label: 'x', scopes: ['admin'] })
      .expect(400);
  });
});

describe('reading', () => {
  it('/me says who the key is for', async () => {
    const s = await setup();
    const r = await s.call('get', '/me').expect(200);
    expect(r.body).toEqual({
      success: true,
      data: {
        partner: { id: s.partnerId, name: 'Toad Corp', tag: 'TOAD', shareMode: 'pick' },
        host: { name: 'Fleet Nine One Nine', tag: 'F919' },
        key: {
          label: 'Toad bot',
          prefix: s.key.slice(8, 16),
          scopes: ['events:read', 'roster:read', 'roster:write', 'proposals:write'],
          expiresAt: null,
        },
        rateLimits: { windowSeconds: 60, reads: 120, writes: 30 },
        webhook: null,
      },
    });
    expect(r.headers['ratelimit-limit']).toBe('120');
    expect(r.headers['ratelimit-remaining']).toBe('119');
  });

  it('PICK: sees nothing until an event is shared, then exactly that event', async () => {
    const s = await setup();
    await createEvent(s.guild.guildId, s.manager.discordId, { name: 'Not shared' });
    expect((await s.call('get', '/events').expect(200)).body).toEqual({
      success: true,
      data: { events: [], nextCursor: null },
    });
    await s.call('get', `/events/${s.event.id}`).expect(404);

    expect((await s.share().expect(200)).body).toEqual({ success: true, data: { shared: true, changed: true } });
    expect((await s.share().expect(200)).body.data.changed).toBe(false);

    const list = await s.call('get', '/events').expect(200);
    const expected = {
      id: s.event.id,
      name: 'Hathor run',
      description: 'Crystals',
      musterPoint: 'Orison',
      startTime: s.event.startTime.toISOString(),
      endTime: null,
      status: 'scheduled',
      recurring: false,
      host: { name: 'Fleet Nine One Nine', tag: 'F919' },
      roles: [
        { id: 'r-pilot', name: 'Pilot', slots: 1, filled: 0, waitlisted: 0, restricted: false },
        { id: 'r-gun', name: 'Gunner', slots: 2, filled: 0, waitlisted: 0, restricted: false },
        { id: 'r-host', name: 'Host only', slots: 2, filled: 0, waitlisted: 0, restricted: true },
      ],
      signups: { total: 0, confirmed: 0, maybe: 0, waitlisted: 0 },
      briefingSummary: null,
      url: `http://localhost:5173/dashboard/servers/${s.guild.guildId}`,
      updatedAt: expect.any(String),
    };
    expect(list.body).toEqual({ success: true, data: { events: [expected], nextCursor: null } });
    expect((await s.call('get', `/events/${s.event.id}`).expect(200)).body).toEqual({ success: true, data: expected });
  });

  it("never shows another server's events, even shared by id", async () => {
    const s = await setup();
    const other = await createGuild();
    const theirs = await createEvent(other.guildId, s.manager.discordId);
    await s.share(theirs.id).expect(404);
    await prisma.partnerEventShare.create({ data: { eventId: theirs.id, partnerId: s.partnerId } });
    await s.call('get', `/events/${theirs.id}`).expect(404);
    expect((await s.call('get', '/events').expect(200)).body.data.events).toEqual([]);
  });

  it('AUTO: sees every event of the host except ones taken back', async () => {
    const s = await setup({ shareMode: 'auto' });
    const second = await createEvent(s.guild.guildId, s.manager.discordId, {
      name: 'Second',
      startTime: new Date(Date.now() + 3 * 3600_000),
    });
    const ids = async () =>
      (await s.call('get', '/events').expect(200)).body.data.events.map((e: { id: string }) => e.id);
    expect(await ids()).toEqual([s.event.id, second.id]);
    const off = await s.agent.delete(`${s.base}/events/${second.id}/partners/${s.partnerId}`).expect(200);
    expect(off.body).toEqual({ success: true, data: { shared: false, removedSignups: 0 } });
    expect(await ids()).toEqual([s.event.id]);
    await s.share(second.id).expect(200);
    expect(await ids()).toEqual([s.event.id, second.id]);
  });

  it('pages by start time with a cursor, and filters by time, status and changes since', async () => {
    const s = await setup({ shareMode: 'auto' });
    const at = (h: number) => new Date(Date.now() + h * 3600_000);
    const more = [];
    for (const h of [3, 4, 5, 6])
      more.push(await createEvent(s.guild.guildId, s.manager.discordId, { startTime: at(h) }));
    await createEvent(s.guild.guildId, s.manager.discordId, { startTime: at(7), status: 'CANCELLED' });
    const all = [s.event.id, ...more.map((e) => e.id)];

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: request.Response = await s
        .call('get', `/events?limit=2&status=scheduled${cursor ? `&cursor=${cursor}` : ''}`)
        .expect(200);
      seen.push(...r.body.data.events.map((e: { id: string }) => e.id));
      cursor = r.body.data.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(seen).toEqual(all);

    const cancelled = await s.call('get', '/events?status=cancelled').expect(200);
    expect(cancelled.body.data.events.map((e: { status: string }) => e.status)).toEqual(['cancelled']);
    const window = await s.call('get', `/events?from=${at(3.5).toISOString()}&to=${at(5.5).toISOString()}`).expect(200);
    expect(window.body.data.events.map((e: { id: string }) => e.id)).toEqual([more[1]!.id, more[2]!.id]);

    const since = new Date();
    await new Promise((r) => setTimeout(r, 20));
    await prisma.eventRsvp.create({ data: { eventId: more[3]!.id, userId: 'host-x', username: 'X' } });
    const changed = await s.call('get', `/events?updated_since=${since.toISOString()}`).expect(200);
    expect(changed.body.data.events.map((e: { id: string }) => e.id)).toEqual([more[3]!.id]);

    for (const bad of ['limit=0', 'limit=101', 'status=soon', 'from=yesterday', 'cursor=nope'])
      expect((await s.call('get', `/events?${bad}`).expect(400)).body.code).toBe('bad_request');
  });

  it('answers 304 to an unchanged event or roster', async () => {
    const s = await setup();
    await s.share().expect(200);
    const first = await s.call('get', `/events/${s.event.id}`).expect(200);
    const etag = String(first.headers['etag']);
    expect(etag).toMatch(/^W\/"/);
    await s.call('get', `/events/${s.event.id}`).set('If-None-Match', etag).expect(304);
    const roster = await s.call('get', `/events/${s.event.id}/roster`).expect(200);
    await s
      .call('get', `/events/${s.event.id}/roster`)
      .set('If-None-Match', String(roster.headers['etag']))
      .expect(304);
    await signup(s, A, { displayName: 'Ace', roleId: 'r-pilot' }).expect(201);
    await s.call('get', `/events/${s.event.id}`).set('If-None-Match', etag).expect(200);
  });

  it('shows the whole roster with org tags, and Discord ids only for its own members', async () => {
    const s = await setup();
    await s.share().expect(200);
    const ally = await createGuild({ guildId: '444444444444444444', name: 'Ally Org' });
    await createGuildSettings(ally.id, { allianceTag: 'ALLY' });
    await prisma.eventRsvp.createMany({
      data: [
        { eventId: s.event.id, userId: 'host-1', username: 'Hosty', role: 'r-gun', guildId: s.guild.guildId },
        { eventId: s.event.id, userId: 'voice-1', username: 'Voicey', role: null, guildId: null },
        { eventId: s.event.id, userId: 'ally-1', username: 'Allie', role: 'r-gun', guildId: ally.guildId },
        { eventId: s.event.id, userId: 'ally-2', username: 'Maybe Al', tentative: true, guildId: ally.guildId },
        // Signed up in the partner's own Discord server through ASOP (it's an ASOP server too): theirs.
        { eventId: s.event.id, userId: B, username: 'Bee', role: null, guildId: PARTNER_DISCORD },
      ],
    });
    await signup(s, A, { displayName: 'Ace', roleId: 'r-pilot' }).expect(201);

    const r = await s.call('get', `/events/${s.event.id}/roster`).expect(200);
    const entry = (displayName: string, rest: Record<string, unknown>) => ({
      displayName,
      waitingFor: null,
      updatedAt: expect.any(String),
      ...rest,
    });
    expect(r.body).toEqual({
      success: true,
      data: {
        eventId: s.event.id,
        entries: [
          entry('Ace', {
            role: { id: 'r-pilot', name: 'Pilot' },
            status: 'confirmed',
            org: { tag: 'TOAD' },
            source: 'partner',
            mine: true,
            discordId: A,
          }),
          entry('Hosty', {
            role: { id: 'r-gun', name: 'Gunner' },
            status: 'confirmed',
            org: { tag: 'F919' },
            source: 'host',
            mine: false,
          }),
          entry('Allie', {
            role: { id: 'r-gun', name: 'Gunner' },
            status: 'confirmed',
            org: { tag: 'ALLY' },
            source: 'ally',
            mine: false,
          }),
          entry('Voicey', { role: null, status: 'confirmed', org: { tag: 'F919' }, source: 'host', mine: false }),
          entry('Bee', {
            role: null,
            status: 'confirmed',
            org: { tag: 'TOAD' },
            source: 'ally',
            mine: true,
            discordId: B,
          }),
          entry('Maybe Al', { role: null, status: 'maybe', org: { tag: 'ALLY' }, source: 'ally', mine: false }),
        ],
      },
    });
    const ev = (await s.call('get', `/events/${s.event.id}`).expect(200)).body.data;
    expect(ev.signups).toEqual({ total: 6, confirmed: 5, maybe: 1, waitlisted: 0 });
    expect(ev.roles.map((x: { filled: number }) => x.filled)).toEqual([1, 2, 0]);
  });

  it('a key without a scope is refused that part', async () => {
    const s = await setup({ scopes: ['events:read'] });
    await s.share().expect(200);
    await s.call('get', '/events').expect(200);
    const r = await s.call('get', `/events/${s.event.id}/roster`).expect(403);
    expect(r.body).toEqual({
      success: false,
      error: "This key doesn't have the roster:read scope.",
      code: 'forbidden_scope',
    });
    expect((await signup(s, A, { displayName: 'Ace' }).expect(403)).body.code).toBe('forbidden_scope');
    expect((await s.call('post', '/proposals').send({}).expect(403)).body.code).toBe('forbidden_scope');
  });

  it('a body that is not JSON gets the same error shape', async () => {
    const s = await setup();
    await s.share().expect(200);
    const r = await s
      .call('put', `/events/${s.event.id}/signups/${A}`)
      .set('Idempotency-Key', ikey())
      .set('Content-Type', 'application/json')
      .send('{"displayName": ')
      .expect(400);
    expect(r.body).toEqual({ success: false, error: 'The body is not valid JSON.', code: 'bad_request' });
  });

  it('unknown paths answer 404 not_found', async () => {
    const s = await setup();
    expect((await s.call('get', '/nope').expect(404)).body).toEqual({
      success: false,
      error: 'Not found',
      code: 'not_found',
    });
  });
});

describe('sign-ups', () => {
  it('signs a member up (201), answers with their entry, and redraws the roster', async () => {
    const s = await setup();
    await s.share().expect(200);
    const r = await signup(s, A, { displayName: '  Ace  ', roleId: 'r-pilot' }).expect(201);
    expect(r.body).toEqual({
      success: true,
      data: {
        signup: {
          displayName: 'Ace',
          role: { id: 'r-pilot', name: 'Pilot' },
          status: 'confirmed',
          waitingFor: null,
          org: { tag: 'TOAD' },
          source: 'partner',
          mine: true,
          discordId: A,
          updatedAt: expect.any(String),
        },
      },
    });
    const row = await prisma.eventRsvp.findUniqueOrThrow({
      where: { eventId_userId: { eventId: s.event.id, userId: A } },
    });
    expect(row).toMatchObject({ role: 'r-pilot', partnerId: s.partnerId, guildId: PARTNER_DISCORD, tentative: false });
    for (let i = 0; i < 50 && !triggers.includes(`/trigger/rsvp/${s.event.id}`); i++)
      await new Promise((res) => setTimeout(res, 20));
    expect(triggers).toContain(`/trigger/rsvp/${s.event.id}`);
    // Names can't ping anyone from the roster post.
    const named = await signup(s, B, { displayName: '@everyone look\u0007' }).expect(201);
    expect(named.body.data.signup.displayName).toBe('everyone look');
    // Changing it is 200; a maybe has no role.
    const maybe = await signup(s, A, { tentative: true }).expect(200);
    expect(maybe.body.data.signup).toMatchObject({ displayName: 'Ace', role: null, status: 'maybe' });
  });

  it('replays a repeated Idempotency-Key and refuses it for a different request', async () => {
    const s = await setup();
    await s.share().expect(200);
    const key = ikey();
    const first = await signup(s, A, { displayName: 'Ace', roleId: 'r-pilot' }, key).expect(201);
    const again = await signup(s, A, { displayName: 'Ace', roleId: 'r-pilot' }, key).expect(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect(await prisma.eventRsvp.count({ where: { eventId: s.event.id } })).toBe(1);
    const other = await signup(s, A, { displayName: 'Ace', roleId: 'r-gun' }, key).expect(422);
    expect(other.body.code).toBe('idempotency_conflict');
    const none = await s.call('put', `/events/${s.event.id}/signups/${A}`).send({ displayName: 'Ace' }).expect(400);
    expect(none.body.code).toBe('idempotency_required');
  });

  it('puts them in line for a full role, and moves them in when a slot opens', async () => {
    const s = await setup();
    await s.share().expect(200);
    await signup(s, A, { displayName: 'Ace', roleId: 'r-pilot' }).expect(201);
    const waiting = await signup(s, B, { displayName: 'Bee', roleId: 'r-pilot' }).expect(201);
    expect(waiting.body.data.signup).toMatchObject({
      role: null,
      status: 'waitlisted',
      waitingFor: { id: 'r-pilot', name: 'Pilot' },
    });
    const ev = (await s.call('get', `/events/${s.event.id}`).expect(200)).body.data;
    expect(ev.roles[0]).toEqual({
      id: 'r-pilot',
      name: 'Pilot',
      slots: 1,
      filled: 1,
      waitlisted: 1,
      restricted: false,
    });
    expect(ev.signups).toEqual({ total: 2, confirmed: 1, maybe: 0, waitlisted: 1 });

    const gone = await s
      .call('delete', `/events/${s.event.id}/signups/${A}`)
      .set('Idempotency-Key', ikey())
      .expect(200);
    expect(gone.body).toEqual({ success: true, data: { removed: true } });
    const roster = (await s.call('get', `/events/${s.event.id}/roster`).expect(200)).body.data.entries;
    expect(roster).toEqual([
      expect.objectContaining({
        displayName: 'Bee',
        role: { id: 'r-pilot', name: 'Pilot' },
        status: 'confirmed',
        waitingFor: null,
      }),
    ]);
    expect(await prisma.eventWaitlist.count({ where: { eventId: s.event.id } })).toBe(0);
  });

  it("refuses someone signed up elsewhere, sign-ups it didn't make, other servers' roles and closed events", async () => {
    const s = await setup();
    await s.share().expect(200);
    await prisma.eventRsvp.create({
      data: { eventId: s.event.id, userId: C, username: 'Host member', role: 'r-gun', guildId: s.guild.guildId },
    });
    const taken = await signup(s, C, { displayName: 'Imposter', roleId: 'r-pilot' }).expect(409);
    expect(taken.body.code).toBe('already_signed_up');
    const del = await s.call('delete', `/events/${s.event.id}/signups/${C}`).set('Idempotency-Key', ikey()).expect(403);
    expect(del.body.code).toBe('not_your_signup');
    expect(
      await prisma.eventRsvp.findUnique({ where: { eventId_userId: { eventId: s.event.id, userId: C } } }),
    ).toMatchObject({
      username: 'Host member',
      role: 'r-gun',
    });
    const none = await s
      .call('delete', `/events/${s.event.id}/signups/${A}`)
      .set('Idempotency-Key', ikey())
      .expect(404);
    expect(none.body.code).toBe('not_signed_up');

    expect((await signup(s, A, { displayName: 'Ace', roleId: 'r-host' }).expect(403)).body.code).toBe(
      'role_restricted',
    );
    expect((await signup(s, A, { displayName: 'Ace', roleId: 'r-none' }).expect(400)).body.code).toBe('unknown_role');
    expect((await signup(s, A, { roleId: 'r-pilot' }).expect(400)).body.error).toMatch(/displayName/);
    expect((await signup(s, A, { displayName: 'Ace', roleId: 'r-gun', tentative: true }).expect(400)).body.code).toBe(
      'bad_request',
    );
    await s.call('put', `/events/${s.event.id}/signups/12`).set('Idempotency-Key', ikey()).send({}).expect(400);

    await prisma.event.update({ where: { id: s.event.id }, data: { status: 'CANCELLED' } });
    expect((await signup(s, A, { displayName: 'Ace' }).expect(409)).body.code).toBe('signups_closed');

    const unshared = await createEvent(s.guild.guildId, s.manager.discordId);
    expect((await signup(s, A, { displayName: 'Ace' }, ikey(), unshared.id).expect(404)).body.code).toBe('not_found');
  });

  it("a role kept for the partner's own server is theirs to fill", async () => {
    const s = await setup();
    await prisma.event.update({
      where: { id: s.event.id },
      data: { roles: JSON.stringify([{ id: 'r-toad', name: 'Toad only', count: 1, guildId: PARTNER_DISCORD }]) },
    });
    await s.share().expect(200);
    const ev = (await s.call('get', `/events/${s.event.id}`).expect(200)).body.data;
    expect(ev.roles[0].restricted).toBe(false);
    await signup(s, A, { displayName: 'Ace', roleId: 'r-toad' }).expect(201);
  });

  it('limits writes per key per minute (429 with Retry-After)', async () => {
    const s = await setup();
    await s.share().expect(200);
    for (let i = 0; i < 30; i++)
      await s.call('put', `/events/${s.event.id}/signups/${A}`).send({ displayName: 'Ace' }).expect(400);
    const r = await s.call('put', `/events/${s.event.id}/signups/${A}`).send({ displayName: 'Ace' }).expect(429);
    expect(r.body.code).toBe('rate_limited');
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    // Reads have their own budget.
    await s.call('get', '/me').expect(200);
  });

  it('logs every call for the host, without the Discord id in sign-up paths', async () => {
    const s = await setup();
    await s.share().expect(200);
    await s.call('get', '/me').expect(200);
    await signup(s, A, { displayName: 'Ace' }).expect(201);
    await s.call('get', '/nope').expect(404);
    let calls: { method: string; path: string; status: number; key: string }[] = [];
    for (let i = 0; i < 50 && calls.length < 3; i++) {
      calls = (await s.agent.get(`${s.base}/partners/${s.partnerId}/calls`).expect(200)).body.data.calls;
      if (calls.length < 3) await new Promise((r) => setTimeout(r, 20));
    }
    expect(
      calls
        .map(({ method, path, status, key }) => ({ method, path, status, key }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      { method: 'PUT', path: `${V1}/events/${s.event.id}/signups/:discordId`, status: 201, key: 'Toad bot' },
      { method: 'GET', path: `${V1}/me`, status: 200, key: 'Toad bot' },
      { method: 'GET', path: `${V1}/nope`, status: 404, key: 'Toad bot' },
    ]);
    expect(JSON.stringify(await prisma.partnerCallLog.findMany())).not.toContain(A);
  });
});

describe('taking events back and removing partners', () => {
  it('before the start: the partner loses the event and its sign-ups come off', async () => {
    const s = await setup();
    await s.share().expect(200);
    await prisma.eventRsvp.create({
      data: { eventId: s.event.id, userId: 'host-1', username: 'Hosty', role: 'r-gun' },
    });
    await signup(s, A, { displayName: 'Ace', roleId: 'r-pilot' }).expect(201);
    await signup(s, B, { displayName: 'Bee', roleId: 'r-gun' }).expect(201);

    const list = await s.agent.get(`${s.base}/events/${s.event.id}/partners`).expect(200);
    expect(list.body.data.partners).toEqual([
      {
        partnerId: s.partnerId,
        name: 'Toad Corp',
        tag: 'TOAD',
        shareMode: 'pick',
        status: 'active',
        shared: true,
        signups: 2,
      },
    ]);
    const off = await s.agent.delete(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(200);
    expect(off.body).toEqual({ success: true, data: { shared: false, removedSignups: 2 } });
    expect((await prisma.eventRsvp.findMany({ where: { eventId: s.event.id } })).map((r) => r.userId)).toEqual([
      'host-1',
    ]);
    await s.call('get', `/events/${s.event.id}`).expect(404);
    // Sharing it again works.
    await s.share().expect(200);
    await s.call('get', `/events/${s.event.id}`).expect(200);
  });

  it('after the start it stays shared', async () => {
    const s = await setup();
    await s.share().expect(200);
    await prisma.event.update({ where: { id: s.event.id }, data: { startTime: new Date(Date.now() - 60_000) } });
    const r = await s.agent.delete(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(409);
    expect(r.body.error).toMatch(/before it starts/);
  });

  it('deleting a partner takes its sign-ups off open events and its keys stop working', async () => {
    const s = await setup();
    await s.share().expect(200);
    await signup(s, A, { displayName: 'Ace', roleId: 'r-pilot' }).expect(201);
    const r = await s.agent.delete(`${s.base}/partners/${s.partnerId}`).expect(200);
    expect(r.body).toEqual({ success: true, data: { removedSignups: 1 } });
    expect(await prisma.eventRsvp.count({ where: { eventId: s.event.id } })).toBe(0);
    await s.call('get', '/me').expect(401);
    expect(await prisma.partnerKey.count()).toBe(0);
  });
});
