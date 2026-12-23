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

/**
 * GitHub's compare lists at most 300 files, and its pages are pages of
 * commits, not files: a one-commit compare of 29,000 changed files answered
 * 300 on page 1 and none on page 2. So a list of 300 may be cut off.
 */
export const COMPARE_FILES_MAX = 300;

/**
 * The changes in one compare answer, or null when the
 * tarball has to be used: the new commit doesn't simply follow ours (history
 * rewritten), or the list is cut off at GitHub's limit.
 */
export function changesFromCompare(answer: CompareAnswer | undefined): FileChange[] | null {
  if (!answer || (answer.status !== 'ahead' && answer.status !== 'identical')) return null;
  const files = answer.files ?? [];
  if (files.length >= COMPARE_FILES_MAX) return null;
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
  let answer: CompareAnswer;
  try {
    const res = await fetch(`https://api.github.com/repos/${cfg.repo}/compare/${base}...${head}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'asop-sc-data',
        ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    answer = (await res.json()) as CompareAnswer;
  } catch (err) {
    console.warn(`[sc-data] Could not list the changed files (${(err as Error).message}); reading the whole tarball`);
    return null;
  }
  return changesFromCompare(answer);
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
