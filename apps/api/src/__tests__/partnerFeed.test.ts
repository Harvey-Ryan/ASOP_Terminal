// Partner API (v1.80.0): the change feed (from shares and live notices),
// webhooks (signed deliveries, retries, switching off, public addresses only)
// and proposals (the partner's side and the host's answers).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { createServer } from '../server/app.js';
// The API's own client sends live notices for its writes, as the bot's does (installLiveUpdates);
// the tests' plain client doesn't, so writes that stand in for the website or the bot use this one.
import { prisma as live } from '../lib/prisma.js';
import { resetPartnerRateLimits } from '../lib/partnerAuth.js';
import {
  setPartnerChangeSettleMs,
  startPartnerChangeFeed,
  stopPartnerChangeFeed,
  SETTLE_MS,
} from '../lib/partnerChanges.js';
import { deliverDueWebhooks, postDelivery } from '../lib/partnerWebhooks.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const V1 = '/api/v1/partner';
const env = (k: string) => process.env[k];
const saved = Object.fromEntries(
  ['PARTNER_API_ENABLED', 'AI_KEY_SECRET', 'PARTNER_WEBHOOK_ALLOW_LOCAL', 'BOT_INTERNAL_URL'].map((k) => [k, env(k)]),
);

let bot: http.Server;
let triggers: string[] = [];

beforeAll(async () => {
  process.env['PARTNER_API_ENABLED'] = 'on';
  process.env['AI_KEY_SECRET'] = 'test-ai-key-secret-at-least-32-characters-long';
  process.env['PARTNER_WEBHOOK_ALLOW_LOCAL'] = 'on';
  bot = http.createServer((req, res) => {
    triggers.push(req.url ?? '');
    req.resume();
    res.writeHead(202).end();
  });
  await new Promise<void>((r) => bot.listen(0, '127.0.0.1', r));
  process.env['BOT_INTERNAL_URL'] = `http://127.0.0.1:${(bot.address() as AddressInfo).port}`;
  setPartnerChangeSettleMs(0);
  startPartnerChangeFeed();
});
afterAll(async () => {
  stopPartnerChangeFeed();
  setPartnerChangeSettleMs(SETTLE_MS);
  for (const [k, v] of Object.entries(saved)) process.env[k] = v;
  await new Promise((r) => bot.close(r));
});
beforeEach(() => {
  resetPartnerRateLimits();
  triggers = [];
});

const A = '300000000000000001';
let n = 0;
const ikey = () => `feed-key-${Date.now()}-${++n}`;

async function setup(shareMode: 'auto' | 'pick' = 'pick') {
  const guild = await createGuild({ name: 'Fleet Nine One Nine' });
  await createGuildSettings(guild.id, { allianceTag: 'F919' });
  const manager = await createUser({ discordId: `1000000000000${String(++n).padStart(5, '0')}` });
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: manager.id, managedGuildIds: [guild.guildId] });
  const base = `/api/guilds/${guild.guildId}`;
  const partnerId = (
    await agent.post(`${base}/partners`).send({ name: 'Toad Corp', tag: 'TOAD', shareMode }).expect(201)
  ).body.data.id as string;
  const key = (await agent.post(`${base}/partners/${partnerId}/keys`).send({ label: 'Toad bot' }).expect(201)).body.data
    .key as string;
  const event = await createEvent(guild.guildId, manager.discordId, {
    name: 'Hathor run',
    roles: JSON.stringify([{ id: 'r-pilot', name: 'Pilot', count: 2 }]),
    startTime: new Date(Date.now() + 2 * 3600_000),
  });
  const call = (method: 'get' | 'put' | 'delete' | 'post', path: string) =>
    request(app)[method](`${V1}${path}`).set('Authorization', `Bearer ${key}`);
  return { guild, manager, agent, base, partnerId, key, event, call };
}
type Setup = Awaited<ReturnType<typeof setup>>;

type Change = { seq: number; type: string; eventId: string | null; proposalId: string | null; at: string };

/** The partner's changes after `after`, waiting up to ~3 s until `until` says they're all there. */
async function changes(s: Setup, after = 0, until: (c: Change[]) => boolean = (c) => c.length > 0) {
  let body: { changes: Change[]; next: number } = { changes: [], next: after };
  for (let i = 0; i < 60; i++) {
    resetPartnerRateLimits(); // the polling here isn't what's under test
    body = (await s.call('get', `/changes?after=${after}`).expect(200)).body.data;
    if (until(body.changes)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return body;
}
const kinds = (c: Change[]) => c.map((x) => `${x.type} ${x.eventId}`);
/** Each kind once, in the order first seen (a notice sent twice repeats a change). */
const firstSeen = (c: Change[]) => [...new Set(kinds(c))];

describe('change feed', () => {
  it('says what changed, in order, for the events the partner sees', async () => {
    const s = await setup();
    const other = await setup(); // another host's partner sees none of this
    await s.agent.put(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(200);
    const first = await changes(s);
    expect(first.changes).toEqual([
      { seq: expect.any(Number), type: 'event.shared', eventId: s.event.id, proposalId: null, at: expect.any(String) },
    ]);
    expect(first.next).toBe(first.changes[0]!.seq);

    // A sign-up through the partner (API) and edits as the website or bot would make them arrive as notices.
    await s
      .call('put', `/events/${s.event.id}/signups/${A}`)
      .set('Idempotency-Key', ikey())
      .send({ displayName: 'Ace', roleId: 'r-pilot' })
      .expect(201);
    const has = (k: string) => (c: Change[]) => kinds(c).includes(k);
    const second = await changes(s, first.next, has(`roster.changed ${s.event.id}`));
    expect(firstSeen(second.changes)).toEqual([`roster.changed ${s.event.id}`]);
    await live.event.update({ where: { id: s.event.id }, data: { name: 'Hathor run (moved)' } });
    await changes(s, second.next, has(`event.updated ${s.event.id}`));
    await live.event.update({ where: { id: s.event.id }, data: { status: 'CANCELLED' } });
    await changes(s, second.next, has(`event.cancelled ${s.event.id}`));

    const all = await changes(s, 0, has(`event.cancelled ${s.event.id}`));
    expect(firstSeen(all.changes)).toEqual([
      `event.shared ${s.event.id}`,
      `roster.changed ${s.event.id}`,
      `event.updated ${s.event.id}`,
      `event.cancelled ${s.event.id}`,
    ]);
    const seqs = all.changes.map((c) => c.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(all.next).toBe(seqs[seqs.length - 1]);
    // Paging: limit=1 walks the same feed one at a time.
    const one = (await s.call('get', `/changes?after=0&limit=1`).expect(200)).body.data;
    expect(one).toEqual({ changes: [all.changes[0]], next: all.changes[0]!.seq });
    expect((await other.call('get', '/changes').expect(200)).body.data.changes).toEqual([]);
  });

  it('a removed event is the last change for it', async () => {
    const s = await setup();
    await s.agent.put(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(200);
    const start = (await changes(s)).next;
    await s.agent.delete(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(200);
    const after = await changes(s, start);
    expect(kinds(after.changes)).toEqual([`event.unshared ${s.event.id}`]);
    await live.event.update({ where: { id: s.event.id }, data: { name: 'Renamed' } });
    await new Promise((r) => setTimeout(r, 400));
    expect((await s.call('get', `/changes?after=${after.next}`).expect(200)).body.data.changes).toEqual([]);
  });

  it('AUTO partners hear about new events of the host', async () => {
    const s = await setup('auto');
    const start = (await s.call('get', '/changes').expect(200)).body.data.next as number;
    const made = await live.event.create({
      data: {
        guildId: s.guild.guildId,
        name: 'New op',
        startTime: new Date(Date.now() + 3600_000),
        createdById: s.manager.discordId,
      },
    });
    const b = await changes(s, start);
    expect(kinds(b.changes)).toContain(`event.updated ${made.id}`);
  });

  it('a cursor older than the kept feed is refused (410), and bad ones are 400', async () => {
    const s = await setup();
    await s.agent.put(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(200);
    const b = await changes(s);
    const oldest = b.changes[0]!.seq;
    if (oldest > 2) {
      const r = await s.call('get', '/changes?after=1').expect(410);
      expect(r.body.code).toBe('cursor_expired');
    }
    await s.call('get', '/changes?after=-1').expect(400);
    await s.call('get', '/changes?limit=500').expect(400);
  });
});

describe('webhooks', () => {
  let hook: http.Server;
  let hookUrl = '';
  let got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  let answer = 200;
  beforeAll(async () => {
    hook = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        got.push({ headers: req.headers, body });
        res.writeHead(answer).end('ignored');
      });
    });
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
    hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/asop`;
  });
  afterAll(async () => {
    await new Promise((r) => hook.close(r));
  });
  beforeEach(() => {
    got = [];
    answer = 200;
  });

  /** A webhook made through the admin route, then pointed at the local test server. */
  async function withHook(s: Setup) {
    const r = await s.agent
      .put(`${s.base}/partners/${s.partnerId}/webhook`)
      .send({ url: 'https://hooks.example.org/asop' });
    expect(r.status).toBe(200);
    await prisma.partnerWebhook.update({ where: { partnerId: s.partnerId }, data: { url: hookUrl } });
    return r.body.data as { secret: string };
  }

  it('shows the secret once, stores it encrypted, and only takes public https addresses', async () => {
    const s = await setup();
    const r = await s.agent
      .put(`${s.base}/partners/${s.partnerId}/webhook`)
      .send({ url: 'https://hooks.example.org/asop' });
    expect(r.body).toEqual({
      success: true,
      data: {
        url: 'https://hooks.example.org/asop',
        active: true,
        failures: 0,
        lastSuccessAt: null,
        lastError: null,
        disabledAt: null,
        secret: expect.stringMatching(/^whsec_/),
      },
    });
    const row = await prisma.partnerWebhook.findUniqueOrThrow({ where: { partnerId: s.partnerId } });
    expect(row.secretCipher).not.toContain(r.body.data.secret);
    const list = await s.agent.get(`${s.base}/partners`).expect(200);
    expect(JSON.stringify(list.body)).not.toContain(r.body.data.secret);
    expect((await s.call('get', '/me').expect(200)).body.data.webhook).toEqual({
      url: 'https://hooks.example.org/asop',
      active: true,
    });
    for (const url of [
      'http://hooks.example.org/x',
      'https://127.0.0.1/x',
      'https://localhost/x',
      'https://10.0.0.8/x',
    ])
      await s.agent.put(`${s.base}/partners/${s.partnerId}/webhook`).send({ url }).expect(400);
  });

  it('delivers the new changes, signed, in order, once', async () => {
    const s = await setup();
    const { secret } = await withHook(s);
    await s.agent.put(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(200);
    await deliverDueWebhooks();
    expect(got).toHaveLength(1);
    const { headers, body } = got[0]!;
    const parsed = JSON.parse(body);
    expect(parsed).toEqual({
      deliveryId: expect.stringMatching(/:\d+$/),
      changes: [
        {
          seq: expect.any(Number),
          type: 'event.shared',
          eventId: s.event.id,
          proposalId: null,
          at: expect.any(String),
        },
      ],
    });
    expect(headers['content-type']).toBe('application/json');
    expect(headers['asop-delivery-id']).toBe(parsed.deliveryId);
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(headers['asop-signature']));
    expect(m).not.toBeNull();
    const expected = crypto.createHmac('sha256', secret).update(`${m![1]}.${body}`).digest('hex');
    expect(m![2]).toBe(expected);
    expect(Math.abs(Date.now() / 1000 - Number(m![1]))).toBeLessThan(30);

    await deliverDueWebhooks();
    expect(got).toHaveLength(1); // nothing new
    const row = await prisma.partnerWebhook.findUniqueOrThrow({ where: { partnerId: s.partnerId } });
    expect(row).toMatchObject({ deliveredSeq: parsed.changes[0].seq, failures: 0, lastError: null });
    expect(row.lastSuccessAt).not.toBeNull();
  });

  it('retries on failure, then switches off; the host switches it back on', async () => {
    const s = await setup();
    await withHook(s);
    await s.agent.put(`${s.base}/events/${s.event.id}/partners/${s.partnerId}`).expect(200);
    answer = 500;
    const before = Date.now();
    await deliverDueWebhooks();
    let row = await prisma.partnerWebhook.findUniqueOrThrow({ where: { partnerId: s.partnerId } });
    expect(row).toMatchObject({ failures: 1, active: true, lastError: 'answered 500', deliveredSeq: 0 });
    expect(row.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 59_000);
    // Not due yet: nothing sent.
    await deliverDueWebhooks();
    expect(got).toHaveLength(1);
    // The last retry fails too.
    await prisma.partnerWebhook.update({ where: { id: row.id }, data: { failures: 6, nextAttemptAt: new Date(0) } });
    await deliverDueWebhooks();
    row = await prisma.partnerWebhook.findUniqueOrThrow({ where: { id: row.id } });
    expect(row.active).toBe(false);
    expect(row.disabledAt).not.toBeNull();
    const listed = (await s.agent.get(`${s.base}/partners`).expect(200)).body.data.partners[0].webhook;
    expect(listed).toMatchObject({ active: false, failures: 7, lastError: 'answered 500' });

    answer = 200;
    await s.agent.patch(`${s.base}/partners/${s.partnerId}/webhook`).send({ active: true }).expect(200);
    await deliverDueWebhooks();
    row = await prisma.partnerWebhook.findUniqueOrThrow({ where: { id: row.id } });
    expect(row).toMatchObject({ active: true, failures: 0 });
    expect(row.deliveredSeq).toBeGreaterThan(0);
  });

  it('never reaches a private address, and only https outside the tests', async () => {
    process.env['PARTNER_WEBHOOK_ALLOW_LOCAL'] = 'off';
    try {
      await expect(postDelivery('https://127.0.0.1:9/x', '{}', {})).rejects.toThrow(/not public/);
      await expect(postDelivery('https://localhost:9/x', '{}', {})).rejects.toThrow(/not public/);
      await expect(postDelivery(hookUrl, '{}', {})).rejects.toThrow(/only https/);
    } finally {
      process.env['PARTNER_WEBHOOK_ALLOW_LOCAL'] = 'on';
    }
    expect(got).toHaveLength(0);
  });
});

describe('proposals', () => {
  const start = () => new Date(Date.now() + 3 * 86_400_000).toISOString();

  it('the partner proposes, lists and reads its own proposals', async () => {
    const s = await setup();
    const other = await setup();
    const startTime = start();
    const r = await s
      .call('post', '/proposals')
      .set('Idempotency-Key', ikey())
      .send({ name: 'Joint Hathor', startTime, roles: [{ name: 'Miner', slots: 4 }], note: 'Our side brings 4 Moles' })
      .expect(201);
    const expected = {
      id: expect.any(String),
      name: 'Joint Hathor',
      description: null,
      musterPoint: null,
      startTime,
      endTime: null,
      roles: [{ name: 'Miner', count: 4 }],
      note: 'Our side brings 4 Moles',
      status: 'pending',
      eventId: null,
      reason: null,
      createdAt: expect.any(String),
      reviewedAt: null,
    };
    expect(r.body).toEqual({ success: true, data: expected });
    expect((await s.call('get', '/proposals').expect(200)).body).toEqual({
      success: true,
      data: { proposals: [expected] },
    });
    expect((await s.call('get', `/proposals/${r.body.data.id}`).expect(200)).body.data).toEqual(expected);
    await other.call('get', `/proposals/${r.body.data.id}`).expect(404);
    expect((await s.call('get', '/proposals?status=approved').expect(200)).body.data.proposals).toEqual([]);

    const past = await s
      .call('post', '/proposals')
      .set('Idempotency-Key', ikey())
      .send({ name: 'Late', startTime: new Date(Date.now() - 1000).toISOString() })
      .expect(400);
    expect(past.body).toEqual({ success: false, error: 'startTime must be in the future', code: 'bad_request' });
  });

  it('approving makes the event in the host server, shares it with the partner and tells the partner', async () => {
    const s = await setup();
    const p = (
      await s
        .call('post', '/proposals')
        .set('Idempotency-Key', ikey())
        .send({ name: 'Joint Hathor', startTime: start(), roles: [{ name: 'Miner', slots: 4 }] })
        .expect(201)
    ).body.data;
    const queue = await s.agent.get(`${s.base}/partner-proposals?status=pending`).expect(200);
    expect(queue.body.data.proposals).toEqual([{ ...p, partner: { id: s.partnerId, name: 'Toad Corp', tag: 'TOAD' } }]);

    const ok = await s.agent
      .post(`${s.base}/partner-proposals/${p.id}/approve`)
      .send({ changes: { name: 'Joint Hathor (F919 x TOAD)', musterPoint: 'Orison' } })
      .expect(200);
    expect(ok.body.data).toMatchObject({
      status: 'approved',
      eventId: expect.any(String),
      reviewedAt: expect.any(String),
      partner: { id: s.partnerId, name: 'Toad Corp', tag: 'TOAD' },
    });
    const event = await prisma.event.findUniqueOrThrow({ where: { id: ok.body.data.eventId } });
    expect(event).toMatchObject({
      guildId: s.guild.guildId,
      name: 'Joint Hathor (F919 x TOAD)',
      musterPoint: 'Orison',
      status: 'PENDING',
      createdById: s.manager.discordId,
    });
    expect(JSON.parse(event.roles)).toEqual([{ id: expect.any(String), name: 'Miner', count: 4 }]);
    expect(await prisma.eventReminder.count({ where: { eventId: event.id } })).toBe(3);

    const seen = (await s.call('get', '/events').expect(200)).body.data.events;
    expect(seen.map((e: { id: string; name: string }) => [e.id, e.name])).toEqual([
      [event.id, 'Joint Hathor (F919 x TOAD)'],
    ]);
    const feed = await changes(s, 0, (c) => c.length >= 2);
    expect(feed.changes.map((c) => [c.type, c.proposalId ?? c.eventId])).toEqual(
      expect.arrayContaining([
        ['proposal.reviewed', p.id],
        ['event.shared', event.id],
      ]),
    );
    for (let i = 0; i < 50 && !triggers.includes(`/trigger/event/${event.id}`); i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(triggers).toContain(`/trigger/event/${event.id}`);

    expect((await s.agent.post(`${s.base}/partner-proposals/${p.id}/approve`).send({}).expect(409)).body.error).toMatch(
      /already answered/,
    );
  });

  it('rejecting keeps the reason; the queue has a limit', async () => {
    const s = await setup();
    const p = (
      await s
        .call('post', '/proposals')
        .set('Idempotency-Key', ikey())
        .send({ name: 'Ganymede', startTime: start() })
        .expect(201)
    ).body.data;
    const r = await s.agent
      .post(`${s.base}/partner-proposals/${p.id}/reject`)
      .send({ reason: 'Clashes with our op' })
      .expect(200);
    expect(r.body.data).toMatchObject({
      status: 'rejected',
      reason: 'Clashes with our op',
      eventId: null,
      partner: { id: s.partnerId, tag: 'TOAD' },
    });
    expect((await s.call('get', `/proposals/${p.id}`).expect(200)).body.data.status).toBe('rejected');

    await prisma.partnerProposal.createMany({
      data: Array.from({ length: 20 }, (_, i) => ({
        partnerId: s.partnerId,
        name: `P${i}`,
        startTime: new Date(start()),
      })),
    });
    const full = await s
      .call('post', '/proposals')
      .set('Idempotency-Key', ikey())
      .send({ name: 'One more', startTime: start() })
      .expect(409);
    expect(full.body.code).toBe('too_many_proposals');
  });
});
