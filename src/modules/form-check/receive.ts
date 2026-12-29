/**
 * Takes one workout clip off the network. The bytes go straight to a file in
 * data/form-parts, hashed on the way, a chunk at a time: the machine is shared,
 * so a clip is never held in memory. Only a whole and checked clip is renamed
 * into its folder, and that rename is the moment the clip has arrived.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { DATA_DIR } from '../../config.js';
import { userMemoryRoot } from '../../user-memory.js';
import { clipDir, hasClip, queueClip, TRAINER } from './clips.js';

export const MAX_CLIP_BYTES = 40 * 1024 * 1024;
/**
 * Left free on the disk, which other services share. A full batch with its
 * frames takes about 1 GB, so nothing the app sends can come near the end.
 */
export const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024;
const PARTS_DIR = path.join(DATA_DIR, 'form-parts');

export interface ClipUpload {
  person: string;
  batch: string;
  n: number;
  /** meta.json: Payne's scripts find the set of a clip by these two. */
  meta: { shot_at: string; duration: number };
  sha256: string;
  /** Content-Length, when the client sent one. */
  bytes: number | null;
}

export type Received = 'stored' | 'too_big' | 'checksum' | 'no_space';

export async function freeBytes(dir: string): Promise<number> {
  const s = await fs.promises.statfs(dir);
  return s.bavail * s.bsize;
}

/** Uploads do not outlive the process: what lies here at the start is half a clip. */
export function clearParts(): void {
  fs.rmSync(PARTS_DIR, { recursive: true, force: true });
}

/**
 * `stored` also when the clip was there already: nothing is written or queued
 * again. The body may be left unread, the caller lets the rest run out.
 * Throws when the connection is cut; no trace of the clip is left then.
 */
export async function receiveClip(body: Readable, clip: ClipUpload, free = freeBytes): Promise<Received> {
  if (hasClip(clip.person, clip.batch, clip.n)) return 'stored';
  if (clip.bytes !== null && clip.bytes > MAX_CLIP_BYTES) return 'too_big';
  fs.mkdirSync(PARTS_DIR, { recursive: true });
  if ((await free(PARTS_DIR)) - (clip.bytes ?? MAX_CLIP_BYTES) < MIN_FREE_BYTES) return 'no_space';

  const part = path.join(PARTS_DIR, randomUUID());
  try {
    const verdict = await writePart(body, part, clip.sha256);
    if (verdict === 'stored') place(part, clip);
    return verdict;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOSPC') return 'no_space';
    throw err;
  } finally {
    fs.rmSync(part, { force: true });
  }
}

async function writePart(body: Readable, part: string, sha256: string): Promise<Received> {
  const file = await fs.promises.open(part, 'wx');
  try {
    const hash = createHash('sha256');
    let size = 0;
    // destroyOnReturn: leaving the loop must not close the socket, the answer goes out on it.
    for await (const chunk of body.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_CLIP_BYTES) return 'too_big';
      hash.update(chunk);
      await file.appendFile(chunk);
    }
    return hash.digest('hex') === sha256 ? 'stored' : 'checksum';
  } finally {
    await file.close();
  }
}

/** Without a pause between the steps, so two uploads of one clip cannot both get here. */
function place(part: string, { person, batch, n, meta }: ClipUpload): void {
  if (hasClip(person, batch, n)) return; // the same clip came in twice at once
  const dir = clipDir(person, batch, n);
  fs.mkdirSync(dir, { recursive: true });
  // The agent's container can write to this tree. Do not follow a link it left there.
  const real = path.join(fs.realpathSync(userMemoryRoot(person, TRAINER)), 'form', batch, String(n));
  if (fs.realpathSync(dir) !== real) throw new Error('clip folder is a link');
  fs.writeFileSync(`${part}.json`, JSON.stringify(meta));
  fs.renameSync(`${part}.json`, path.join(dir, 'meta.json'));
  fs.renameSync(part, path.join(dir, 'clip.mp4')); // from here on the clip has arrived
  queueClip(person, batch, n); // if the host dies before this, the sweep does it
}
