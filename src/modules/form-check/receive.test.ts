import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => ({ data: `/tmp/nanoclaw-test-form-receive-${process.pid}` }));
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<object>('../../config.js')),
  DATA_DIR: dir.data,
}));

import { clipDir, clipsOf, queuedDirs } from './clips.js';
import { clearParts, freeBytes, MAX_CLIP_BYTES, MIN_FREE_BYTES, receiveClip, type ClipUpload } from './receive.js';

const BATCH = '2026-12-29-101500';
const PARTS = path.join(dir.data, 'form-parts');
const META = { shot_at: '2026-12-29T03:03:31Z', duration: 31.7 };
const BYTES = Buffer.alloc(200_000, 'made-up bytes');
const plenty = async (): Promise<number> => MIN_FREE_BYTES * 2;

const upload = (over: Partial<ClipUpload> = {}): ClipUpload => ({
  person: 'p1',
  batch: BATCH,
  n: 1,
  meta: META,
  sha256: createHash('sha256').update(BYTES).digest('hex'),
  bytes: BYTES.length,
  ...over,
});
const body = (bytes = BYTES): Readable =>
  Readable.from([bytes.subarray(0, 70_000), bytes.subarray(70_000)], { objectMode: false });
const parts = (): string[] => (fs.existsSync(PARTS) ? fs.readdirSync(PARTS) : []);

beforeEach(() => fs.rmSync(dir.data, { recursive: true, force: true }));
afterEach(() => fs.rmSync(dir.data, { recursive: true, force: true }));

describe('receiveClip', () => {
  it('stores the clip with its meta.json and queues it', async () => {
    expect(await receiveClip(body(), upload(), plenty)).toBe('stored');
    const d = clipDir('p1', BATCH, 1);
    expect(fs.readFileSync(path.join(d, 'clip.mp4')).equals(BYTES)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(d, 'meta.json'), 'utf8'))).toEqual(META);
    expect(queuedDirs()).toEqual([d]);
    expect(parts()).toEqual([]);
  });

  it('does nothing for a clip that is there already', async () => {
    await receiveClip(body(), upload(), plenty);
    // The service has counted it and taken it out of the queue.
    fs.writeFileSync(path.join(clipDir('p1', BATCH, 1), 'status.json'), '{"state":"done"}');
    fs.rmSync(path.join(dir.data, 'form-queue'), { recursive: true });
    expect(await receiveClip(body(), upload(), plenty)).toBe('stored');
    expect(queuedDirs()).toEqual([]);
    expect(clipsOf('p1', BATCH)).toEqual([{ n: 1, state: 'done' }]);
  });

  it('drops the second of two uploads of one clip that run at once', async () => {
    const slow = new Readable({ read() {} });
    slow.push(BYTES.subarray(0, 70_000));
    const second = receiveClip(slow, upload({ meta: { ...META, duration: 1 } }), plenty);
    await receiveClip(body(), upload(), plenty);
    // The first is stored and even counted before the second ends.
    fs.writeFileSync(path.join(clipDir('p1', BATCH, 1), 'status.json'), '{"state":"done"}');
    fs.rmSync(path.join(dir.data, 'form-queue'), { recursive: true });
    slow.push(BYTES.subarray(70_000));
    slow.push(null);
    expect(await second).toBe('stored');
    expect(queuedDirs()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(clipDir('p1', BATCH, 1), 'meta.json'), 'utf8'))).toEqual(META);
    expect(parts()).toEqual([]);
  });

  it('keeps nothing of a clip with another checksum', async () => {
    expect(await receiveClip(body(), upload({ sha256: '0'.repeat(64) }), plenty)).toBe('checksum');
    expect(clipsOf('p1', BATCH)).toEqual([]);
    expect(parts()).toEqual([]);
  });

  it('keeps nothing when the stream breaks, and takes the clip on the next try', async () => {
    const broken = new Readable({ read() {} });
    broken.push(BYTES.subarray(0, 70_000));
    setTimeout(() => broken.destroy(new Error('aborted')), 20);
    await expect(receiveClip(broken, upload(), plenty)).rejects.toThrow('aborted');
    expect(fs.existsSync(clipDir('p1', BATCH, 1))).toBe(false);
    expect(parts()).toEqual([]);
    expect(await receiveClip(body(), upload(), plenty)).toBe('stored');
  });

  it('stops at 40 MB, declared or not', async () => {
    const never = new Readable({
      read() {
        throw new Error('the body must not be read');
      },
    });
    expect(await receiveClip(never, upload({ bytes: MAX_CLIP_BYTES + 1 }), plenty)).toBe('too_big');
    const mb = Buffer.alloc(1024 * 1024);
    const endless = Readable.from(
      (function* () {
        for (;;) yield mb;
      })(),
    );
    expect(await receiveClip(endless, upload({ bytes: null }), plenty)).toBe('too_big');
    expect(endless.destroyed).toBe(false); // on a request this is the socket the answer goes out on
    endless.destroy();
    expect(parts()).toEqual([]);
  });

  it('refuses before writing when the disk would get too full', async () => {
    const free = async (): Promise<number> => MIN_FREE_BYTES + BYTES.length - 1;
    expect(await receiveClip(body(), upload(), free)).toBe('no_space');
    expect(parts()).toEqual([]);
    expect(await receiveClip(body(), upload(), async () => MIN_FREE_BYTES + BYTES.length)).toBe('stored');
    expect(await freeBytes('/tmp')).toBeGreaterThan(0);
  });

  it.each(['form', `form/${BATCH}`, `form/${BATCH}/1`])('makes nothing behind a link at %s', async (at) => {
    const outside = path.join(dir.data, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const link = path.join(path.dirname(path.dirname(path.dirname(clipDir('p1', BATCH, 1)))), at);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link);
    await expect(receiveClip(body(), upload(), plenty)).rejects.toThrow('link');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(parts()).toEqual([]);
  });

  it('leaves no part behind when the clip cannot be put in its folder', async () => {
    fs.mkdirSync(path.join(clipDir('p1', BATCH, 1), 'meta.json'), { recursive: true });
    await expect(receiveClip(body(), upload(), plenty)).rejects.toThrow();
    expect(parts()).toEqual([]);
  });

  it('has the clip on the disk before it gets its name', async () => {
    const done: string[] = [];
    const realOpen = fs.promises.open;
    const realRename = fs.renameSync;
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const file = await realOpen(...args);
      const sync = file.sync.bind(file);
      file.sync = async () => {
        await sync();
        done.push('sync');
      };
      return file;
    });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('clip.mp4')) done.push('rename');
      realRename(from, to);
    });
    await receiveClip(body(), upload(), plenty);
    open.mockRestore();
    rename.mockRestore();
    expect(done).toEqual(['sync', 'rename']);
  });

  it('does not take an empty body for a clip', async () => {
    const empty = upload({ bytes: 0, sha256: createHash('sha256').digest('hex') });
    expect(await receiveClip(Readable.from([]), empty, plenty)).toBe('empty');
    expect(clipsOf('p1', BATCH)).toEqual([]);
    expect(queuedDirs()).toEqual([]);
    expect(parts()).toEqual([]);
  });

  it('forgets half clips at the start of the host', async () => {
    fs.mkdirSync(PARTS, { recursive: true });
    fs.writeFileSync(path.join(PARTS, 'half'), 'x');
    clearParts();
    expect(parts()).toEqual([]);
  });
});
