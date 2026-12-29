/**
 * Workout clips on disk: where they lie, which have arrived, how far the
 * counting is. The disk is the only record of that. A clip has arrived when
 * clip.mp4 is there (it is renamed into place whole), it is counted when the
 * service wrote so into status.json, and it waits while its queue file exists.
 * So a host that dies at any point finds out from the folders what is left to do.
 *
 * The service and its side of the files: services/form-check/README.md.
 */
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from '../../config.js';
import { userMemoryRoot } from '../../user-memory.js';

export const TRAINER = 'payne';
export const MAX_CLIPS = 15;
/** A clip is five minutes at most: longer ones would cost the shared machine hours and its disk. */
export const MAX_SECONDS = 300;
const QUEUE_DIR = path.join(DATA_DIR, 'form-queue');
const MAX_JSON_BYTES = 64 * 1024;

/** `lost`: arrived, but neither queued nor counted. The host died before it queued the clip. */
export type ClipState = 'waiting' | 'lost' | 'done' | 'failed';
export interface Clip {
  n: number;
  state: ClipState;
}

/** The batch name of a request, or null. Checked before any path is built from it. */
export function batchName(v: unknown): string | null {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}-\d{6}$/.test(v) ? v : null;
}

/** The clip number of a request, 1 to MAX_CLIPS, or null. */
export function clipNumber(v: string | null): number | null {
  return v !== null && /^[1-9]\d?$/.test(v) && Number(v) <= MAX_CLIPS ? Number(v) : null;
}

export function clipDir(person: string, batch: string, n: number): string {
  return path.join(userMemoryRoot(person, TRAINER), 'form', batch, String(n));
}

const queueFile = (person: string, batch: string, n: number): string =>
  path.join(QUEUE_DIR, `${person}-${batch}-${n}.json`);

/** 0 for what is not there or cannot be looked at: one closed folder must not hide the life in the others. */
function mtime(file: string): number {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  } catch {
    return 0;
  }
}

/**
 * The object in a JSON file, or {}. The trainer's container can write to the clip
 * folders, so what lies under the name may be a pipe, a link to an endless
 * device or anything else: none of it may block the host or fill its memory.
 */
function readJson(file: string): Record<string, unknown> {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) return {};
    const bytes = Buffer.alloc(stat.size);
    const value: unknown = JSON.parse(bytes.toString('utf8', 0, fs.readSync(fd, bytes)));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {}; // not there, or not ours to repair
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The clip's folder, when `form`, the batch and the number below the person's
 * trainer folder are all real folders; null otherwise. The trainer's container
 * can leave a link there, which is never followed. With `make` the missing ones
 * are made, one by one, so nothing is ever made behind a link.
 */
export function realClipDir(person: string, batch: string, n: number, make = false): string | null {
  let dir = userMemoryRoot(person, TRAINER);
  if (make) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['form', batch, String(n)]) {
    dir = path.join(dir, name);
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat && make) {
      fs.mkdirSync(dir);
      stat = fs.lstatSync(dir);
    }
    if (!stat?.isDirectory()) return null;
  }
  return dir;
}

/** The service deletes the video after 30 days and keeps status.json: the clip has arrived all the same. */
export function hasClip(person: string, batch: string, n: number): boolean {
  const dir = realClipDir(person, batch, n);
  const isFile = (name: string): boolean => {
    try {
      return fs.lstatSync(path.join(dir!, name)).isFile();
    } catch {
      return false; // not there, or a folder closed to the host: that costs this clip, not the batch
    }
  };
  return dir !== null && (isFile('clip.mp4') || isFile('status.json'));
}

export function clipsOf(person: string, batch: string): Clip[] {
  const clips: Clip[] = [];
  for (let n = 1; n <= MAX_CLIPS; n++) {
    if (hasClip(person, batch, n)) clips.push({ n, state: stateOf(person, batch, n) });
  }
  return clips;
}

function stateOf(person: string, batch: string, n: number): ClipState {
  // The queue file first: the service writes its verdict and then removes the
  // file. The other way round a clip counted between the two looks is taken for lost.
  if (fs.existsSync(queueFile(person, batch, n))) return 'waiting';
  const { state } = readJson(path.join(clipDir(person, batch, n), 'status.json'));
  return state === 'done' || state === 'failed' ? state : 'lost';
}

/** Hands a clip to the service. Its queue file has one name, so a clip is never in the queue twice. */
export function queueClip(person: string, batch: string, n: number, since?: number): void {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const file = queueFile(person, batch, n);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ clip_dir: clipDir(person, batch, n) }));
  if (since !== undefined) fs.utimesSync(`${file}.tmp`, since / 1000, since / 1000);
  fs.renameSync(`${file}.tmp`, file); // the service drops a queue file it cannot read
}

/**
 * The host's own second try for a clip that lost its queue file. It keeps the
 * time of the clip, and with it its place in the service's order. It is no sign
 * of life: a service that drops the file each time would hide for good that
 * nothing is counted.
 */
export function requeueClip(person: string, batch: string, n: number): void {
  queueClip(person, batch, n, mtime(path.join(clipDir(person, batch, n), 'clip.mp4')));
}

function queueFiles(): string[] {
  if (!fs.existsSync(QUEUE_DIR)) return [];
  return fs
    .readdirSync(QUEUE_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.join(QUEUE_DIR, f));
}

/** Folders of all clips in the queue, those of other batches too. */
export function queuedDirs(): string[] {
  return queueFiles()
    .map((f) => readJson(f).clip_dir)
    .filter((d): d is string => typeof d === 'string');
}

/** When a clip was last put into the queue, by the host or by hand, ms; 0 when the queue is empty. */
export function lastQueued(): number {
  return Math.max(0, ...queueFiles().map(mtime));
}

/** How much film lies in these clip folders, seconds, by meta.json; a minute for a clip that does not say. */
export function filmSeconds(dirs: string[]): number {
  return dirs.reduce((sum, d) => {
    const { duration } = readJson(path.join(d, 'meta.json'));
    return sum + (typeof duration === 'number' && duration > 0 ? Math.min(duration, MAX_SECONDS) : 60);
  }, 0);
}

/** When the last clip of the batch came in, ms; 0 when none is left on disk. */
export function lastUpload(person: string, batch: string): number {
  return Math.max(0, ...clipsOf(person, batch).map((c) => mtime(path.join(clipDir(person, batch, c.n), 'clip.mp4'))));
}

/** The last sign of life of the counting: a clip came in, a verdict was written, a frame was added (every few seconds). */
export function lastMove(dirs: string[]): number {
  return Math.max(0, ...dirs.flatMap((d) => ['clip.mp4', 'status.json', 'frames'].map((f) => mtime(path.join(d, f)))));
}
