// The worker's two ways of syncing (v1.81.0): the whole tarball, and only the
// files that changed since the commit we hold. Both must leave scdata_raw.file
// the same. Needs a Postgres: SC_DATA_TEST_DATABASE_URL (skipped without it).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import pg from 'pg';
import tar from 'tar-stream';
import { migrations } from '../src/migrations.js';
import { syncRaw, syncRawChanges } from '../src/raw.js';
import { changesFromCompare, COMPARE_FILES_MAX } from '../src/upstream.js';

const url = process.env['SC_DATA_TEST_DATABASE_URL'];

function tarball(files: Record<string, string>): Readable {
  const pack = tar.pack();
  for (const [path, body] of Object.entries(files)) pack.entry({ name: `repo-sha/${path}` }, body);
  pack.finalize();
  return pack.pipe(createGzip());
}

async function fresh(client: pg.PoolClient) {
  await client.query(
    'DROP SCHEMA IF EXISTS scdata_raw CASCADE; DROP SCHEMA IF EXISTS scdata CASCADE; CREATE SCHEMA scdata_raw',
  );
  for (const m of migrations) await client.query(m.sql);
}

/** As the worker does: each sync in one transaction. */
async function tx<T>(client: pg.PoolClient, fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const r = await fn();
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

const files = async (client: pg.PoolClient) =>
  Object.fromEntries(
    (
      await client.query<{ path: string; content: unknown }>('SELECT path, content FROM scdata_raw.file ORDER BY path')
    ).rows.map((r) => [r.path, r.content]),
  );

test('changed-files sync ends where a full sync of the same commit ends', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    const v1 = {
      'items.json': '[{"a":1}]',
      'ships/a.json': '{"n":"A"}',
      'ships/b.json': '{"n":"B"}',
      'old.json': '{"x":1}',
      'README.md': 'not json',
    };
    const v2 = {
      'items.json': '[{"a":2}]',
      'ships/a.json': '{"n":"A"}',
      'ships/c.json': '{"n":"C"}',
      'new.json': '\ufeff{"y":2}',
      'old.json': '{"x":1}',
    };

    // Reference: a full sync of v1 then of v2.
    await fresh(client);
    await tx(client, () => syncRaw(client, tarball(v1), 'c1'));
    await tx(client, () => syncRaw(client, tarball(v2), 'c2'));
    const expected = await files(client);

    // The same with v2 as a list of changes: only those files are fetched.
    await fresh(client);
    await tx(client, () => syncRaw(client, tarball(v1), 'c1'));
    const fetched: string[] = [];
    const r = await tx(client, () =>
      syncRawChanges(
        client,
        [
          { path: 'items.json', kind: 'write' },
          { path: 'ships/c.json', kind: 'write' },
          { path: 'ships/b.json', kind: 'remove' },
          { path: 'new.json', kind: 'write' },
        ],
        async (p) => {
          fetched.push(p);
          return Buffer.from((v2 as Record<string, string>)[p]!, 'utf8');
        },
        'c2',
      ),
    );
    assert.deepEqual(await files(client), expected);
    assert.deepEqual(fetched.sort(), ['items.json', 'new.json', 'ships/c.json']);
    assert.deepEqual(
      { added: r.added, changed: r.changed, removed: r.removed, seen: r.seen },
      { added: 2, changed: 1, removed: 1, seen: 5 },
    );
    const log = (
      await client.query<{ path: string; kind: string }>(
        "SELECT path, kind FROM scdata_raw.file_change WHERE commit = 'c2' ORDER BY path",
      )
    ).rows;
    assert.deepEqual(
      log.map((l) => `${l.kind} ${l.path}`),
      ['changed items.json', 'added new.json', 'removed ships/b.json', 'added ships/c.json'],
    );

    // A file listed as changed whose bytes didn't change isn't written again.
    const before = (await client.query("SELECT changed_commit FROM scdata_raw.file WHERE path = 'ships/a.json'"))
      .rows[0];
    await tx(client, () =>
      syncRawChanges(
        client,
        [{ path: 'ships/a.json', kind: 'write' }],
        async () => Buffer.from(v2['ships/a.json']),
        'c3',
      ),
    );
    assert.deepEqual(
      (await client.query("SELECT changed_commit FROM scdata_raw.file WHERE path = 'ships/a.json'")).rows[0],
      before,
    );

    // The mass-delete guard still holds.
    await assert.rejects(
      tx(client, () =>
        syncRawChanges(
          client,
          Object.keys(expected).map((p) => ({ path: p, kind: 'remove' as const })),
          async () => Buffer.alloc(0),
          'c4',
        ),
      ),
      /refusing to delete/,
    );
  } finally {
    client.release();
    await pool.end();
  }
});

const many = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `${i}.json`, status: 'modified' }));

test('compare answers: renames, removals, non-JSON, and when to fall back to the tarball', () => {
  assert.deepEqual(
    changesFromCompare({
      status: 'ahead',
      files: [
        { filename: 'a.json', status: 'modified' },
        { filename: 'b.json', status: 'removed' },
        { filename: 'd.json', status: 'renamed', previous_filename: 'c.json' },
        { filename: 'notes.md', status: 'added' },
      ],
    }),
    [
      { path: 'a.json', kind: 'write' },
      { path: 'b.json', kind: 'remove' },
      { path: 'c.json', kind: 'remove' },
      { path: 'd.json', kind: 'write' },
    ],
  );
  assert.equal(changesFromCompare({ status: 'diverged', files: [] }), null); // history rewritten
  assert.equal(
    changesFromCompare({ status: 'ahead', files: many(COMPARE_FILES_MAX) }),
    null, // GitHub's list stops at 300: it may be cut off
  );
  assert.equal(
    changesFromCompare({ status: 'ahead', files: many(COMPARE_FILES_MAX - 1) })?.length,
    COMPARE_FILES_MAX - 1,
  );
  assert.equal(changesFromCompare(undefined), null);
  assert.deepEqual(changesFromCompare({ status: 'identical', files: [] }), []);
});
