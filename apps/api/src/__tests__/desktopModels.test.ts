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
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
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
});
