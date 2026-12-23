// v1.78.0: Toad Uplink's 3D models from a private bucket (docs/features/desktop/models.md).
// The switch, the cleaned list (cached, last copy when the bucket fails), signed links
// that name only real kinds and names, the per-device caps and old tokens.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { DESKTOP_SCOPES, MODEL_LIMITS } from '@dem/shared';
import { createServer } from '../server/app.js';
import { resetModelState, desktopModelLink } from '../lib/desktopModels.js';
import { createUser } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();

const LIST = {
  v: 1,
  ships: { drak_cutlass_black: '123-0123456789abcdef', '../evil': '1-0123456789abcdef' },
  pilot: '9-0123456789abcdef',
};
let bucketCalls = 0;
let bucketDown = false;
let written: { url: string; body: string; length: string | null }[] = [];

function bucketEnv() {
  vi.stubEnv('DESKTOP_MODELS', 'on');
  vi.stubEnv('MODELS_BUCKET', 'models');
  vi.stubEnv('MODELS_ENDPOINT', 'https://storage.example');
  vi.stubEnv('MODELS_ACCESS_KEY_ID', 'id');
  vi.stubEnv('MODELS_SECRET_ACCESS_KEY', 'secret');
}

beforeEach(() => {
  bucketEnv();
  bucketCalls = 0;
  bucketDown = false;
  written = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === 'PUT') {
        if (bucketDown) return new Response('no', { status: 500 });
        const h = new Headers(init.headers);
        written.push({ url: u, body: String(init.body), length: h.get('content-length') });
        return new Response('', { status: 200 });
      }
      if (u.startsWith('https://models.storage.example/models/list.json?')) {
        bucketCalls++;
        if (bucketDown) return new Response('no', { status: 500 });
        return new Response(JSON.stringify(LIST), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetModelState();
});

let n = 0;
async function token() {
  const user = await createUser({
    discordId: String(710000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
    username: `m${n}`,
  });
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });
  const start = (await request(app).post('/api/desktop/device/start').send({ label: 'PC' }).expect(200)).body.data;
  await agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  const t = (await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200))
    .body.data.token as string;
  return { user, t };
}
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('desktop models', () => {
  it('is off without the switch or the bucket, before any sign-in check', async () => {
    vi.stubEnv('DESKTOP_MODELS', '');
    let r = await request(app).get('/api/desktop/models');
    expect([r.status, r.body.code]).toEqual([404, 'not_enabled']);
    bucketEnv();
    vi.stubEnv('MODELS_SECRET_ACCESS_KEY', '');
    r = await request(app).get('/api/desktop/models/ship/drak_cutlass_black');
    expect([r.status, r.body.code]).toEqual([404, 'not_enabled']);
  });

  it('lists the models (cleaned), keeping the list and the last good copy', async () => {
    const { t } = await token();
    const r = await request(app).get('/api/desktop/models').set(auth(t)).expect(200);
    expect(r.body.data.models.ships).toEqual({ drak_cutlass_black: '123-0123456789abcdef' });
    expect(r.body.data.models.pilot).toBe('9-0123456789abcdef');
    expect(r.headers['cache-control']).toBe('no-store');
    await request(app).get('/api/desktop/models').set(auth(t)).expect(200);
    expect(bucketCalls).toBe(1);
  });

  it('says unavailable when the bucket fails and nothing is kept', async () => {
    bucketDown = true;
    const { t } = await token();
    const r = await request(app).get('/api/desktop/models').set(auth(t));
    expect([r.status, r.body.code]).toEqual([503, 'unavailable']);
  });

  it('signs a short-lived link to a real kind and name only', async () => {
    const { t } = await token();
    const r = await request(app).get('/api/desktop/models/ship/drak_cutlass_black').set(auth(t)).expect(200);
    const url = new URL(r.body.data.url);
    expect(url.host).toBe('models.storage.example');
    expect(url.pathname).toBe('/models/ships/drak_cutlass_black.thm');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(r.body.data.expiresAt) - Date.parse(r.body.data.serverNow)).toBe(300_000);
    expect((await request(app).get('/api/desktop/models/pilot/pilot').set(auth(t))).status).toBe(200);
    for (const bad of ['ship/DRAK', 'ship/..%2Fx', 'nope/x', 'pilot/other', 'toString/x']) {
      const b = await request(app).get(`/api/desktop/models/${bad}`).set(auth(t));
      expect([b.status, b.body.code], bad).toEqual([404, 'no_model']);
    }
  });

  it('caps links per device', () => {
    const now = new Date();
    for (let i = 0; i < MODEL_LIMITS.link[0]; i++) desktopModelLink('dev-a', 'ship', 'x', now);
    expect(() => desktopModelLink('dev-a', 'ship', 'x', now)).toThrow(/Too many/);
    expect(() => desktopModelLink('dev-b', 'ship', 'x', now)).not.toThrow();
  });

  it('caps model lists per device', async () => {
    const { t } = await token();
    for (let i = 0; i < MODEL_LIMITS.list[0]; i++)
      await request(app).get('/api/desktop/models').set(auth(t)).expect(200);
    const r = await request(app).get('/api/desktop/models').set(auth(t));
    expect([r.status, r.body.code]).toEqual([429, 'rate_limited']);
  });

  it('needs models:read', async () => {
    const { user, t } = await token();
    await prisma.desktopToken.updateMany({
      where: { userId: user.id },
      data: { scopes: JSON.stringify(DESKTOP_SCOPES.filter((s) => s !== 'models:read')) },
    });
    const r = await request(app).get('/api/desktop/models').set(auth(t));
    expect([r.status, r.body.code]).toEqual([403, 'missing_scope']);
  });

  describe('uploads (v1.79.0)', () => {
    const files = [
      { kind: 'ship', name: 'drak_cutlass_black', size: 1234 },
      { kind: 'pilot', name: 'pilot', size: 99 },
    ];
    const NEW_LIST = { v: 1, ships: { drak_cutlass_black: '1234-0123456789abcdef' }, pilot: '99-0123456789abcdef' };

    it('refuses everyone but the uploaders', async () => {
      const { t } = await token();
      let r = await request(app).post('/api/desktop/models/uploads').set(auth(t)).send({ files });
      expect([r.status, r.body.code]).toEqual([403, 'not_uploader']);
      r = await request(app).put('/api/desktop/models/list').set(auth(t)).send({ list: NEW_LIST });
      expect([r.status, r.body.code]).toEqual([403, 'not_uploader']);
      expect(written).toEqual([]);
    });

    it('gives an uploader PUT links that take exactly the size asked for', async () => {
      const { user, t } = await token();
      vi.stubEnv('MODELS_UPLOADERS', `123456789, ${user.discordId}`);
      const r = await request(app).post('/api/desktop/models/uploads').set(auth(t)).send({ files }).expect(200);
      expect(r.body.data.uploads.map((u: { name: string }) => u.name)).toEqual(['drak_cutlass_black', 'pilot']);
      const url = new URL(r.body.data.uploads[0].url);
      expect(url.pathname).toBe('/models/ships/drak_cutlass_black.thm');
      expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(new URL(r.body.data.uploads[1].url).pathname).toBe('/models/pilot/pilot.glb');
      for (const bad of [
        {},
        { files: [] },
        { files: [{ kind: 'ship', name: '../x', size: 1 }] },
        { files: [{ kind: 'ship', name: 'x', size: 0 }] },
        { files: [{ kind: 'ship', name: 'x', size: 16 * 1024 * 1024 + 1 }] },
        { files: Array.from({ length: 201 }, () => files[0]) },
      ]) {
        const b = await request(app).post('/api/desktop/models/uploads').set(auth(t)).send(bad);
        expect([b.status, b.body.code], JSON.stringify(bad).slice(0, 60)).toEqual([400, 'bad_request']);
      }
    });

    it('replaces the list (cleaned), serves it at once and logs who did it', async () => {
      const { user, t } = await token();
      vi.stubEnv('MODELS_UPLOADERS', user.discordId);
      const r = await request(app)
        .put('/api/desktop/models/list')
        .set(auth(t))
        .send({ list: { ...NEW_LIST, ships: { ...NEW_LIST.ships, 'BAD NAME': '1-0123456789abcdef' } } })
        .expect(200);
      expect(r.body.data.counts).toMatchObject({ ships: 1, pilot: 1, items: 0 });
      expect(written).toHaveLength(1);
      expect(new URL(written[0]!.url).pathname).toBe('/models/list.json');
      expect(JSON.parse(written[0]!.body).ships).toEqual(NEW_LIST.ships);
      expect(written[0]!.length).toBe(String(Buffer.byteLength(written[0]!.body)));
      const got = await request(app).get('/api/desktop/models').set(auth(t)).expect(200);
      expect(got.body.data.models.ships).toEqual(NEW_LIST.ships);
      expect(bucketCalls).toBe(0);
      const log = await prisma.adminLog.findFirst({ where: { kind: 'models.list', actorId: user.discordId } });
      expect(log?.summary).toMatch(/1 ships/);
    });

    it('refuses an empty or broken list, and says so when the bucket fails', async () => {
      const { user, t } = await token();
      vi.stubEnv('MODELS_UPLOADERS', user.discordId);
      for (const list of [null, { v: 2 }, { v: 1 }]) {
        const b = await request(app).put('/api/desktop/models/list').set(auth(t)).send({ list });
        expect([b.status, b.body.code]).toEqual([400, 'bad_request']);
      }
      bucketDown = true;
      const r = await request(app).put('/api/desktop/models/list').set(auth(t)).send({ list: NEW_LIST });
      expect([r.status, r.body.code]).toEqual([503, 'unavailable']);
    });

    it('takes a list bigger than other bodies', async () => {
      const { user, t } = await token();
      vi.stubEnv('MODELS_UPLOADERS', user.discordId);
      const ships: Record<string, string> = {};
      for (let i = 0; i < 4000; i++) ships[`ship_number_${i}_long_name`] = '123456-0123456789abcdef';
      const r = await request(app)
        .put('/api/desktop/models/list')
        .set(auth(t))
        .send({ list: { v: 1, ships } });
      expect(r.status).toBe(200);
      expect(r.body.data.counts.ships).toBe(4000);
    });

    it('needs models:write', async () => {
      const { user, t } = await token();
      vi.stubEnv('MODELS_UPLOADERS', user.discordId);
      await prisma.desktopToken.updateMany({
        where: { userId: user.id },
        data: { scopes: JSON.stringify(DESKTOP_SCOPES.filter((s) => s !== 'models:write')) },
      });
      const r = await request(app).post('/api/desktop/models/uploads').set(auth(t)).send({ files });
      expect([r.status, r.body.code]).toEqual([403, 'missing_scope']);
    });
  });
});
