// Desktop app updates (v1.67.0): the signed update feed ASOP Overlay checks
// at start-up, GET /api/desktop/app/latest?app=asop-overlay&channel=stable|beta.
//
// The release workflow in the app's own repository builds a draft GitHub
// release holding the installer and `asop-overlay-<channel>.json`: a manifest
// (version, download URL, size, SHA-256) signed with a key only that workflow
// holds. Nothing reaches players until a maintainer publishes the draft. We
// only pass that file on: the app checks the signature against keys built into
// it, then the installer's size and hash, so nothing here can change what it
// installs. We check only that the file is well formed and for the app and
// channel asked about.
//
// stable = the newest published release that isn't a prerelease (GitHub's
// /releases/latest); beta = the newest published release, prereleases included.
// Answers are cached (FEED_CACHE_MS); when GitHub fails, the last good answer is
// served, and with none the route answers 503.

export const DESKTOP_APPS: Record<string, { repo: () => string }> = {
  'asop-overlay': { repo: () => process.env['ASOP_OVERLAY_REPO'] ?? 'Harvey-Ryan/smart-citizen-ASOP' },
};
export const DESKTOP_APP_CHANNELS = ['stable', 'beta'] as const;
export type DesktopAppChannel = (typeof DESKTOP_APP_CHANNELS)[number];

export interface SignedFeed {
  manifest: string;
  signature: string;
  keyId: string;
}
export type FeedAnswer = SignedFeed | { release: null };

export const FEED_CACHE_MS = 10 * 60_000;
const MAX_FEED_BYTES = 64 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export const feedAssetName = (app: string, channel: DesktopAppChannel) => `${app}-${channel}.json`;

interface GhAsset {
  name?: string;
  browser_download_url?: string;
}
interface GhRelease {
  draft?: boolean;
  prerelease?: boolean;
  assets?: GhAsset[];
}

function ghHeaders(): Record<string, string> {
  const token = process.env['GITHUB_TOKEN'];
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'asop-api',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** The release a channel serves now, or null when there is none. */
async function releaseFor(repo: string, channel: DesktopAppChannel): Promise<GhRelease | null> {
  const url =
    channel === 'stable'
      ? `https://api.github.com/repos/${repo}/releases/latest`
      : `https://api.github.com/repos/${repo}/releases?per_page=20`;
  const res = await fetch(url, { headers: ghHeaders(), signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return null; // no published release yet
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const body = (await res.json()) as GhRelease | GhRelease[];
  if (Array.isArray(body)) return body.find((r) => r && !r.draft) ?? null;
  return body && !body.draft && !body.prerelease ? body : null;
}

/** Checks the feed file's shape; the signature itself is the app's to check. */
export function checkFeedFile(text: string, app: string, channel: DesktopAppChannel): SignedFeed {
  if (text.length > MAX_FEED_BYTES) throw new Error('feed file too large');
  const data = JSON.parse(text) as Partial<SignedFeed>;
  const { manifest, signature, keyId } = data ?? {};
  if (typeof manifest !== 'string' || !BASE64.test(manifest)) throw new Error('manifest missing');
  if (typeof signature !== 'string' || !BASE64.test(signature)) throw new Error('signature missing');
  if (typeof keyId !== 'string' || !/^[\w.-]{1,40}$/.test(keyId)) throw new Error('keyId missing');
  const inner = JSON.parse(Buffer.from(manifest, 'base64').toString('utf8')) as { app?: unknown; channel?: unknown };
  if (inner?.app !== app) throw new Error(`manifest is for ${String(inner?.app)}`);
  if (inner?.channel !== channel) throw new Error(`manifest is for channel ${String(inner?.channel)}`);
  return { manifest, signature, keyId };
}

async function fetchFeed(app: string, channel: DesktopAppChannel): Promise<FeedAnswer> {
  const repo = DESKTOP_APPS[app]!.repo();
  const release = await releaseFor(repo, channel);
  const asset = release?.assets?.find((a) => a?.name === feedAssetName(app, channel));
  const prefix = `https://github.com/${repo}/releases/download/`;
  if (!asset?.browser_download_url?.startsWith(prefix)) return { release: null };
  const res = await fetch(asset.browser_download_url, {
    headers: { 'User-Agent': 'asop-api' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`download answered ${res.status}`);
  return checkFeedFile(await res.text(), app, channel);
}

const cache = new Map<string, { at: number; answer: FeedAnswer }>();

/** The feed answer for one app and channel; throws only when nothing was ever fetched. */
export async function desktopAppFeed(app: string, channel: DesktopAppChannel): Promise<FeedAnswer> {
  const key = `${app}|${channel}`;
  const held = cache.get(key);
  if (held && Date.now() - held.at < FEED_CACHE_MS) return held.answer;
  try {
    const answer = await fetchFeed(app, channel);
    cache.set(key, { at: Date.now(), answer });
    return answer;
  } catch (err) {
    console.warn(`[desktop/app] Could not read the ${app} ${channel} feed: ${(err as Error).message}`);
    if (held) return held.answer;
    throw err;
  }
}

export function forgetDesktopAppFeedForTests(): void {
  cache.clear();
}
