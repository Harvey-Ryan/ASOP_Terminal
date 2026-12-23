// Error reports from the desktop app (v1.71.0): POST /api/desktop/errors.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { DESKTOP_ERRORS_PER_MINUTE, firstAppFrame, scrubLocalPaths } from '@dem/shared';
import { createServer } from '../server/app.js';
import { desktopErrors } from '../lib/errorLog.js';
import { createUser } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();

let n = 0;
async function signedInApp() {
  const user = await createUser({
    discordId: String(310000000000000000n + BigInt(++n * 1000 + Math.floor(Math.random() * 999))),
    globalName: `Pilot ${n}`,
  });
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });
  const start = (await request(app).post('/api/desktop/device/start').send({ label: 'PC' }).expect(200)).body.data;
  await agent.post('/api/me/devices/approve').send({ userCode: start.userCode, approve: true }).expect(200);
  const tok = (await request(app).post('/api/desktop/device/token').send({ deviceCode: start.deviceCode }).expect(200))
    .body.data;
  return { user, agent, token: tok.token as string, deviceId: tok.deviceId as string };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "C:\\Users\\Ryan Smith\\AppData\\Local\\Programs\\Smart Citizen\\_internal\\src\\gui\\main_window.py", line 120, in on_sync',
  '    self._sync()',
  '  File "C:\\Python311\\Lib\\json\\decoder.py", line 355, in raw_decode',
  '    raise JSONDecodeError("Expecting value", s, err.value) from None',
  'json.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)',
].join('\n');

describe('desktop error reports', () => {
  it('stores a report under the person, without their Windows account name', async () => {
    const a = await signedInApp();
    await request(app)
      .post('/api/desktop/errors')
      .set(auth(a.token))
      .set('User-Agent', 'ASOPOverlay/3.0.1-asop.1')
      .send({
        message: 'Sync failed in C:\\Users\\Ryan Smith\\Documents\\Smart Citizen',
        stack: TRACEBACK,
        kind: 'crash',
        ref: 'K7QW3P',
        version: '3.0.1-asop.1',
      })
      .expect(202);
    await desktopErrors.flush();
    const row = await prisma.errorEvent.findFirstOrThrow({ where: { source: 'desktop', userId: a.user.discordId } });
    expect(row.level).toBe('error');
    expect(row.ref).toBe('K7QW3P');
    expect(row.message).not.toContain('Ryan Smith');
    expect(row.stack).not.toContain('Ryan Smith');
    expect(row.message).toContain('C:\\Users\\~\\Documents');
    expect(JSON.parse(row.context)).toMatchObject({
      kind: 'crash',
      version: '3.0.1-asop.1',
      device: a.deviceId,
      userAgent: 'ASOPOverlay/3.0.1-asop.1',
    });
    // Grouped by the innermost frame in the app's own code, not the standard library.
    expect(firstAppFrame(row.stack)).toBe('on_sync@main_window');

    // Your data lists it.
    const data = (await a.agent.get('/api/me/data').expect(200)).body;
    expect(JSON.stringify(data)).toContain('Sync failed');
  });

  it('a warning is stored as a warning; a bad ref or version is dropped', async () => {
    const a = await signedInApp();
    await request(app)
      .post('/api/desktop/errors')
      .set(auth(a.token))
      .send({ message: 'Slow answer', kind: 'warning', ref: 'not a ref!', version: 'x'.repeat(50) })
      .expect(202);
    await desktopErrors.flush();
    const row = await prisma.errorEvent.findFirstOrThrow({ where: { source: 'desktop', userId: a.user.discordId } });
    expect(row.level).toBe('warn');
    expect(row.ref).toBeNull();
    expect(JSON.parse(row.context).version).toBeNull();
  });

  it('needs a signed-in app and a message', async () => {
    await request(app).post('/api/desktop/errors').send({ message: 'x' }).expect(401);
    await request(app).post('/api/desktop/errors').set(auth('asopd_nope')).send({ message: 'x' }).expect(401);
    const a = await signedInApp();
    await request(app).post('/api/desktop/errors').set(auth(a.token)).send({ message: '  ' }).expect(400);
  });

  it(`takes at most ${DESKTOP_ERRORS_PER_MINUTE} reports a minute from one device`, async () => {
    const a = await signedInApp();
    for (let i = 0; i < DESKTOP_ERRORS_PER_MINUTE; i++)
      await request(app)
        .post('/api/desktop/errors')
        .set(auth(a.token))
        .send({ message: `e${i}` })
        .expect(202);
    await request(app).post('/api/desktop/errors').set(auth(a.token)).send({ message: 'one more' }).expect(429);
    // Another device of someone else is not held back.
    const b = await signedInApp();
    await request(app).post('/api/desktop/errors').set(auth(b.token)).send({ message: 'fine' }).expect(202);
  });

  it('local paths lose the account name only', () => {
    expect(scrubLocalPaths('C:\\Users\\bob\\x C:/Users/al/y /home/eve/z /Users/max/w D:\\Games\\SC')).toBe(
      'C:\\Users\\~\\x C:/Users/~/y /home/~/z /Users/~/w D:\\Games\\SC',
    );
  });
});
