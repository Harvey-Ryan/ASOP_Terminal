// One login (v1.70.0): the desktop app's "Open on website" lands signed in
// (POST /api/desktop/web-link, GET /api/auth/desktop-link).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { WEB_LINK_TTL_MS, MAX_WEB_LINKS_PER_DEVICE, DESKTOP_SCOPES } from '@dem/shared';
import { createServer } from '../server/app.js';
import { sha256 } from '../lib/desktopAuth.js';
import { redeemWebLink } from '../lib/desktopWebLink.js';
import { createUser } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();
const WEB = 'http://localhost:5173';

beforeEach(() => {
  process.env['DESKTOP_WEB_LINK'] = 'on';
});
afterEach(() => {
  delete process.env['DESKTOP_WEB_LINK'];
});

let n = 0;
async function person(name = 'Pilot') {
  const user = await createUser({
    discordId: String(300000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
    globalName: `${name} ${n}`,
  });
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });
  return { user, agent };
}

/** Signs a person's app in through the real device-code flow. */
async function linkDevice(p: Awaited<ReturnType<typeof person>>) {
  const start = (
    await request(app).post('/api/desktop/device/start').send({ label: 'Gaming PC', appVersion: '3.1.0' }).expect(200)
  ).body.data;
  await p.agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  const tok = (await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200))
    .body.data;
  return { token: tok.token as string, deviceId: tok.deviceId as string };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

function webLink(token: string, path?: string) {
  return request(app)
    .post('/api/desktop/web-link')
    .set(auth(token))
    .send(path === undefined ? {} : { path });
}

describe('one login: desktop app to website', () => {
  it('new devices get the web:link scope', async () => {
    const p = await person();
    const { token } = await linkDevice(p);
    const me = (await request(app).get('/api/desktop/me').set(auth(token)).expect(200)).body.data;
    expect(me.scopes).toContain('web:link');
    expect(DESKTOP_SCOPES).toContain('web:link');
  });

  it('a code opens the website signed in as the app’s person, once', async () => {
    const p = await person();
    const { token } = await linkDevice(p);
    const res = (await webLink(token, '/dashboard/jobs').expect(200)).body.data;
    expect(res.code).toMatch(/^asopw_[A-Za-z0-9_-]{43}$/);
    expect(res.path).toBe('/dashboard/jobs');
    expect(new Date(res.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(WEB_LINK_TTL_MS);
    // Only the hash is stored.
    const row = await prisma.desktopWebLink.findFirstOrThrow({ where: { codeHash: sha256(res.code) } });
    expect(JSON.stringify(row)).not.toContain(res.code);

    const browser = request.agent(app); // a browser that isn't signed in
    await browser.get('/api/auth/me').expect(401);
    const go = await browser.get(`/api/auth/desktop-link?code=${res.code}`).expect(302);
    expect(go.headers['location']).toBe(`${WEB}/dashboard/jobs`);
    expect(go.headers['cache-control']).toBe('no-store');
    const me = (await browser.get('/api/auth/me').expect(200)).body.data;
    expect(me.user.id).toBe(p.user.discordId);

    // A second use (another browser) gets the sign-in page, returning to the same page.
    const again = await request(app).get(`/api/auth/desktop-link?code=${res.code}`).expect(302);
    expect(again.headers['location']).toBe(
      `${WEB}/login?error=desktop_link_used&next=${encodeURIComponent('/dashboard/jobs')}`,
    );
  });

  it('two browsers racing one code: only one gets in', async () => {
    const p = await person();
    const { token } = await linkDevice(p);
    const { code } = (await webLink(token).expect(200)).body.data;
    const results = await Promise.all([redeemWebLink(code), redeemWebLink(code), redeemWebLink(code)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('lands only on the dashboard or the tools; anything else goes to /dashboard', async () => {
    const p = await person();
    const { token } = await linkDevice(p);
    for (const bad of ['https://evil.example/x', '//evil.example', '/api/me/delete', '/dashboard\\..', 42]) {
      const res = (await request(app).post('/api/desktop/web-link').set(auth(token)).send({ path: bad }).expect(200))
        .body.data;
      expect(res.path).toBe('/dashboard');
    }
    expect((await webLink(token, '/tools/mining?ore=quantanium').expect(200)).body.data.path).toBe(
      '/tools/mining?ore=quantanium',
    );
  });

  it('an expired code, an unknown code, or a signed-out device signs nobody in', async () => {
    const p = await person();
    const { token, deviceId } = await linkDevice(p);

    const { code: old } = (await webLink(token, '/dashboard').expect(200)).body.data;
    await prisma.desktopWebLink.update({
      where: { codeHash: sha256(old) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const b1 = request.agent(app);
    expect((await b1.get(`/api/auth/desktop-link?code=${old}`).expect(302)).headers['location']).toMatch(
      /error=desktop_link_expired/,
    );
    await b1.get('/api/auth/me').expect(401);

    const b2 = request.agent(app);
    expect((await b2.get(`/api/auth/desktop-link?code=asopw_${'A'.repeat(43)}`).expect(302)).headers['location']).toBe(
      `${WEB}/login?error=desktop_link_invalid`,
    );
    expect((await b2.get('/api/auth/desktop-link').expect(302)).headers['location']).toBe(
      `${WEB}/login?error=desktop_link_invalid`,
    );
    await b2.get('/api/auth/me').expect(401);

    // Signed out on the Desktop apps page after asking for the link.
    const { code } = (await webLink(token, '/dashboard').expect(200)).body.data;
    await prisma.desktopToken.update({ where: { id: deviceId }, data: { revokedAt: new Date() } });
    const b3 = request.agent(app);
    expect((await b3.get(`/api/auth/desktop-link?code=${code}`).expect(302)).headers['location']).toMatch(
      /error=desktop_link_signed_out/,
    );
    await b3.get('/api/auth/me').expect(401);
  });

  it('a device keeps only its newest few unused links', async () => {
    const p = await person();
    const { token, deviceId } = await linkDevice(p);
    const codes: string[] = [];
    for (let i = 0; i < MAX_WEB_LINKS_PER_DEVICE + 3; i++)
      codes.push((await webLink(token).expect(200)).body.data.code);
    expect(await prisma.desktopWebLink.count({ where: { tokenId: deviceId } })).toBe(MAX_WEB_LINKS_PER_DEVICE);
    expect((await redeemWebLink(codes[0])).ok).toBe(false);
    expect((await redeemWebLink(codes[codes.length - 1])).ok).toBe(true);
  });

  it('needs a desktop token with web:link; old tokens are asked to sign in again', async () => {
    await request(app).post('/api/desktop/web-link').send({}).expect(401);
    const p = await person();
    const { token, deviceId } = await linkDevice(p);
    await prisma.desktopToken.update({
      where: { id: deviceId },
      data: { scopes: JSON.stringify(DESKTOP_SCOPES.filter((s) => s !== 'web:link')) },
    });
    expect((await webLink(token).expect(403)).body.code).toBe('missing_scope');
    // A website cookie is not a desktop token.
    await p.agent.post('/api/desktop/web-link').send({}).expect(401);
  });

  it('is off unless DESKTOP_WEB_LINK=on, on both ends', async () => {
    const p = await person();
    const { token } = await linkDevice(p);
    const { code } = (await webLink(token).expect(200)).body.data;
    delete process.env['DESKTOP_WEB_LINK'];
    expect((await webLink(token).expect(404)).body.code).toBe('not_enabled');
    const b = request.agent(app);
    expect((await b.get(`/api/auth/desktop-link?code=${code}`).expect(302)).headers['location']).toBe(`${WEB}/login`);
    await b.get('/api/auth/me').expect(401);
  });

  it('a browser signed in as someone else stays signed in as them', async () => {
    const a = await person('Alice');
    const b = await person('Bob');
    const { token } = await linkDevice(b);
    const { code } = (await webLink(token, '/dashboard/jobs').expect(200)).body.data;
    const go = await a.agent.get(`/api/auth/desktop-link?code=${code}`).expect(302);
    expect(go.headers['location']).toBe(`${WEB}/dashboard/jobs`);
    expect((await a.agent.get('/api/auth/me').expect(200)).body.data.user.id).toBe(a.user.discordId);
  });
});
