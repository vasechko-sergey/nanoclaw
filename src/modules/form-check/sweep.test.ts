import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => ({ data: `/tmp/nanoclaw-test-form-sweep-${process.pid}` }));
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<object>('../../config.js')),
  DATA_DIR: dir.data,
}));
// The real way into the chat has a test of its own (trainer.test.ts).
vi.mock('./trainer.js', () => ({ sendLine: vi.fn(), tellTrainer: vi.fn() }));

import { closeDb, initTestDb, runMigrations } from '../../db/index.js';
import { openBatch } from './batches.js';
import { clipDir, queueClip, queuedDirs } from './clips.js';
import { QUIET_MS, sweepFormBatches, type FormChat } from './sweep.js';
import { STUCK_LINE } from './words.js';

const A = '2026-12-29-101500';
const B = '2026-12-29-190000';
const T0 = Date.parse('2026-12-29T04:00:00Z');
const MIN = 60_000;

let out: string[]; // everything that went out, in order
const chat: FormChat = {
  sendLine: async (_b, id, text) => (out.push(`${id} | ${text}`), true),
  tellTrainer: async (_b, id, text) => (out.push(`${id} | ${text}`), true),
};
const sweep = (at: number): Promise<void> => sweepFormBatches(chat, at);

const open = (batch: string, of: number, text = ''): void => {
  openBatch({ person_key: 'p1', batch, platform_id: 'ios-app-v2:p1', of_count: of, text });
};
/** The clip lies in its folder, as after an upload at `at`. */
function land(batch: string, n: number, at: number): string {
  const d = clipDir('p1', batch, n);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'clip.mp4'), 'made-up bytes');
  fs.utimesSync(path.join(d, 'clip.mp4'), at / 1000, at / 1000);
  return d;
}
function arrive(batch: string, n: number, at: number): void {
  land(batch, n, at);
  queue(batch, n, at);
}
/** As `queueClip`, at `at` by the test's clock. */
function queue(batch: string, n: number, at: number): void {
  queueClip('p1', batch, n);
  fs.utimesSync(path.join(dir.data, 'form-queue', `p1-${batch}-${n}.json`), at / 1000, at / 1000);
}
/** What the service does with a clip: verdict first, then the queue file goes. */
function count(batch: string, n: number, at: number, state = 'done'): void {
  const file = path.join(clipDir('p1', batch, n), 'status.json');
  fs.writeFileSync(file, JSON.stringify({ state }));
  fs.utimesSync(file, at / 1000, at / 1000);
  if (state === 'done' || state === 'failed') fs.rmSync(path.join(dir.data, 'form-queue', `p1-${batch}-${n}.json`));
}

beforeEach(() => {
  fs.rmSync(dir.data, { recursive: true, force: true });
  runMigrations(initTestDb());
  out = [];
});
afterEach(() => {
  closeDb();
  fs.rmSync(dir.data, { recursive: true, force: true });
});

describe('a batch that goes well', () => {
  it('one line when all clips are in, one message when all are counted', async () => {
    open(A, 2, 'посмотри темп');
    arrive(A, 1, T0);
    await sweep(T0);
    expect(out).toEqual([]); // one of two

    arrive(A, 2, T0 + MIN);
    await sweep(T0 + MIN);
    await sweep(T0 + 2 * MIN);
    expect(out).toEqual([`form-accepted-${A} | Принял 2 ролика. Разбор будет примерно через 25 минут, пришлю сюда.`]);

    count(A, 1, T0 + 12 * MIN);
    await sweep(T0 + 12 * MIN);
    expect(out).toHaveLength(1);
    count(A, 2, T0 + 24 * MIN, 'failed'); // a failed clip does not hold the batch
    await sweep(T0 + 24 * MIN);
    await sweep(T0 + 25 * MIN);
    expect(out.slice(1)).toEqual([
      `form-ready-${A}-2 | Ролики готовы: партия ${A}\nБоец написал вместе с роликами: «посмотри темп»`,
    ]);
  });

  it('guesses the time by the length of the film that waits', async () => {
    open(A, 1);
    arrive(A, 1, T0);
    fs.writeFileSync(path.join(clipDir('p1', A, 1), 'meta.json'), '{"duration":290}');
    await sweep(T0);
    expect(out).toEqual([`form-accepted-${A} | Принял 1 ролик. Разбор будет примерно через час, пришлю сюда.`]);
  });

  it('counts the clips of other batches into the time', async () => {
    open(A, 1);
    arrive(A, 1, T0);
    open(B, 1);
    arrive(B, 1, T0 + 1);
    await sweep(T0 + MIN);
    expect(out[1]).toContain('через 25 минут');
  });

  it('says nothing about time when everything is counted already', async () => {
    open(A, 1);
    arrive(A, 1, T0);
    count(A, 1, T0 + MIN);
    await sweep(T0 + MIN);
    expect(out).toEqual([`form-ready-${A}-1 | Ролики готовы: партия ${A}`]);
  });
});

describe('a batch that never gets complete', () => {
  it('is ready 30 minutes after the last upload, and once more after a late clip', async () => {
    open(A, 3, 'посмотри темп');
    arrive(A, 1, T0);
    arrive(A, 2, T0 + 5 * MIN);
    count(A, 1, T0 + 12 * MIN);
    count(A, 2, T0 + 24 * MIN);
    await sweep(T0 + 34 * MIN);
    expect(out).toEqual([]);
    await sweep(T0 + 35 * MIN);
    await sweep(T0 + 36 * MIN);
    expect(out).toEqual([
      `form-ready-${A}-2 | Ролики готовы: партия ${A}\nБоец написал вместе с роликами: «посмотри темп»`,
    ]);

    arrive(A, 3, T0 + 60 * MIN);
    await sweep(T0 + 60 * MIN);
    count(A, 3, T0 + 72 * MIN);
    await sweep(T0 + 72 * MIN);
    await sweep(T0 + 73 * MIN);
    expect(out.slice(1)).toEqual([
      `form-accepted-${A} | Принял 3 ролика. Разбор будет примерно через 15 минут, пришлю сюда.`,
      `form-ready-${A}-3 | Ролики готовы: партия ${A}`,
    ]);
  });

  it('stays silent while no clip has come', async () => {
    open(A, 3);
    await sweep(T0 + 24 * 60 * MIN);
    expect(out).toEqual([]);
  });
});

describe('the host was restarted', () => {
  it('queues a clip that was written but not queued', async () => {
    open(A, 1);
    const d = land(A, 1, T0);
    await sweep(T0 + MIN);
    expect(queuedDirs()).toEqual([d]);
    expect(out).toEqual([`form-accepted-${A} | Принял 1 ролик. Разбор будет примерно через 15 минут, пришлю сюда.`]);
  });

  it('does not queue a counted clip again', async () => {
    open(A, 2);
    arrive(A, 1, T0);
    count(A, 1, T0 + MIN);
    await sweep(T0 + 2 * MIN);
    expect(queuedDirs()).toEqual([]);
  });

  it('sends under the same id what went out but was not noted', async () => {
    open(A, 1);
    arrive(A, 1, T0);
    count(A, 1, T0 + MIN);
    const died = vi.fn<FormChat['tellTrainer']>().mockRejectedValue(new Error('the host dies here'));
    await sweepFormBatches({ ...chat, tellTrainer: died }, T0 + MIN);
    await sweep(T0 + 2 * MIN);
    expect(died.mock.calls[0][1]).toBe(`form-ready-${A}-1`);
    expect(out).toEqual([`form-ready-${A}-1 | Ролики готовы: партия ${A}`]);
  });

  it('tries again while the chat is not up', async () => {
    open(A, 1);
    arrive(A, 1, T0);
    await sweepFormBatches({ ...chat, sendLine: async () => false }, T0);
    expect(out).toEqual([]);
    await sweep(T0 + MIN);
    expect(out).toHaveLength(1);
  });
});

it('two sweeps at once send each message once', async () => {
  open(A, 1);
  arrive(A, 1, T0);
  count(A, 1, T0 + MIN);
  const slow: FormChat = {
    ...chat,
    tellTrainer: async (_b, id) => {
      await new Promise((r) => setTimeout(r, 20));
      out.push(id);
      return true;
    },
  };
  await Promise.all([sweepFormBatches(slow, T0 + MIN), sweepFormBatches(slow, T0 + MIN)]);
  expect(out).toEqual([`form-ready-${A}-1`]);
});

it('a batch that fails does not stop the next one', async () => {
  for (const b of [A, B]) {
    open(b, 1);
    arrive(b, 1, T0);
  }
  const line: FormChat['sendLine'] = async (b, id) => {
    if (b.batch === A) throw new Error('x');
    out.push(id);
    return true;
  };
  await sweepFormBatches({ ...chat, sendLine: line }, T0);
  expect(out).toEqual([`form-accepted-${B}`]);
});

describe('the counting stands still', () => {
  it('one line a batch when the service is off, and the review still comes', async () => {
    open(A, 2);
    arrive(A, 1, T0);
    arrive(A, 2, T0);
    await sweep(T0);
    await sweep(T0 + QUIET_MS - 1);
    expect(out).toHaveLength(1); // «Принял …»
    await sweep(T0 + QUIET_MS);
    await sweep(T0 + 5 * QUIET_MS);
    expect(out.slice(1)).toEqual([`form-stuck-${A} | ${STUCK_LINE}`]);
    count(A, 1, T0 + 6 * QUIET_MS);
    count(A, 2, T0 + 6 * QUIET_MS);
    await sweep(T0 + 6 * QUIET_MS);
    expect(out[2]).toContain('Ролики готовы');
  });

  it('is not said at once about a clip that was queued again by hand', async () => {
    open(A, 3);
    arrive(A, 1, T0);
    count(A, 1, T0 + MIN);
    queue(A, 1, T0 + 90 * MIN);
    fs.writeFileSync(path.join(clipDir('p1', A, 1), 'status.json'), '{"state":"queued"}');
    fs.utimesSync(path.join(clipDir('p1', A, 1), 'status.json'), (T0 + MIN) / 1000, (T0 + MIN) / 1000);
    await sweep(T0 + 91 * MIN);
    expect(out).toEqual([]);
    await sweep(T0 + 90 * MIN + QUIET_MS);
    expect(out).toEqual([`form-stuck-${A} | ${STUCK_LINE}`]);
  });

  it('is said although the service drops a queue file and the host queues the clip again', async () => {
    for (const b of [A, B]) {
      open(b, 1);
      arrive(b, 1, T0);
    }
    const dropped = path.join(dir.data, 'form-queue', `p1-${A}-1.json`);
    const stuck = (): string[] => out.filter((m) => m.startsWith('form-stuck'));
    for (let m = 0; m <= 45; m++) {
      await sweep(T0 + m * MIN);
      fs.rmSync(dropped, { force: true });
      if (m === 29) expect(stuck()).toEqual([]);
    }
    expect(stuck()).toEqual([`form-stuck-${A} | ${STUCK_LINE}`, `form-stuck-${B} | ${STUCK_LINE}`]);
  });

  it('says it again later when the line did not go out', async () => {
    open(A, 2);
    arrive(A, 1, T0);
    await sweepFormBatches({ ...chat, sendLine: async () => false }, T0 + QUIET_MS);
    await sweep(T0 + QUIET_MS + MIN);
    expect(out).toEqual([`form-stuck-${A} | ${STUCK_LINE}`]);
  });

  it('is not said while frames are being written', async () => {
    open(A, 1);
    arrive(A, 1, T0);
    await sweep(T0);
    count(A, 1, T0 + MIN, 'running');
    const frames = path.join(clipDir('p1', A, 1), 'frames');
    fs.mkdirSync(frames);
    fs.utimesSync(frames, (T0 + 40 * MIN) / 1000, (T0 + 40 * MIN) / 1000);
    await sweep(T0 + 41 * MIN);
    expect(out).toHaveLength(1);
  });

  it('is not said while the service works on another batch', async () => {
    open(A, 1);
    arrive(A, 1, T0);
    open(B, 1);
    arrive(B, 1, T0);
    count(A, 1, T0 + 40 * MIN, 'running');
    await sweep(T0 + 41 * MIN);
    expect(out.filter((m) => m.startsWith('form-stuck'))).toEqual([]);
  });
});
