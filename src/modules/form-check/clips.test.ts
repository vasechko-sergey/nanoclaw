import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => ({ data: `/tmp/nanoclaw-test-form-clips-${process.pid}` }));
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<object>('../../config.js')),
  DATA_DIR: dir.data,
}));

import { closeDb, initTestDb, runMigrations } from '../../db/index.js';
import { getBatch, noteTold, openBatch, unfinishedBatches } from './batches.js';
import {
  batchName,
  clipDir,
  clipNumber,
  clipsOf,
  filmSeconds,
  hasClip,
  lastMove,
  lastQueued,
  lastUpload,
  queueClip,
  queuedDirs,
} from './clips.js';

const BATCH = '2026-12-29-101500';
const QUEUE = path.join(dir.data, 'form-queue');

function put(n: number, status?: object): string {
  const d = clipDir('p1', BATCH, n);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'clip.mp4'), 'made-up bytes');
  if (status) fs.writeFileSync(path.join(d, 'status.json'), JSON.stringify(status));
  return d;
}

beforeEach(() => {
  fs.rmSync(dir.data, { recursive: true, force: true });
  runMigrations(initTestDb());
});
afterEach(() => {
  closeDb();
  fs.rmSync(dir.data, { recursive: true, force: true });
});

describe('names from a request', () => {
  it('takes a batch name of the contract only', () => {
    expect(batchName(BATCH)).toBe(BATCH);
    for (const bad of ['..', '../2026-12-29-101500', `${BATCH}/..`, `${BATCH}\n`, '2026-12-29', '', null, 7]) {
      expect(batchName(bad)).toBeNull();
    }
  });

  it('takes a clip number from 1 to 15 only', () => {
    expect(clipNumber('1')).toBe(1);
    expect(clipNumber('15')).toBe(15);
    for (const bad of ['0', '16', '01', '-1', '1.0', '..', '1/..', '', null]) expect(clipNumber(bad)).toBeNull();
  });
});

describe('clips on disk', () => {
  it('puts a clip folder where the service will take it', () => {
    const worker = fs.readFileSync('services/form-check/worker.py', 'utf8');
    const pattern = /CLIP_DIR = re\.compile\(r"(.+)"\)/.exec(worker)![1];
    const rel = path.relative(path.join(dir.data, 'user-memory'), clipDir('p1', BATCH, 15));
    expect(rel).toMatch(new RegExp(`^(?:${pattern})$`));
  });

  it('writes the queue file whole and under one name', () => {
    const d = put(3);
    queueClip('p1', BATCH, 3);
    queueClip('p1', BATCH, 3);
    expect(fs.readdirSync(QUEUE)).toEqual([`p1-${BATCH}-3.json`]);
    expect(JSON.parse(fs.readFileSync(path.join(QUEUE, `p1-${BATCH}-3.json`), 'utf8'))).toEqual({ clip_dir: d });
    expect(queuedDirs()).toEqual([d]);
  });

  it('tells lost, waiting, done and failed clips apart', () => {
    put(1);
    put(2);
    queueClip('p1', BATCH, 2);
    put(3, { state: 'done' });
    put(4, { state: 'failed', reason: 'x' });
    put(5, { state: 'running' });
    queueClip('p1', BATCH, 5);
    // The verdict is written, the queue file not yet removed: still the service's.
    put(6, { state: 'done' });
    queueClip('p1', BATCH, 6);
    expect(clipsOf('p1', BATCH)).toEqual([
      { n: 1, state: 'lost' },
      { n: 2, state: 'waiting' },
      { n: 3, state: 'done' },
      { n: 4, state: 'failed' },
      { n: 5, state: 'waiting' },
      { n: 6, state: 'waiting' },
    ]);
  });

  it('counts a clip whose video was cleaned away as arrived', () => {
    fs.rmSync(path.join(put(1, { state: 'done' }), 'clip.mp4'));
    expect(hasClip('p1', BATCH, 1)).toBe(true);
    expect(clipsOf('p1', BATCH)).toEqual([{ n: 1, state: 'done' }]);
    expect(lastUpload('p1', BATCH)).toBe(0);
  });

  // The trainer's container can write into the clip's folder. A status.json that
  // blocks or never ends would stop the whole host.
  it.each([
    ['a pipe', (f: string) => void execFileSync('mkfifo', [f])],
    ['a link to a device', (f: string) => fs.symlinkSync('/dev/null', f)],
    [
      'a link to a verdict',
      (f: string) => {
        fs.writeFileSync(`${f}.real`, '{"state":"done"}');
        fs.symlinkSync(`${f}.real`, f);
      },
    ],
    ['null', (f: string) => fs.writeFileSync(f, 'null')],
    ['too long', (f: string) => fs.writeFileSync(f, JSON.stringify({ state: 'done', x: 'x'.repeat(65_536) }))],
  ])('takes %s as status.json for no verdict', (_name, make) => {
    make(path.join(put(1), 'status.json'));
    expect(clipsOf('p1', BATCH)).toEqual([{ n: 1, state: 'lost' }]);
  });

  it.each(['form', `form/${BATCH}`, `form/${BATCH}/1`])('sees no clip behind a link at %s', (at) => {
    const root = path.dirname(path.dirname(path.dirname(clipDir('p1', BATCH, 1))));
    const link = path.join(root, at);
    put(1);
    const moved = path.join(dir.data, 'elsewhere');
    fs.renameSync(link, moved);
    fs.symlinkSync(moved, link);
    expect(hasClip('p1', BATCH, 1)).toBe(false);
    expect(clipsOf('p1', BATCH)).toEqual([]);
  });

  it('adds up the film in the folders, a minute for a clip that does not say', () => {
    const meta = (n: number, text: string): string => {
      const d = put(n);
      fs.writeFileSync(path.join(d, 'meta.json'), text);
      return d;
    };
    const dirs = [meta(1, '{"duration":31.7}'), meta(2, '{"duration":100000}'), meta(3, '{"duration":"9"}'), put(4)];
    expect(filmSeconds(dirs)).toBeCloseTo(31.7 + 300 + 60 + 60);
    expect(filmSeconds([])).toBe(0);
  });

  it('finds the last upload and the last sign of life', () => {
    const a = put(1);
    const b = put(2);
    fs.utimesSync(path.join(a, 'clip.mp4'), 100, 100);
    fs.utimesSync(path.join(b, 'clip.mp4'), 200, 200);
    expect(lastUpload('p1', BATCH)).toBe(200_000);
    fs.mkdirSync(path.join(a, 'frames'));
    fs.utimesSync(path.join(a, 'frames'), 300, 300);
    expect(lastMove([a, b])).toBe(300_000);
    expect(lastMove([])).toBe(0);
  });
});

describe('what lies in the queue and cannot be read', () => {
  it('counts a clip folder that is closed to the host as silent, not the others', () => {
    const closed = put(1);
    const open = put(2);
    fs.utimesSync(path.join(open, 'clip.mp4'), 200, 200);
    fs.chmodSync(closed, 0);
    try {
      expect(lastMove([closed, open])).toBe(200_000);
    } finally {
      fs.chmodSync(closed, 0o700);
    }
  });

  it('takes a clip folder that is closed to the host for no clip, and goes on with the others', () => {
    const closed = put(1);
    put(2, { state: 'done' });
    fs.chmodSync(closed, 0);
    try {
      expect(clipsOf('p1', BATCH)).toEqual([{ n: 2, state: 'done' }]);
    } finally {
      fs.chmodSync(closed, 0o700);
    }
  });

  it('passes over a queue file that says null', () => {
    queueClip('p1', BATCH, 1);
    fs.writeFileSync(path.join(QUEUE, 'odd.json'), 'null');
    expect(queuedDirs()).toEqual([clipDir('p1', BATCH, 1)]);
  });

  it('knows when the last clip was queued', () => {
    expect(lastQueued()).toBe(0);
    queueClip('p1', BATCH, 1);
    queueClip('p1', BATCH, 2);
    fs.utimesSync(path.join(QUEUE, `p1-${BATCH}-1.json`), 300, 300);
    fs.utimesSync(path.join(QUEUE, `p1-${BATCH}-2.json`), 100, 100);
    expect(lastQueued()).toBe(300_000);
  });
});

describe('batches', () => {
  const opened = { person_key: 'p1', batch: BATCH, platform_id: 'ios-app-v2:p1', of_count: 3, text: 'темп' };

  it('keeps the first opening and separates people', () => {
    openBatch(opened);
    expect(openBatch({ ...opened, of_count: 9, text: 'другое' })).toMatchObject({ of_count: 3, text: 'темп' });
    expect(getBatch('p2', BATCH)).toBeUndefined();
  });

  it('is unfinished until all its clips have been told', () => {
    const b = openBatch(opened);
    noteTold(b, { accepted: 1 });
    noteTold(b, { told_count: 2 }); // the same old copy of the row: `accepted` must stay
    expect(unfinishedBatches()).toMatchObject([{ batch: BATCH, accepted: 1, stuck_told: 0, told_count: 2 }]);
    noteTold(b, { told_count: 3 });
    expect(unfinishedBatches()).toEqual([]);
  });
});
