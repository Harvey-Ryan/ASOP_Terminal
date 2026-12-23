// Toad Uplink's 3D models (v1.78.0, docs/features/desktop/models.md): the
// bucket's model list (cached) and short-lived links to one model. Which model
// a person asks for is never logged or kept: it says what they fly and wear.

import { createHash, createHmac } from 'node:crypto';
import { adminLog } from './adminLog.js';
import { isPlatformAdminId } from './platformAdmin.js';
import {
  MODEL_LIMITS,
  MODEL_LINK_TTL_S,
  MODEL_UPLOAD_LIMITS,
  MODEL_UPLOAD_TTL_S,
  MODEL_LIST_CACHE_MS,
  MODEL_LIST_KEY,
  cleanModelList,
  createHelpLimiter,
  modelBucketFrom,
  cleanUploadAsk,
  modelKey,
  modelListCounts,
  modelUploadersFrom,
  presignModel,
  presignModelGet,
  type DesktopModelLinkDto,
  type DesktopModelListDto,
  type DesktopModelListWrittenDto,
  type DesktopModelUploadsDto,
  type DesktopModelsDto,
  type SigCrypto,
} from '@dem/shared';

export class ModelError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const sig: SigCrypto = {
  hmac: (key, data) => createHmac('sha256', key).update(data).digest(),
  sha256Hex: (data) => createHash('sha256').update(data).digest('hex'),
};

const limits = createHelpLimiter();
let listCache: { at: number; list: DesktopModelListDto } | null = null;

export function resetModelState(): void {
  limits.reset();
  listCache = null;
}

function bucket() {
  const b = modelBucketFrom(process.env);
  if (!b) throw new ModelError(404, 'not_enabled', 'Not enabled');
  return b;
}

function allow(kind: 'link' | 'list', tokenId: string, now: number): void {
  const [one, all] =
    kind === 'link' ? [MODEL_LIMITS.link, MODEL_LIMITS.linkAll] : [MODEL_LIMITS.list, MODEL_LIMITS.listAll];
  if (!limits.allow(`${kind}:${tokenId}`, one, now) || !limits.allow(`${kind}-all`, all, now))
    throw new ModelError(429, 'rate_limited', 'Too many models just now. Try again later.');
}

/** The bucket's list.json, kept MODEL_LIST_CACHE_MS; the last good copy when the bucket fails. */
async function modelList(now: Date, fetcher: typeof fetch): Promise<DesktopModelListDto> {
  if (listCache && now.getTime() - listCache.at < MODEL_LIST_CACHE_MS) return listCache.list;
  const url = presignModelGet(bucket(), MODEL_LIST_KEY, now, 60, sig);
  try {
    const res = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`bucket answered ${res.status}`);
    const list = cleanModelList(await res.json());
    if (!list) throw new Error('the bucket has no model list');
    listCache = { at: now.getTime(), list };
    return list;
  } catch (err) {
    if (listCache) return listCache.list;
    console.warn('[desktop models] model list not read:', err instanceof Error ? err.message : err);
    throw new ModelError(503, 'unavailable', 'The model list is not available just now.');
  }
}

export async function desktopModelsFor(
  tokenId: string,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<DesktopModelsDto> {
  bucket();
  allow('list', tokenId, now.getTime());
  return { serverNow: now.toISOString(), models: await modelList(now, fetcher) };
}

export function desktopModelLink(tokenId: string, kind: string, name: string, now = new Date()): DesktopModelLinkDto {
  const b = bucket();
  const key = modelKey(kind, name);
  if (!key) throw new ModelError(404, 'no_model', 'No such model');
  allow('link', tokenId, now.getTime());
  return {
    serverNow: now.toISOString(),
    url: presignModelGet(b, key, now, MODEL_LINK_TTL_S, sig),
    expiresAt: new Date(now.getTime() + MODEL_LINK_TTL_S * 1000).toISOString(),
  };
}

// ── Uploads (v1.79.0): MODELS_UPLOADERS and platform admins put Toad's files in ──

function assertUploader(discordId: string): void {
  if (!modelUploadersFrom(process.env).includes(discordId) && !isPlatformAdminId(discordId))
    throw new ModelError(403, 'not_uploader', 'Only the model uploaders can do this.');
}

function allowUpload(kind: 'upload' | 'listWrite', tokenId: string, n: number, now: number): void {
  for (let i = 0; i < n; i++)
    if (!limits.allow(`${kind}:${tokenId}`, MODEL_UPLOAD_LIMITS[kind], now))
      throw new ModelError(429, 'rate_limited', 'Too many uploads just now. Try again later.');
}

/** PUT links for each file asked for, each taking exactly the size given. */
export function desktopModelUploads(
  tokenId: string,
  discordId: string,
  body: unknown,
  now = new Date(),
): DesktopModelUploadsDto {
  const b = bucket();
  assertUploader(discordId);
  const ask = cleanUploadAsk(body);
  if ('error' in ask) throw new ModelError(400, 'bad_request', ask.error);
  allowUpload('upload', tokenId, ask.files.length, now.getTime());
  return {
    serverNow: now.toISOString(),
    expiresAt: new Date(now.getTime() + MODEL_UPLOAD_TTL_S * 1000).toISOString(),
    uploads: ask.files.map((f) => ({
      kind: f.kind,
      name: f.name,
      url: presignModel(b, 'PUT', modelKey(f.kind, f.name)!, now, MODEL_UPLOAD_TTL_S, sig, f.size),
    })),
  };
}

/** Replaces the bucket's list.json with the one sent (cleaned; refused when nothing is left). */
export async function writeModelList(
  tokenId: string,
  who: { discordId: string; username: string },
  body: unknown,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<DesktopModelListWrittenDto> {
  const b = bucket();
  assertUploader(who.discordId);
  const list = cleanModelList((body as { list?: unknown } | null)?.list);
  if (!list) throw new ModelError(400, 'bad_request', 'list must be { v: 1, ships: { name: "size-hash" }, ... }');
  const counts = modelListCounts(list);
  if (Object.values(counts).every((n) => n === 0))
    throw new ModelError(400, 'bad_request', 'The list has no models in it.');
  allowUpload('listWrite', tokenId, 1, now.getTime());
  const text = JSON.stringify(list);
  const size = Buffer.byteLength(text);
  const url = presignModel(b, 'PUT', MODEL_LIST_KEY, now, 60, sig, size);
  try {
    const res = await fetcher(url, {
      method: 'PUT',
      body: text,
      headers: { 'content-type': 'application/json', 'content-length': String(size) },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`bucket answered ${res.status}`);
  } catch (err) {
    console.warn('[desktop models] model list not written:', err instanceof Error ? err.message : err);
    throw new ModelError(503, 'unavailable', 'The bucket did not take the list just now.');
  }
  listCache = { at: now.getTime(), list };
  await adminLog({
    kind: 'models.list',
    summary: `Toad Uplink's model list replaced: ${counts.ships} ships, ${counts.items + counts.rig + counts.gear + counts.pilot} pilot and gear models`,
    actor: who,
    details: { counts },
  });
  return { serverNow: now.toISOString(), counts };
}
