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
const QUEUE_DIR = path.join(DATA_DIR, 'form-queue');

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

const mtime = (file: string): number => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

function readJson(file: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return {}; // not there, or not ours to repair
  }
}

/** The service deletes the video after 30 days and keeps status.json: the clip has arrived all the same. */
export function hasClip(person: string, batch: string, n: number): boolean {
  const dir = clipDir(person, batch, n);
  return fs.existsSync(path.join(dir, 'clip.mp4')) || fs.existsSync(path.join(dir, 'status.json'));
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
export function queueClip(person: string, batch: string, n: number): void {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const file = queueFile(person, batch, n);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ clip_dir: clipDir(person, batch, n) }));
  fs.renameSync(`${file}.tmp`, file); // the service drops a queue file it cannot read
}

/** Folders of all clips in the queue, those of other batches too. */
export function queuedDirs(): string[] {
  if (!fs.existsSync(QUEUE_DIR)) return [];
  return fs
    .readdirSync(QUEUE_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(QUEUE_DIR, f)).clip_dir)
    .filter((d): d is string => typeof d === 'string');
}

/** When the last clip of the batch came in, ms; 0 when none is left on disk. */
export function lastUpload(person: string, batch: string): number {
  return Math.max(0, ...clipsOf(person, batch).map((c) => mtime(path.join(clipDir(person, batch, c.n), 'clip.mp4'))));
}

/** The last sign of life of the counting: a clip came in, a verdict was written, a frame was added (every few seconds). */
export function lastMove(dirs: string[]): number {
  return Math.max(0, ...dirs.flatMap((d) => ['clip.mp4', 'status.json', 'frames'].map((f) => mtime(path.join(d, f)))));
}
