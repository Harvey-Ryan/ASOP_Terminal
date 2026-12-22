// Talking to the upstream GitHub repo.
//
// - Head commit: git's smart-HTTP ref advertisement (what `git ls-remote` uses).
//   One small request, no API rate limit, no token needed.
// - Commit details (build name, date): GitHub REST API, only when the head moved.
//   Unauthenticated limit is 60/hour; set GITHUB_TOKEN to raise it. Optional:
//   if it fails we sync anyway without a build name.
// - Content: when we already hold a commit, only the files that changed since
//   (GitHub's compare API for the list, then each file from
//   raw.githubusercontent.com); otherwise, or when the list can't be had or is
//   too long, the commit's tarball from codeload, streamed (never held in memory).

import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

export interface UpstreamConfig {
  repo: string; // owner/name
  branch: string;
  token?: string;
}

export async function getHeadCommit(cfg: UpstreamConfig): Promise<string> {
  const url = `https://github.com/${cfg.repo}.git/info/refs?service=git-upload-pack`;
  const res = await fetch(url, { headers: { 'User-Agent': 'asop-sc-data' } });
  if (!res.ok) throw new Error(`Head check failed: HTTP ${res.status} from ${url}`);
  const body = await res.text();
  const ref = `refs/heads/${cfg.branch}`;
  const m = new RegExp(`([0-9a-f]{40}) ${ref.replace(/\//g, '\\/')}(?:\\u0000|\\n|$)`).exec(body);
  if (!m?.[1]) throw new Error(`Branch ${cfg.branch} not found in ${cfg.repo}`);
  return m[1];
}

export async function getCommitInfo(
  cfg: UpstreamConfig,
  sha: string,
): Promise<{ build: string | null; committedAt: Date | null }> {
  try {
    const res = await fetch(`https://api.github.com/repos/${cfg.repo}/commits/${sha}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'asop-sc-data',
        ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { commit?: { message?: string; committer?: { date?: string } } };
    // Upstream commit messages are the game build, e.g. "4.10.2-LIVE.12881860".
    const build = body.commit?.message?.split('\n')[0]?.trim() || null;
    const date = body.commit?.committer?.date;
    return { build, committedAt: date ? new Date(date) : null };
  } catch (err) {
    console.warn(`[sc-data] Could not read commit details (${(err as Error).message}); continuing without build name`);
    return { build: null, committedAt: null };
  }
}

/** Gzipped tar of the repo at `sha`. SC_DATA_TARBALL_FILE overrides (local testing). */
export async function openTarball(cfg: UpstreamConfig, sha: string, localFile?: string): Promise<Readable> {
  if (localFile) return createReadStream(localFile);
  const url = `https://codeload.github.com/${cfg.repo}/tar.gz/${sha}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'asop-sc-data' } });
  if (!res.ok || !res.body) throw new Error(`Tarball download failed: HTTP ${res.status} from ${url}`);
  return Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
}

// ── Only what changed ────────────────────────────────────────────────────────

/** One changed file between two commits. A rename is a removal plus an addition. */
export interface FileChange {
  path: string;
  kind: 'write' | 'remove';
}

/** GitHub's compare answer (only what we read). */
export interface CompareAnswer {
  status?: string; // ahead | behind | identical | diverged
  files?: { filename: string; status: string; previous_filename?: string }[];
}

/** Past this many changed files the tarball is quicker than file by file. */
export const MAX_FILE_FETCHES = 2500;
/** GitHub's compare lists at most 300 files a page and 3000 in all. */
const COMPARE_PAGE = 300;
const COMPARE_MAX = 3000;

/**
 * The changes in one compare answer (all its pages joined), or null when the
 * tarball has to be used: the new commit doesn't simply follow ours (history
 * rewritten), or the list is cut off at GitHub's limit.
 */
export function changesFromCompare(pages: CompareAnswer[]): FileChange[] | null {
  const first = pages[0];
  if (!first || (first.status !== 'ahead' && first.status !== 'identical')) return null;
  const files = pages.flatMap((p) => p.files ?? []);
  if (files.length >= COMPARE_MAX) return null;
  const out = new Map<string, FileChange['kind']>();
  for (const f of files) {
    if (f.previous_filename && f.previous_filename !== f.filename) out.set(f.previous_filename, 'remove');
    if (f.status === 'removed') out.set(f.filename, 'remove');
    else if (f.status !== 'unchanged') out.set(f.filename, 'write');
  }
  return [...out].filter(([path]) => path.endsWith('.json')).map(([path, kind]) => ({ path, kind }));
}

/**
 * The files that changed between the commit we hold and `head`, or null when
 * the whole tarball should be read instead (see changesFromCompare, or too
 * many changes, or GitHub didn't answer).
 */
export async function changedFiles(cfg: UpstreamConfig, base: string, head: string): Promise<FileChange[] | null> {
  const pages: CompareAnswer[] = [];
  try {
    for (let page = 1; page <= COMPARE_MAX / COMPARE_PAGE; page++) {
      const res = await fetch(
        `https://api.github.com/repos/${cfg.repo}/compare/${base}...${head}?per_page=${COMPARE_PAGE}&page=${page}`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'asop-sc-data',
            ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
          },
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as CompareAnswer;
      pages.push(body);
      if ((body.files?.length ?? 0) < COMPARE_PAGE) break;
    }
  } catch (err) {
    console.warn(`[sc-data] Could not list the changed files (${(err as Error).message}); reading the whole tarball`);
    return null;
  }
  const changes = changesFromCompare(pages);
  if (!changes) return null;
  if (changes.filter((c) => c.kind === 'write').length > MAX_FILE_FETCHES) return null;
  return changes;
}

/** One file as it is at `sha` (public repos). */
export async function fetchFile(cfg: UpstreamConfig, sha: string, path: string): Promise<Buffer> {
  const url = `https://raw.githubusercontent.com/${cfg.repo}/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': 'asop-sc-data' } });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    if (attempt >= 3 || (res.status !== 429 && res.status < 500)) {
      throw new Error(`Download of ${path} failed: HTTP ${res.status}`);
    }
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
}
