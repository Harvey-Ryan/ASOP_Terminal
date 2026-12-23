// The Partner API contract (packages/shared/openapi/partner.json) is the
// promise to other orgs' tools:
//   1. every route under /api/v1/partner is in it, and every path in it is a route;
//   2. every operation's real answer matches its schema, refusals included.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import { createServer } from '../server/app.js';
import { partnerApiRouter } from '../server/routes/partnerApi.js';
import { resetPartnerRateLimits } from '../lib/partnerAuth.js';
import { setPartnerChangeSettleMs, SETTLE_MS } from '../lib/partnerChanges.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const SPEC_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/shared/openapi/partner.json');
type Op = { responses: Record<string, { $ref?: string; content?: unknown }> };
const spec = JSON.parse(readFileSync(SPEC_FILE, 'utf8')) as { paths: Record<string, Record<string, Op>> };
const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormatsImport as unknown as (a: Ajv2020) => void)(ajv);
ajv.addSchema(spec, 'partner.json');
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const ptr = (p: string) => p.replace(/~/g, '~0').replace(/\//g, '~1');

const prevEnabled = process.env['PARTNER_API_ENABLED'];
beforeAll(() => {
  process.env['PARTNER_API_ENABLED'] = 'on';
  setPartnerChangeSettleMs(0);
});
afterAll(() => {
  process.env['PARTNER_API_ENABLED'] = prevEnabled;
  setPartnerChangeSettleMs(SETTLE_MS);
});
beforeEach(() => resetPartnerRateLimits());

function contractOperations(): string[] {
  const out: string[] = [];
  for (const [path, item] of Object.entries(spec.paths))
    for (const m of METHODS) if (item[m]) out.push(`${m.toUpperCase()} ${path}`);
  return out.sort();
}

function servedOperations(): string[] {
  type Layer = { route?: { path: string; methods: Record<string, boolean> } };
  const out = new Set<string>();
  for (const l of (partnerApiRouter as unknown as { stack: Layer[] }).stack)
    if (l.route)
      for (const [m, on] of Object.entries(l.route.methods))
        if (on && m !== '_all') out.add(`${m.toUpperCase()} /v1/partner${l.route.path.replace(/:(\w+)/g, '{$1}')}`);
  return [...out].sort();
}

const called = new Set<string>();
function expectContract(method: string, path: string, res: request.Response): void {
  const op = spec.paths[path]?.[method.toLowerCase()];
  expect(op, `${method} ${path} is in the contract`).toBeTruthy();
  const resp = op!.responses[String(res.status)];
  expect(resp, `${method} ${path} lists status ${res.status}`).toBeTruthy();
  if (res.status === 304) return;
  const pointer = resp!.$ref
    ? `partner.json${resp!.$ref}/content/application~1json/schema`
    : `partner.json#/paths/${ptr(path)}/${method.toLowerCase()}/responses/${res.status}/content/application~1json/schema`;
  const validate = ajv.getSchema(pointer);
  if (!validate) throw new Error(`no schema at ${pointer}`);
  const ok = validate(res.body);
  expect(ok ? [] : validate.errors, `${method} ${path} ${res.status} matches the contract`).toEqual([]);
  if (res.status >= 200 && res.status < 300) called.add(`${method.toUpperCase()} ${path}`);
}

describe('partner API contract', () => {
  it('lists every /api/v1/partner route, and nothing that is not one', () => {
    const served = servedOperations();
    const contract = contractOperations();
    expect(served.length).toBeGreaterThanOrEqual(10);
    expect(
      served.filter((s) => !contract.includes(s)),
      'routes missing from partner.json',
    ).toEqual([]);
    expect(
      contract.filter((c) => !served.includes(c)),
      'partner.json paths with no route',
    ).toEqual([]);
  });

  it('every answer matches the contract', async () => {
    const guild = await createGuild({ name: 'Fleet Nine One Nine' });
    await createGuildSettings(guild.id, { allianceTag: 'F919' });
    const manager = await createUser({ discordId: '100000000000000009' });
    const agent = request.agent(app);
    await agent.post('/test/login').send({ userId: manager.id, managedGuildIds: [guild.guildId] });
    const base = `/api/guilds/${guild.guildId}`;
    const partnerId = (await agent.post(`${base}/partners`).send({ name: 'Toad', tag: 'TOAD' }).expect(201)).body.data
      .id as string;
    const key = (await agent.post(`${base}/partners/${partnerId}/keys`).send({ label: 'k' }).expect(201)).body.data
      .key as string;
    const event = await createEvent(guild.guildId, manager.discordId, {
      roles: JSON.stringify([{ id: 'r1', name: 'Pilot', count: 1 }]),
      briefingPublishedAt: new Date(),
      briefingSummary: 'Mine Hathor',
    });
    await prisma.eventRsvp.create({ data: { eventId: event.id, userId: 'host-1', username: 'Hosty', role: 'r1' } });
    await agent.put(`${base}/events/${event.id}/partners/${partnerId}`).expect(200);

    let n = 0;
    const go = async (method: 'get' | 'put' | 'delete' | 'post', path: string, real: string, body?: unknown) => {
      let r = request(app)[method](`/api${real}`).set('Authorization', `Bearer ${key}`);
      if (method !== 'get') r = r.set('Idempotency-Key', `contract-${Date.now()}-${++n}`);
      const res = await (body === undefined ? r : r.send(body as object));
      expectContract(method, path, res);
      return res;
    };
    const E = `/v1/partner/events/${event.id}`;
    const A = '300000000000000001';
    const SU = '/v1/partner/events/{eventId}/signups/{discordId}';

    const spec200 = await request(app).get('/api/v1/partner/openapi.json').expect(200);
    expect(spec200.body.info.title).toMatch(/Partner API/);
    called.add('GET /v1/partner/openapi.json');

    await go('get', '/v1/partner/me', '/v1/partner/me');
    await go('get', '/v1/partner/events', '/v1/partner/events');
    await go('get', '/v1/partner/events', '/v1/partner/events?status=bogus');
    await go('get', '/v1/partner/events/{eventId}', E);
    await go('get', '/v1/partner/events/{eventId}', '/v1/partner/events/nope');
    await go('get', '/v1/partner/events/{eventId}/roster', `${E}/roster`);
    await go('put', SU, `${E}/signups/${A}`, { displayName: 'Ace' }); // 201
    await go('put', SU, `${E}/signups/${A}`, { roleId: 'r1' }); // 200, in line for the full role
    await go('put', SU, `${E}/signups/300000000000000002`, { displayName: 'Bee', roleId: 'gone' }); // 400 unknown_role
    const roster = await go('get', '/v1/partner/events/{eventId}/roster', `${E}/roster`);
    expect(roster.body.data.entries.map((e: { status: string }) => e.status)).toEqual(['confirmed', 'waitlisted']);
    await go('delete', SU, `${E}/signups/${A}`);
    await go('delete', SU, `${E}/signups/${A}`); // 404 not_signed_up
    const prop = await go('post', '/v1/partner/proposals', '/v1/partner/proposals', {
      name: 'Joint op',
      startTime: new Date(Date.now() + 86_400_000).toISOString(),
      roles: [{ name: 'Miner', slots: 2 }],
    });
    await go('post', '/v1/partner/proposals', '/v1/partner/proposals', { name: '' }); // 400
    await go('get', '/v1/partner/proposals', '/v1/partner/proposals');
    await go('get', '/v1/partner/proposals/{proposalId}', `/v1/partner/proposals/${prop.body.data.id}`);
    await agent.post(`${base}/partner-proposals/${prop.body.data.id}/reject`).send({ reason: 'No' }).expect(200);
    await go('get', '/v1/partner/proposals/{proposalId}', `/v1/partner/proposals/${prop.body.data.id}`);
    const feed = await go('get', '/v1/partner/changes', '/v1/partner/changes');
    expect(feed.body.data.changes.length).toBeGreaterThan(0);
    await go('get', '/v1/partner/changes', '/v1/partner/changes?after=x'); // 400

    // A refusal with no key matches the Error shape too.
    const anon = await request(app).get('/api/v1/partner/me');
    expectContract('get', '/v1/partner/me', anon);
    expect(anon.status).toBe(401);

    expect(
      contractOperations().filter((op) => !called.has(op)),
      'operations never called',
    ).toEqual([]);
  });
});
