// Toad Uplink's 3D models (v1.78.0), from a private bucket behind the desktop
// sign-in (docs/features/desktop/models.md). Pure rules: which models exist,
// where each one sits in the bucket, how often an app may ask, and how a
// short-lived link to one is signed (AWS signature version 4, query string).

/** Off unless DESKTOP_MODELS=on and the bucket is set: then 404 not_enabled. */
export function desktopModelsOn(env: Record<string, string | undefined>): boolean {
  return env['DESKTOP_MODELS'] === 'on' && modelBucketFrom(env) !== null;
}

/** A model's kind: its folder in the bucket, file ending, first bytes and the longest name. */
export const MODEL_KINDS = {
  ship: { folder: 'ships', ext: '.thm', magic: '1f8b', maxName: 80 },
  parts: { folder: 'ships', ext: '.parts.json', magic: '7b', maxName: 80 },
  pilot: { folder: 'pilot', ext: '.glb', magic: '676c5446', maxName: 5 },
  item: { folder: 'pilot/items', ext: '.glb', magic: '676c5446', maxName: 100 },
  rig: { folder: 'pilot/rig', ext: '.glb', magic: '676c5446', maxName: 100 },
  gear: { folder: 'gear', ext: '.glb', magic: '676c5446', maxName: 100 },
} as const;
export type ModelKind = keyof typeof MODEL_KINDS;

/** Names are lower-case letters, digits and _ only, so no path can be asked for. */
export const MODEL_NAME_RE = /^[a-z0-9_]{1,100}$/;
/** The bucket's list of every model (Toad's /model/list), uploaded with the models. */
export const MODEL_LIST_KEY = 'models/list.json';
/** A link works this long. */
export const MODEL_LINK_TTL_S = 300;
/** Asks per device: Toad's caps (a party's ships about 12, what they wear about 8; the app keeps them). */
export const MODEL_LIMITS = {
  link: [300, 3_600_000],
  linkAll: [3000, 3_600_000],
  list: [12, 3_600_000],
  listAll: [2000, 3_600_000],
} as const;
/** ASOP keeps the bucket's list this long. */
export const MODEL_LIST_CACHE_MS = 10 * 60_000;

/** The bucket key of one model, or null for a kind or name that can't be one. */
export function modelKey(kind: string, name: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(MODEL_KINDS, kind)) return null;
  const k = MODEL_KINDS[kind as ModelKind];
  if (kind === 'pilot') return name === 'pilot' ? `models/pilot/pilot.glb` : null;
  if (!MODEL_NAME_RE.test(name) || name.length > k.maxName) return null;
  return `models/${k.folder}/${name}${k.ext}`;
}

/** The model list as the app reads it: { v: 1, ships: { name: "size-hash" }, pilot: "size-hash" | "", ... }. */
export interface DesktopModelListDto {
  v: 1;
  ships: Record<string, string>;
  parts: Record<string, string>;
  pilot: string;
  items: Record<string, string>;
  rig: Record<string, string>;
  gear: Record<string, string>;
}

const SIZE_HASH = /^\d{1,9}-[0-9a-f]{16}$/;

/** The bucket's list.json made safe: only good names and "size-hash" values; null when it isn't a list. */
export function cleanModelList(raw: unknown): DesktopModelListDto | null {
  if (!raw || typeof raw !== 'object' || (raw as { v?: unknown }).v !== 1) return null;
  const r = raw as Record<string, unknown>;
  const group = (key: string, maxName: number) => {
    const out: Record<string, string> = {};
    const g = r[key];
    if (!g || typeof g !== 'object' || Array.isArray(g)) return out;
    for (const [name, val] of Object.entries(g as Record<string, unknown>)) {
      if (MODEL_NAME_RE.test(name) && name.length <= maxName && typeof val === 'string' && SIZE_HASH.test(val))
        out[name] = val;
    }
    return out;
  };
  const pilot = typeof r['pilot'] === 'string' && SIZE_HASH.test(r['pilot']) ? r['pilot'] : '';
  return {
    v: 1,
    ships: group('ships', 80),
    parts: group('parts', 80),
    pilot,
    items: group('items', 100),
    rig: group('rig', 100),
    gear: group('gear', 100),
  };
}

export interface DesktopModelsDto {
  serverNow: string;
  models: DesktopModelListDto;
}

export interface DesktopModelLinkDto {
  serverNow: string;
  url: string;
  expiresAt: string;
}

// ── The bucket ───────────────────────────────────────────────────────────────

export interface ModelBucket {
  bucket: string;
  endpoint: string; // https://host[:port]
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  pathStyle: boolean;
}

/** MODELS_BUCKET, MODELS_ENDPOINT, MODELS_REGION, MODELS_ACCESS_KEY_ID, MODELS_SECRET_ACCESS_KEY
 * (Railway's bucket variables by reference), MODELS_URL_STYLE=path for an older bucket. */
export function modelBucketFrom(env: Record<string, string | undefined>): ModelBucket | null {
  const bucket = env['MODELS_BUCKET']?.trim();
  const endpoint = env['MODELS_ENDPOINT']?.trim().replace(/\/+$/, '');
  const accessKeyId = env['MODELS_ACCESS_KEY_ID']?.trim();
  const secretAccessKey = env['MODELS_SECRET_ACCESS_KEY']?.trim();
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey || !/^https:\/\/[^/]+$/.test(endpoint)) return null;
  return {
    bucket,
    endpoint,
    region: env['MODELS_REGION']?.trim() || 'auto',
    accessKeyId,
    secretAccessKey,
    pathStyle: env['MODELS_URL_STYLE']?.trim() === 'path',
  };
}

/** What signing needs: HMAC-SHA256 and SHA-256 hex (node:crypto in the API). */
export interface SigCrypto {
  hmac(key: Uint8Array | string, data: string): Uint8Array;
  sha256Hex(data: string): string;
}

const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** A GET link to `key` that works for `ttlS` seconds from `now` (S3 query-string signing, UNSIGNED-PAYLOAD). */
export function presignModelGet(b: ModelBucket, key: string, now: Date, ttlS: number, c: SigCrypto): string {
  return presignModel(b, 'GET', key, now, ttlS, c);
}

/**
 * A GET or PUT link to `key` (S3 query-string signing, UNSIGNED-PAYLOAD). With
 * `contentLength` the length is signed too, so a PUT link takes exactly that many
 * bytes and nothing bigger can be sent with it.
 */
export function presignModel(
  b: ModelBucket,
  method: 'GET' | 'PUT',
  key: string,
  now: Date,
  ttlS: number,
  c: SigCrypto,
  contentLength?: number,
): string {
  const host0 = b.endpoint.replace(/^https:\/\//, '');
  const host = b.pathStyle ? host0 : `${b.bucket}.${host0}`;
  const path = (b.pathStyle ? `/${b.bucket}/` : '/') + key.split('/').map(enc).join('/');
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, ''); // 20261211T180000Z
  const day = stamp.slice(0, 8);
  const scope = `${day}/${b.region}/s3/aws4_request`;
  const withLength = contentLength !== undefined;
  const signedHeaders = withLength ? 'content-length;host' : 'host';
  const query: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${b.accessKeyId}/${scope}`],
    ['X-Amz-Date', stamp],
    ['X-Amz-Expires', String(ttlS)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  const qs = query
    .map(([k, v]) => [enc(k), enc(v)] as const)
    .sort(([a], [b2]) => (a < b2 ? -1 : a > b2 ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const headers = (withLength ? `content-length:${contentLength}\n` : '') + `host:${host}\n`;
  const canonical = [method, path, qs, headers, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, c.sha256Hex(canonical)].join('\n');
  let k = c.hmac('AWS4' + b.secretAccessKey, day);
  for (const part of [b.region, 's3', 'aws4_request']) k = c.hmac(k, part);
  const sig = hex(c.hmac(k, toSign));
  return `https://${host}${path}?${qs}&X-Amz-Signature=${sig}`;
}

// ── Uploads (v1.79.0): the people named in MODELS_UPLOADERS put Toad's files in ──

/**
 * Who may upload models and replace the model list: the Discord ids in
 * MODELS_UPLOADERS (comma-separated, env only: the repo is public), plus
 * platform admins (checked by the API).
 */
export function modelUploadersFrom(env: Record<string, string | undefined>): string[] {
  return (env['MODELS_UPLOADERS'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d{5,25}$/.test(s));
}

/** The biggest model file an upload link takes (the app refuses bigger ones too). */
export const MODEL_MAX_BYTES = 16 * 1024 * 1024;
/** Files one upload request may ask links for. */
export const MODEL_UPLOAD_BATCH = 200;
/** Upload links and list writes per device. */
export const MODEL_UPLOAD_LIMITS = {
  upload: [3000, 3_600_000],
  listWrite: [30, 3_600_000],
} as const;
/** An upload link works this long (a slow home upload of a big file still fits). */
export const MODEL_UPLOAD_TTL_S = 900;

export interface ModelUploadAsk {
  kind: ModelKind;
  name: string;
  size: number;
}

/** POST /models/uploads' body made safe, or a reason it can't be. */
export function cleanUploadAsk(raw: unknown): { files: ModelUploadAsk[] } | { error: string } {
  const files = (raw as { files?: unknown } | null)?.files;
  if (!Array.isArray(files) || files.length === 0) return { error: 'files must be a list of { kind, name, size }' };
  if (files.length > MODEL_UPLOAD_BATCH) return { error: `at most ${MODEL_UPLOAD_BATCH} files at a time` };
  const out: ModelUploadAsk[] = [];
  for (const f of files) {
    const { kind, name, size } = (f ?? {}) as { kind?: unknown; name?: unknown; size?: unknown };
    if (typeof kind !== 'string' || typeof name !== 'string' || !modelKey(kind, name))
      return { error: `not a model: ${String(kind).slice(0, 20)}/${String(name).slice(0, 100)}` };
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > MODEL_MAX_BYTES)
      return { error: `${name}: size must be 1 to ${MODEL_MAX_BYTES} bytes` };
    out.push({ kind: kind as ModelKind, name, size });
  }
  return { files: out };
}

export interface DesktopModelUploadDto {
  kind: ModelKind;
  name: string;
  /** PUT the file's bytes here, with exactly `size` bytes (Content-Length is signed). */
  url: string;
}

export interface DesktopModelUploadsDto {
  serverNow: string;
  expiresAt: string;
  uploads: DesktopModelUploadDto[];
}

export interface DesktopModelListWrittenDto {
  serverNow: string;
  counts: { ships: number; parts: number; pilot: number; items: number; rig: number; gear: number };
}

/** How many of each kind a list holds (for the answer and the admin log). */
export function modelListCounts(list: DesktopModelListDto): DesktopModelListWrittenDto['counts'] {
  return {
    ships: Object.keys(list.ships).length,
    parts: Object.keys(list.parts).length,
    pilot: list.pilot ? 1 : 0,
    items: Object.keys(list.items).length,
    rig: Object.keys(list.rig).length,
    gear: Object.keys(list.gear).length,
  };
}
