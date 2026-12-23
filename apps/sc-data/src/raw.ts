// Brings scdata_raw.file in line with upstream: from the whole tarball
// (syncRaw), or from the list of files that changed since the commit we hold
// (syncRawChanges, v1.81.0).
//
// Only files whose bytes changed are written. JSON is never parsed in Node:
// Postgres parses it on the ::jsonb cast, which keeps memory flat even for the
// 68 MB items.json. A file Postgres rejects (e.g. a Git LFS pointer) is skipped
// and reported, and its previous version, if any, is kept.

import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { PoolClient } from 'pg';
import tar from 'tar-stream';

export interface RawResult {
  seen: number;
  added: number;
  changed: number;
  removed: number;
  invalid: string[];
  paths: string[];
}

interface Pending {
  path: string;
  sha: string;
  size: number;
  data: Buffer;
  isNew: boolean;
}

// Small files are written in batches; anything over LARGE_FILE goes alone as raw
// bytes (no text conversion or array escaping), which keeps peak memory near
// the size of the biggest file instead of several copies of it.
const BATCH_BYTES = 16 * 1024 * 1024;
const LARGE_FILE = 4 * 1024 * 1024;
const BATCH_FILES = 500;
// Refuse to delete more than this share of our files in one run: a truncated
// or wrong tarball must not wipe the copy.
const MAX_REMOVE_SHARE = 0.25;

const UPSERT = `
  INSERT INTO scdata_raw.file (path, sha256, size_bytes, content, first_seen_commit, changed_commit, changed_at)
  SELECT p, s, z, c::jsonb, $5, $5, now()
  FROM unnest($1::text[], $2::text[], $3::int[], $4::text[]) AS t(p, s, z, c)
  ON CONFLICT (path) DO UPDATE SET
    sha256 = EXCLUDED.sha256, size_bytes = EXCLUDED.size_bytes, content = EXCLUDED.content,
    changed_commit = EXCLUDED.changed_commit, changed_at = EXCLUDED.changed_at`;

const UPSERT_ONE = `
  INSERT INTO scdata_raw.file (path, sha256, size_bytes, content, first_seen_commit, changed_commit, changed_at)
  VALUES ($1, $2, $3, convert_from($4::bytea, 'UTF8')::jsonb, $5, $5, now())
  ON CONFLICT (path) DO UPDATE SET
    sha256 = EXCLUDED.sha256, size_bytes = EXCLUDED.size_bytes, content = EXCLUDED.content,
    changed_commit = EXCLUDED.changed_commit, changed_at = EXCLUDED.changed_at`;

/** Writes changed files to scdata_raw.file in batches (shared by both ways of syncing). */
class RawWriter {
  readonly result: RawResult = { seen: 0, added: 0, changed: 0, removed: 0, invalid: [], paths: [] };
  private batch: Pending[] = [];
  private batchBytes = 0;

  constructor(
    private readonly client: PoolClient,
    private readonly commit: string,
    readonly existing: Map<string, string>,
  ) {}

  static async open(client: PoolClient, commit: string): Promise<RawWriter> {
    const existing = new Map<string, string>();
    const rows = await client.query<{ path: string; sha256: string }>('SELECT path, sha256 FROM scdata_raw.file');
    for (const r of rows.rows) existing.set(r.path, r.sha256);
    return new RawWriter(client, commit, existing);
  }

  /** A file as it is upstream: written only if its bytes changed. */
  async consider(path: string, bytes: Buffer): Promise<void> {
    let buf = bytes;
    const sha = createHash('sha256').update(buf).digest('hex');
    const prev = this.existing.get(path);
    if (prev === sha) return;
    // Strip a UTF-8 byte-order mark; Postgres won't parse JSON with one.
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
    const file: Pending = { path, sha, size: buf.length, data: buf, isNew: prev === undefined };
    if (buf.length >= LARGE_FILE) {
      await this.flush(); // keep order: pending small files first
      this.batch = [file];
      await this.flush(); // then this one on its own
    } else {
      this.batch.push(file);
      this.batchBytes += buf.length;
      if (this.batchBytes >= BATCH_BYTES || this.batch.length >= BATCH_FILES) await this.flush();
    }
  }

  private async write(files: Pending[]): Promise<void> {
    if (files.length === 1) {
      const f = files[0]!;
      await this.client.query(UPSERT_ONE, [f.path, f.sha, f.size, f.data, this.commit]);
    } else {
      await this.client.query(UPSERT, [
        files.map((f) => f.path),
        files.map((f) => f.sha),
        files.map((f) => f.size),
        files.map((f) => f.data.toString('utf8')),
        this.commit,
      ]);
    }
  }

  async flush(): Promise<void> {
    if (this.batch.length === 0) return;
    const files = this.batch;
    this.batch = [];
    this.batchBytes = 0;
    const client = this.client;
    let written: Pending[] = [];
    await client.query('SAVEPOINT batch');
    try {
      await this.write(files);
      written = files;
      await client.query('RELEASE SAVEPOINT batch');
    } catch {
      // Something in the batch isn't valid JSON: retry file by file to find it.
      await client.query('ROLLBACK TO SAVEPOINT batch');
      for (const f of files) {
        await client.query('SAVEPOINT one');
        try {
          await this.write([f]);
          await client.query('RELEASE SAVEPOINT one');
          written.push(f);
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT one');
          this.result.invalid.push(f.path);
        }
      }
      await client.query('RELEASE SAVEPOINT batch');
    }
    for (const f of written) {
      if (f.isNew) this.result.added++;
      else this.result.changed++;
    }
    await logChanges(
      client,
      this.commit,
      written.map((f) => [f.path, f.isNew ? 'added' : 'changed']),
    );
  }

  /** Removes files gone upstream, refusing a mass delete unless allowed. */
  async remove(gone: string[], allowMassDelete: boolean): Promise<void> {
    const total = this.existing.size;
    if (!allowMassDelete && gone.length > 0 && total > 0 && gone.length / total > MAX_REMOVE_SHARE) {
      throw new Error(
        `Upstream is missing ${gone.length} of our ${total} files; refusing to delete that many. ` +
          'If this is real, run once with SC_DATA_ALLOW_MASS_DELETE=1.',
      );
    }
    if (gone.length === 0) return;
    await this.client.query('DELETE FROM scdata_raw.file WHERE path = ANY($1::text[])', [gone]);
    await logChanges(
      this.client,
      this.commit,
      gone.map((p) => [p, 'removed']),
    );
    this.result.removed = gone.length;
  }
}

/** Full sync: every file in the commit's tarball; files not in it are removed. */
export async function syncRaw(
  client: PoolClient,
  tarball: Readable,
  commit: string,
  opts: { allowMassDelete?: boolean } = {},
): Promise<RawResult> {
  const writer = await RawWriter.open(client, commit);
  const seen = new Set<string>();

  const extract = tar.extract();
  extract.on('entry', (header, stream, next) => {
    // GitHub tarballs put everything under "<repo>-<sha>/".
    const path = header.name.split('/').slice(1).join('/');
    if (header.type !== 'file' || !path.endsWith('.json')) {
      stream.on('end', next);
      stream.resume();
      return;
    }
    let chunks: Buffer[] = [];
    stream.on('data', (c: unknown) => chunks.push(c as Buffer));
    stream.on('error', next);
    stream.on('end', () => {
      const buf = Buffer.concat(chunks);
      chunks = [];
      seen.add(path);
      writer.consider(path, buf).then(() => next(), next);
    });
  });

  await pipeline(tarball, createGunzip(), extract);
  await writer.flush();

  const result = writer.result;
  result.seen = seen.size;
  result.paths = [...seen];
  await writer.remove(
    [...writer.existing.keys()].filter((p) => !seen.has(p)),
    !!opts.allowMassDelete,
  );
  return result;
}

/**
 * Sync from a list of changed files (v1.81.0): only those files are downloaded
 * and checked; everything else is kept as it is. `fetch` gets one file's bytes.
 */
export async function syncRawChanges(
  client: PoolClient,
  changes: { path: string; kind: 'write' | 'remove' }[],
  fetch: (path: string) => Promise<Buffer>,
  commit: string,
  opts: { allowMassDelete?: boolean; concurrency?: number } = {},
): Promise<RawResult> {
  const writer = await RawWriter.open(client, commit);
  const writes = changes.filter((c) => c.kind === 'write').map((c) => c.path);
  const removes = changes.filter((c) => c.kind === 'remove').map((c) => c.path);

  // Download a few at a time; write in the list's order (one database client).
  const concurrency = Math.max(1, opts.concurrency ?? 8);
  for (let i = 0; i < writes.length; i += concurrency) {
    const group = writes.slice(i, i + concurrency);
    const bufs = await Promise.all(group.map((p) => fetch(p)));
    for (let j = 0; j < group.length; j++) await writer.consider(group[j]!, bufs[j]!);
  }
  await writer.flush();

  const gone = removes.filter((p) => writer.existing.has(p));
  await writer.remove(gone, !!opts.allowMassDelete);

  const paths = new Set(writer.existing.keys());
  for (const p of writes) paths.add(p);
  for (const p of gone) paths.delete(p);
  const result = writer.result;
  result.seen = paths.size;
  result.paths = [...paths];
  return result;
}

async function logChanges(client: PoolClient, commit: string, changes: [string, string][]): Promise<void> {
  if (changes.length === 0) return;
  await client.query(
    `INSERT INTO scdata_raw.file_change (commit, path, kind)
     SELECT $1, p, k FROM unnest($2::text[], $3::text[]) AS t(p, k)`,
    [commit, changes.map((c) => c[0]), changes.map((c) => c[1])],
  );
}
