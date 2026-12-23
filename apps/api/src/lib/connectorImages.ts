// Claude connector (v1.83.0): a picture from an allowed site into a server's
// image library. Only the exact hosts in CONNECTOR_IMAGE_HOSTS, https, no
// redirects (so an allowed site can't pass us on to another address), a size and
// time limit, and the file is re-encoded like every upload.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ServerImage } from '@prisma/client';
import { CONNECTOR_IMAGE_HOSTS, connectorImageUrl } from '@dem/shared';
import { UPLOAD_MAX_INPUT_BYTES, addServerImage, guildUploadDir, mbWords } from './uploads.js';

export class ImageImportError extends Error {}

const TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const TIMEOUT_MS = 20_000;

async function download(url: URL): Promise<{ bytes: Buffer; ext: string }> {
  let res: globalThis.Response;
  try {
    res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: Object.keys(TYPES).join(', '), 'User-Agent': 'ASOP-Terminal (+https://f919.org)' },
    });
  } catch {
    throw new ImageImportError(`${url.hostname} didn't answer. Try again, or upload the picture on the website.`);
  }
  const drop = async (message: string): Promise<never> => {
    await res.body?.cancel().catch(() => {});
    throw new ImageImportError(message);
  };
  if (res.status !== 200 || !res.body)
    return drop(
      `${url.hostname} didn't give the picture (status ${res.status}). Check the link is the picture itself.`,
    );
  const ext = TYPES[(res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()];
  if (!ext) return drop('That link is not a JPEG, PNG, WebP or GIF picture.');
  const tooBig = `That picture is too big (the most is ${mbWords(UPLOAD_MAX_INPUT_BYTES)}).`;
  if (Number(res.headers.get('content-length')) > UPLOAD_MAX_INPUT_BYTES) return drop(tooBig);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    // Leaving the loop early cancels the rest of the download.
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.byteLength;
      if (size > UPLOAD_MAX_INPUT_BYTES) throw new ImageImportError(tooBig);
      parts.push(part);
    }
  } catch (err) {
    if (err instanceof ImageImportError) throw err;
    throw new ImageImportError(`The download from ${url.hostname} stopped halfway. Try again.`);
  }
  return { bytes: Buffer.concat(parts), ext };
}

/** Throws ImageImportError, ImageRejected or LibraryFull, each with words for the person. */
export async function importImage(guildId: string, link: unknown): Promise<ServerImage> {
  const url = connectorImageUrl(link);
  if (!url)
    throw new ImageImportError(`Pictures can only come from https links on ${CONNECTOR_IMAGE_HOSTS.join(', ')}.`);
  const { bytes, ext } = await download(url);
  const dir = guildUploadDir(guildId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}${ext}`);
  await fs.writeFile(file, bytes);
  return addServerImage(guildId, file);
}
