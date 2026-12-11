// Toad Uplink's 3D models (v1.78.0, docs/features/desktop/models.md): the
// bucket's model list (cached) and short-lived links to one model. Which model
// a person asks for is never logged or kept: it says what they fly and wear.

import { createHash, createHmac } from 'node:crypto';
import {
  MODEL_LIMITS,
  MODEL_LINK_TTL_S,
  MODEL_LIST_CACHE_MS,
  MODEL_LIST_KEY,
  cleanModelList,
  createHelpLimiter,
  modelBucketFrom,
  modelKey,
  presignModelGet,
  type DesktopModelLinkDto,
  type DesktopModelListDto,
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
