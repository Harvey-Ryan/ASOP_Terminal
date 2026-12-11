// The desktop API contract (packages/shared/openapi/desktop.json, with the
// overlay tabs in desktop-tabs.json). ASOP Overlay keeps a pinned copy of both
// files and its CI fails when they drift, so this file is the promise:
//   1. every route under /api/desktop is in the contract, and every path in the
//      contract is a route (nothing added or removed without it);
//   2. every operation's real answer matches its schema (one call each, below);
//      the few that can't be called here are listed in NOT_CALLED with why.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import type { Router } from 'express';
import { createServer } from '../server/app.js';
import { desktopRouter } from '../server/routes/desktop.js';
import { resetDiscordRest } from '../lib/discordRest.js';
import { resetUserGuilds } from '../lib/userGuilds.js';
import { resetDesktopAccessCache } from '../lib/desktopHome.js';
import { forgetDesktopAppFeedForTests } from '../lib/desktopAppFeed.js';
import { resetPartyLimits } from '../lib/desktopParty.js';
import { resetModelState } from '../lib/desktopModels.js';
import { createUser, createGuild, createGuildSettings, createEvent } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();

const OPENAPI = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/shared/openapi');
type Spec = { paths: Record<string, Record<string, unknown>> };
const desktop = JSON.parse(readFileSync(resolve(OPENAPI, 'desktop.json'), 'utf8')) as Spec;
const tabs = JSON.parse(readFileSync(resolve(OPENAPI, 'desktop-tabs.json'), 'utf8')) as Spec;
const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormatsImport as unknown as (a: Ajv2020) => void)(ajv);
ajv.addSchema(tabs, 'desktop-tabs.json');
ajv.addSchema(desktop, 'desktop.json');

const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const ptr = (p: string) => p.replace(/~/g, '~0').replace(/\//g, '~1');

/** A contract path's operations, following a path item that points into desktop-tabs.json. */
function pathItem(path: string): { file: string; key: string; item: Record<string, unknown> } {
  const item = desktop.paths[path]!;
  const ref = item['$ref'] as string | undefined;
  if (!ref) return { file: 'desktop.json', key: path, item };
  const m = /^desktop-tabs\.json#\/paths\/(.+)$/.exec(ref);
  if (!m) throw new Error(`unexpected $ref ${ref}`);
  const key = m[1]!.replace(/~1/g, '/').replace(/~0/g, '~');
  const target = tabs.paths[key];
  if (!target) throw new Error(`${path}: ${ref} points at nothing`);
  return { file: 'desktop-tabs.json', key, item: target };
}

/** Every operation in the contract, as "METHOD /desktop/path". */
function contractOperations(): string[] {
  const out: string[] = [];
  for (const path of Object.keys(desktop.paths)) {
    const { item } = pathItem(path);
    for (const m of METHODS) if (item[m]) out.push(`${m.toUpperCase()} ${path}`);
  }
  return out.sort();
}

/** Every route the API serves under /api/desktop, as "METHOD /desktop/path" ({param} for :param). */
function servedOperations(): string[] {
  type Layer = {
    route?: { path: string; methods: Record<string, boolean> };
    name?: string;
    handle?: { stack?: Layer[] };
  };
  const out = new Set<string>();
  const walk = (stack: Layer[]) => {
    for (const l of stack) {
      if (l.route) {
        const path = '/desktop' + l.route.path.replace(/:(\w+)/g, '{$1}');
        for (const [m, on] of Object.entries(l.route.methods))
          if (on && m !== '_all') out.add(`${m.toUpperCase()} ${path}`);
      } else if (l.name === 'router' && l.handle?.stack) walk(l.handle.stack);
    }
  };
  walk((desktopRouter as unknown as { stack: Layer[] }).stack);
  return [...out].sort();
}

const called = new Set<string>();
/** Checks a real answer against the contract, and records the operation as checked. */
function expectContract(method: string, path: string, status: number, body: unknown): void {
  const { file, key, item } = pathItem(path);
  const op = item[method.toLowerCase()] as { responses: Record<string, { $ref?: string }> } | undefined;
  expect(op, `${method} ${path} is in the contract`).toBeTruthy();
  const resp = op!.responses[String(status)];
  expect(resp, `${method} ${path} lists status ${status}`).toBeTruthy();
  const pointer = resp!.$ref
    ? `${file}${resp!.$ref}/content/application~1json/schema`
    : `${file}#/paths/${ptr(key)}/${method.toLowerCase()}/responses/${status}/content/application~1json/schema`;
  const validate = ajv.getSchema(pointer);
  if (!validate) throw new Error(`no schema at ${pointer}`);
  const ok = validate(body);
  expect(ok ? [] : validate.errors, `${method} ${path} ${status} matches the contract`).toEqual([]);
  if (status >= 200 && status < 300) called.add(`${method.toUpperCase()} ${path}`);
}

/** Operations this file can't call, and where they are covered instead. */
const NOT_CALLED: Record<string, string> = {
  'POST /desktop/guilds/{guildId}/jobs/{jobId}/take': 'validated against desktop-tabs.json in desktopWrites.test.ts',
  'POST /desktop/guilds/{guildId}/jobs/{jobId}/leave': 'validated against desktop-tabs.json in desktopWrites.test.ts',
  'POST /desktop/guilds/{guildId}/loot/sessions/{sessionId}/pick':
    'validated against desktop-tabs.json in desktopWrites.test.ts',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetDiscordRest();
  resetUserGuilds();
  resetDesktopAccessCache();
  forgetDesktopAppFeedForTests();
});

let n = 0;
async function person(name: string) {
  const user = await createUser({
    discordId: String(600000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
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
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Fake Discord: everyone in `members` is in one server with the given roles; GitHub has no release. */
function fakeDiscord(guildId: string, members: Record<string, string[]>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.includes('/users/@me/guilds')) {
        const me = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer t-/, '');
        return json(me in members ? [{ id: guildId, name: 'Server', icon: null, owner: false, permissions: '0' }] : []);
      }
      const one = /\/guilds\/([^/]+)\/members\/([^/?]+)$/.exec(u);
      if (one) {
        const roles = one[1] === guildId ? members[one[2]!] : undefined;
        return roles ? json({ user: { id: one[2], username: 'x' }, roles }) : new Response('{}', { status: 404 });
      }
      if (u.endsWith(`/guilds/${guildId}/roles`))
        return json([
          { id: guildId, name: '@everyone', position: 0 },
          { id: 'view', name: 'Viewer', position: 1 },
        ]);
      if (new RegExp(`/guilds/${guildId}/members\\?`).test(u))
        return json(
          Object.entries(members).map(([id, roles]) => ({
            user: { id, username: `user${id.slice(-3)}` },
            nick: null,
            roles,
          })),
        );
      if (u.includes('/models/list.json'))
        return json({ v: 1, ships: { drak_cutlass_black: '123-0123456789abcdef' }, pilot: '9-0123456789abcdef' });
      return new Response('{}', { status: 404 }); // GitHub included: no published release
    }),
  );
}

describe('desktop API contract', () => {
  it('lists every /api/desktop route, and nothing that is not one', () => {
    const served = servedOperations();
    const contract = contractOperations();
    expect(served.length).toBeGreaterThan(20);
    expect(
      served.filter((s) => !contract.includes(s)),
      'routes missing from desktop.json',
    ).toEqual([]);
    expect(
      contract.filter((c) => !served.includes(c)),
      'desktop.json paths with no route',
    ).toEqual([]);
  });

  it('every answer matches the contract, for a member signed in from the app', async () => {
    vi.stubEnv('DESKTOP_TABS', 'on');
    vi.stubEnv('DESKTOP_WEB_LINK', 'on');
    vi.stubEnv('DESKTOP_HELP', 'on');
    vi.stubEnv('DESKTOP_PARTIES', 'on');
    const H = await createGuild({ name: 'Host' });
    await createGuildSettings(H.id, { viewerRoles: '["view"]', allianceTag: 'HST' });
    const me = await person('Member');
    const filler = await person('Filler');
    fakeDiscord(H.guildId, { [me.id]: ['view'], [filler.id]: ['view'] });
    const call = async (
      method: 'get' | 'put' | 'post' | 'delete' | 'patch',
      url: string,
      token?: string,
      body?: object,
    ) => {
      let r = request(app)[method](`/api${url}`);
      if (token) r = r.set(auth(token));
      return body ? r.send(body) : r;
    };
    const check = async (
      method: 'get' | 'put' | 'post' | 'delete' | 'patch',
      path: string,
      url: string,
      status: number,
      token?: string,
      body?: object,
    ) => {
      const res = await call(method, url, token, body);
      expect(res.status, `${method.toUpperCase()} ${url}: ${JSON.stringify(res.body)}`).toBe(status);
      expectContract(method, path, status, res.body);
      return res.body as { data?: unknown };
    };

    // Sign-in: start, pending, approved on the website, token.
    const start = (
      await check('post', '/desktop/device/start', '/desktop/device/start', 200, undefined, { label: 'PC' })
    ).data as { deviceCode: string; userCode: string };
    await check('post', '/desktop/device/token', '/desktop/device/token', 428, undefined, {
      deviceCode: start.deviceCode,
    });
    await me.agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
    const token = (
      (
        await check('post', '/desktop/device/token', '/desktop/device/token', 200, undefined, {
          deviceCode: start.deviceCode,
        })
      ).data as { token: string }
    ).token;

    // Refusals share one envelope.
    await check('get', '/desktop/me', '/desktop/me', 401);
    const noScopes = await prisma.desktopToken.findFirstOrThrow({ where: { userId: me.user.id } });
    await prisma.desktopToken.update({ where: { id: noScopes.id }, data: { scopes: '[]' } });
    await check('get', '/desktop/loot/recent', '/desktop/loot/recent', 403, token);
    await prisma.desktopToken.update({ where: { id: noScopes.id }, data: { scopes: noScopes.scopes } });

    await check('get', '/desktop/me', '/desktop/me', 200, token);
    await check('post', '/desktop/web-link', '/desktop/web-link', 200, token, { path: '/dashboard' });
    await check('get', '/desktop/app/latest', '/desktop/app/latest?app=asop-overlay&channel=stable', 200);

    // Owned blueprints.
    await check('put', '/desktop/blueprints', '/desktop/blueprints', 200, token, {
      batchId: '0b7c6a52-4f0e-4c55-9a43-1d1f2f6b9a10',
      changes: [
        { name: 'Arclight Pistol', owned: true, changedAt: new Date().toISOString(), source: 'LOG', channel: 'LIVE' },
      ],
    });
    await check('get', '/desktop/blueprints', '/desktop/blueprints', 200, token);
    await check('get', '/desktop/guilds', '/desktop/guilds', 200, token);
    await check(
      'get',
      '/desktop/guilds/{guildId}/blueprints',
      `/desktop/guilds/${H.guildId}/blueprints?name=Arclight%20Pistol`,
      200,
      token,
    );

    // Events: an op starting in 10 minutes with one Pilot slot, which Filler takes from the website.
    const op = await createEvent(H.guildId, filler.id, {
      name: 'Contract op',
      startTime: new Date(Date.now() + 10 * 60_000),
      roles: '[{"id":"p","name":"Pilot","count":1},{"id":"g","name":"Gunner","count":2}]',
    });
    await filler.agent.put(`/api/guilds/${H.guildId}/events/${op.id}/rsvp`).send({ role: 'p' }).expect(200);
    const rsvp = `/desktop/guilds/${H.guildId}/events/${op.id}/rsvp`;
    const waitlist = `/desktop/guilds/${H.guildId}/events/${op.id}/waitlist`;
    await check('put', '/desktop/guilds/{guildId}/events/{eventId}/rsvp', rsvp, 200, token, { role: 'g' });
    await check('get', '/desktop/events', '/desktop/events', 200, token);
    await check('put', '/desktop/guilds/{guildId}/events/{eventId}/waitlist', waitlist, 200, token, { role: 'p' });
    await check('delete', '/desktop/guilds/{guildId}/events/{eventId}/waitlist', waitlist, 200, token);
    await check('delete', '/desktop/guilds/{guildId}/events/{eventId}/rsvp', rsvp, 200, token);

    // Alerts: the op starting soon is one (Member signed up again for it).
    await call('put', rsvp, token, { role: 'g' });
    const alerts = (await check('get', '/desktop/alerts', '/desktop/alerts', 200, token)).data as { id: string }[];
    expect(alerts.length).toBeGreaterThan(0);
    await check('post', '/desktop/alerts/ack', '/desktop/alerts/ack', 200, token, { id: alerts[0]!.id });

    // Home: a loot roll Member won, and presence.
    const session = await prisma.lootSession.create({ data: { eventId: op.id, guildId: H.guildId } });
    const item = await prisma.lootItem.create({ data: { sessionId: session.id, name: 'Gold', quantity: 1 } });
    await prisma.lootAssignment.create({ data: { itemId: item.id, userId: me.id, username: me.name, rollValue: 77 } });
    await check('get', '/desktop/loot/recent', '/desktop/loot/recent', 200, token);
    await check('put', '/desktop/presence', '/desktop/presence', 200, token, { inGame: true, sharing: true });
    await check('get', '/desktop/presence', '/desktop/presence', 200, token);
    await check('get', '/desktop/roles', '/desktop/roles', 200, token);
    await prisma.guildSettings.updateMany({
      where: { guild: { guildId: H.guildId } },
      data: {
        gameNotice: 'Op tonight',
        gameNoticeUntil: new Date(Date.now() + 86_400_000),
        gameHangout: 'Levski (Nyx)',
      },
    });
    const orgNotices = await check('get', '/desktop/org-notices', '/desktop/org-notices', 200, token);
    expect((orgNotices.data as { servers: unknown[] }).servers).toHaveLength(1);

    // Help calls (v1.74.0): Filler's call, which Member answers; then Member's own.
    const fillerCall = await prisma.helpCall.create({
      data: { discordId: filler.id, username: filler.name, kind: 'medic', system: 'Stanton', place: 'Daymar' },
    });
    await check('post', '/desktop/help/{id}/onit', `/desktop/help/${fillerCall.id}/onit`, 200, token);
    await check('post', '/desktop/help', '/desktop/help', 200, token, {
      kind: 'fuel',
      system: 'Pyro',
      place: 'Ruin Station',
      handle: 'Member_RSI',
      vitals: { health: 80, oxygen: 55, fuel: 3 },
    });
    await check('patch', '/desktop/help', '/desktop/help', 200, token, {
      vitals: { health: 70 },
      shard: 'pub_use1b_1',
    });
    await check('get', '/desktop/help', '/desktop/help', 200, token);
    await check('delete', '/desktop/help', '/desktop/help', 200, token);
    await check('post', '/desktop/help/{id}/onit', '/desktop/help/nope/onit', 404, token);

    // Parties (v1.75.0): Member makes one, Filler is in it, then taken out, asks back in and is let in.
    type PartyWrite = { done: string; state: { party: { code: string } } };
    const made = (await check('post', '/desktop/party', '/desktop/party', 200, token, { private: true }))
      .data as PartyWrite;
    await check('patch', '/desktop/party', '/desktop/party', 200, token, { private: false });
    const party = await prisma.party.findFirstOrThrow({ where: { leaderId: me.id } });
    await prisma.partyMember.create({ data: { discordId: filler.id, partyId: party.id, username: filler.name } });
    const fillerPath = `/desktop/party/members/${filler.id}`;
    await check('patch', '/desktop/party/members/{discordId}', fillerPath, 200, token, { squad: 'A', squadLead: true });
    await check('put', '/desktop/party/beat', '/desktop/party/beat', 200, token, {
      away: false,
      vitals: { health: 80 },
    });
    await check('get', '/desktop/party', '/desktop/party', 200, token);
    await check('post', '/desktop/party/invites', '/desktop/party/invites', 200, token, { discordId: filler.id });
    await check('post', '/desktop/party/calls', '/desktop/party/calls', 200, token, {
      kind: 'emote',
      what: 'o7',
      to: filler.id,
    });
    resetPartyLimits(); // one call per 2 s
    await check('post', '/desktop/party/callouts', '/desktop/party/callouts', 200, token, { what: 'hold', to: 'A' });
    const heard = (await check('get', '/desktop/party', '/desktop/party?since=0', 200, token)).data as {
      events: unknown[];
    };
    expect(heard.events).toHaveLength(2);
    // Taking someone out gives the party a new code.
    const out = (await check('delete', '/desktop/party/members/{discordId}', fillerPath, 200, token))
      .data as PartyWrite;
    expect(out.state.party.code).not.toBe(made.state.party.code);
    await check('post', '/desktop/party/join', '/desktop/party/join', 200, token, { code: out.state.party.code });
    const joinAsk = await prisma.partyAsk.create({
      data: {
        partyId: party.id,
        kind: 'request',
        fromId: filler.id,
        fromName: filler.name,
        toId: me.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await check('post', '/desktop/party/asks/{id}', `/desktop/party/asks/${joinAsk.id}`, 200, token, { yes: true });
    await check('post', '/desktop/party/end', '/desktop/party/end', 200, token);
    await check('post', '/desktop/party/leave', '/desktop/party/leave', 200, token);
    await check('post', '/desktop/party/join', '/desktop/party/join', 404, token, { code: 'ZZZ-ZZZ' });

    // Overlay tabs (reads).
    await check('get', '/desktop/loot', '/desktop/loot', 200, token);
    await check('get', '/desktop/trades', '/desktop/trades', 200, token);
    await check('get', '/desktop/jobs', '/desktop/jobs', 200, token);

    // The notice stream stays open, so only its status and type are read before hanging up.
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const head = await new Promise<{ status: number; type: string }>((done, fail) => {
        const req = http.get(`http://127.0.0.1:${port}/api/desktop/alerts/stream`, { headers: auth(token) }, (res) => {
          done({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? '') });
          req.destroy();
        });
        req.on('error', fail);
      });
      expect(head).toEqual({ status: 200, type: expect.stringMatching(/^text\/event-stream/) });
      const streamOp = pathItem('/desktop/alerts/stream').item['get'] as {
        responses: Record<string, { content: Record<string, unknown> }>;
      };
      expect(Object.keys(streamOp.responses['200']!.content)).toEqual(['text/event-stream']);
      called.add('GET /desktop/alerts/stream');
    } finally {
      server.close();
    }

    // 3D models (v1.78.0): the bucket's list and a link to one.
    vi.stubEnv('DESKTOP_MODELS', 'on');
    vi.stubEnv('MODELS_BUCKET', 'models');
    vi.stubEnv('MODELS_ENDPOINT', 'https://storage.example');
    vi.stubEnv('MODELS_ACCESS_KEY_ID', 'id');
    vi.stubEnv('MODELS_SECRET_ACCESS_KEY', 'secret');
    resetModelState();
    await check('get', '/desktop/models', '/desktop/models', 200, token);
    await check('get', '/desktop/models/{kind}/{name}', '/desktop/models/ship/drak_cutlass_black', 200, token);
    await check('get', '/desktop/models/{kind}/{name}', '/desktop/models/ship/..%2Fx', 404, token);
    // Uploads (v1.79.0): refused for a member, then as a named uploader.
    const files = [{ kind: 'ship', name: 'drak_cutlass_black', size: 1234 }];
    const list = { v: 1, ships: { drak_cutlass_black: '1234-0123456789abcdef' } };
    await check('post', '/desktop/models/uploads', '/desktop/models/uploads', 403, token, { files });
    vi.stubEnv('MODELS_UPLOADERS', me.id);
    await check('post', '/desktop/models/uploads', '/desktop/models/uploads', 200, token, { files });
    await check('post', '/desktop/models/uploads', '/desktop/models/uploads', 400, token, { files: [] });
    await check('put', '/desktop/models/list', '/desktop/models/list', 200, token, { list });
    await check('put', '/desktop/models/list', '/desktop/models/list', 400, token, { list: { v: 1 } });

    // Error reports (only sent when the player turned them on).
    await check('post', '/desktop/errors', '/desktop/errors', 202, token, { message: 'boom', kind: 'error' });
    await check('post', '/desktop/errors', '/desktop/errors', 400, token, {});

    await check('post', '/desktop/sign-out', '/desktop/sign-out', 200, token);
    await check('get', '/desktop/me', '/desktop/me', 401, token);

    // Every operation was checked here, or is listed with where it is checked.
    const unchecked = contractOperations().filter((o) => !called.has(o) && !(o in NOT_CALLED));
    expect(unchecked, 'operations no test checks against the contract').toEqual([]);
  });
});
