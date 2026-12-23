import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import request from 'supertest';
import { createServer } from '../server/app.js';
import { checkFeedFile, forgetDesktopAppFeedForTests, FEED_CACHE_MS } from '../lib/desktopAppFeed.js';

// Desktop app updates (v1.67.0): ASOP passes on the signed manifest of the
// newest published release; the app checks the signature itself.

const app = createServer();
const REPO = 'Harvey-Ryan/smart-citizen-ASOP';
const DL = `https://github.com/${REPO}/releases/download`;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const feed = (channel = 'stable', appId = 'asop-overlay') =>
  JSON.stringify({
    manifest: b64({ manifestVersion: 1, app: appId, channel, version: '3.0.1-asop.1' }),
    signature: Buffer.from('s'.repeat(64)).toString('base64'),
    keyId: 'test-1',
  });
const release = (tag: string, opts: { prerelease?: boolean; draft?: boolean; channel?: string } = {}) => ({
  tag_name: tag,
  draft: opts.draft ?? false,
  prerelease: opts.prerelease ?? false,
  assets: [
    { name: 'ASOPOverlay-Setup.exe', browser_download_url: `${DL}/${tag}/ASOPOverlay-Setup.exe` },
    {
      name: `asop-overlay-${opts.channel ?? 'stable'}.json`,
      browser_download_url: `${DL}/${tag}/asop-overlay-${opts.channel ?? 'stable'}.json`,
    },
  ],
});

function github(routes: Record<string, () => Response>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const u = String(url);
    for (const [part, answer] of Object.entries(routes)) if (u.includes(part)) return answer();
    return new Response('not found', { status: 404 });
  });
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => forgetDesktopAppFeedForTests());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('desktop app feed', () => {
  it("serves the newest stable release's signed manifest as it is", async () => {
    const spy = github({
      '/releases/latest': () => json(release('v3.0.1-asop.1')),
      'asop-overlay-stable.json': () => new Response(feed()),
    });
    const res = await request(app).get('/api/desktop/app/latest?app=asop-overlay&channel=stable').expect(200);
    expect(res.body).toEqual(JSON.parse(feed()));
    expect(String(spy.mock.calls[0]?.[0])).toBe(`https://api.github.com/repos/${REPO}/releases/latest`);
  });

  it('defaults to stable and answers { release: null } with nothing published', async () => {
    github({ '/releases/latest': () => new Response('{}', { status: 404 }) });
    const res = await request(app).get('/api/desktop/app/latest?app=asop-overlay').expect(200);
    expect(res.body).toEqual({ release: null });
  });

  it('answers { release: null } for a release without the manifest', async () => {
    github({ '/releases/latest': () => json({ ...release('v3.0.1-asop.1'), assets: [] }) });
    const res = await request(app).get('/api/desktop/app/latest?app=asop-overlay').expect(200);
    expect(res.body).toEqual({ release: null });
  });

  it('beta takes the newest published release, prereleases included, never a draft', async () => {
    github({
      '/releases?per_page': () =>
        json([
          release('v3.0.1-asop.3', { draft: true, channel: 'beta' }),
          release('v3.0.1-asop.2', { prerelease: true, channel: 'beta' }),
          release('v3.0.1-asop.1'),
        ]),
      'v3.0.1-asop.2/asop-overlay-beta.json': () => new Response(feed('beta')),
    });
    const res = await request(app).get('/api/desktop/app/latest?app=asop-overlay&channel=beta').expect(200);
    expect(res.body.keyId).toBe('test-1');
  });

  it('refuses unknown apps and channels', async () => {
    const spy = github({});
    await request(app).get('/api/desktop/app/latest?app=smart-citizen').expect(404);
    await request(app).get('/api/desktop/app/latest?app=asop-overlay&channel=nightly').expect(400);
    await request(app).get('/api/desktop/app/latest?app=__proto__').expect(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it('caches, and serves the last good answer when GitHub fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let up = true;
    const spy = github({
      '/releases/latest': () => (up ? json(release('v3.0.1-asop.1')) : new Response('', { status: 502 })),
      'asop-overlay-stable.json': () => new Response(feed()),
    });
    const url = '/api/desktop/app/latest?app=asop-overlay&channel=stable';
    await request(app).get(url).expect(200);
    await request(app).get(url).expect(200);
    expect(spy).toHaveBeenCalledTimes(2); // one release lookup and one download
    up = false;
    vi.setSystemTime(Date.now() + FEED_CACHE_MS + 1);
    const res = await request(app).get(url).expect(200);
    expect(res.body.keyId).toBe('test-1');
  });

  it('answers 503 when GitHub fails and nothing was ever fetched', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    github({ '/releases/latest': () => new Response('', { status: 500 }) });
    await request(app).get('/api/desktop/app/latest?app=asop-overlay').expect(503);
  });

  it('passes on only a well-formed file for the app and channel asked about', () => {
    expect(checkFeedFile(feed(), 'asop-overlay', 'stable').keyId).toBe('test-1');
    expect(() => checkFeedFile(feed('beta'), 'asop-overlay', 'stable')).toThrow(/channel/);
    expect(() => checkFeedFile(feed('stable', 'other'), 'asop-overlay', 'stable')).toThrow(/manifest is for/);
    expect(() => checkFeedFile('{"manifest":"x!"}', 'asop-overlay', 'stable')).toThrow(/manifest/);
    expect(() => checkFeedFile('x'.repeat(70_000), 'asop-overlay', 'stable')).toThrow(/large/);
  });

  it('never downloads a manifest from outside the repository', async () => {
    const spy = github({
      '/releases/latest': () =>
        json({ assets: [{ name: 'asop-overlay-stable.json', browser_download_url: 'https://evil.example/a.json' }] }),
    });
    const res = await request(app).get('/api/desktop/app/latest?app=asop-overlay').expect(200);
    expect(res.body).toEqual({ release: null });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
