// /ios/form/* over a real socket: the whole handler on a stub server, clips in
// a data folder of the test's own. The bytes are made up, never a real clip.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => ({ data: `/tmp/nanoclaw-test-form-routes-${process.pid}` }));
vi.mock('../../../config.js', async () => ({
  ...(await vi.importActual<object>('../../../config.js')),
  DATA_DIR: dir.data,
}));

import { closeDb, initTestDb, runMigrations } from '../../../db/index.js';
import { getBatch } from '../../../modules/form-check/batches.js';
import { clipDir, queuedDirs } from '../../../modules/form-check/clips.js';
import { MAX_CLIP_BYTES, MIN_FREE_BYTES } from '../../../modules/form-check/receive.js';
import { createFormRoutes } from './form-routes.js';
import type { HealthRequestsStore } from './health-requests-store.js';
import { createIosHttpHandler } from './http-handler.js';

const BATCH = '2026-12-29-101500';
const BYTES = Buffer.alloc(300_000, 'made-up bytes');
const SHA = createHash('sha256').update(BYTES).digest('hex');
const PEOPLE: Record<string, { platform_id: string; person_key: string }> = {
  'tok-p1': { platform_id: 'ios-app-v2:p1', person_key: 'p1' },
  'tok-p2': { platform_id: 'ios-app-v2:p2', person_key: 'p2' },
  'tok-p3': { platform_id: 'ios-app-v2:p3', person_key: 'p3' }, // has no trainer
};

let server: http.Server;
let free: number;
const onStored = vi.fn();
const logWarn = vi.fn();

beforeEach(async () => {
  fs.rmSync(dir.data, { recursive: true, force: true });
  runMigrations(initTestDb());
  free = MIN_FREE_BYTES * 2;
  onStored.mockClear();
  logWarn.mockClear();
  server = http.createServer(
    createIosHttpHandler({
      resolveToken: (raw) => PEOPLE[raw] ?? null,
      healthRequestsStore: {} as unknown as HealthRequestsStore,
      healthAgentFolder: 'greg',
      getChannelSetup: () => null,
      listPending: () => [],
      defaultAgentSlug: 'jarvis',
      routeReply: () => {},
      formRoutes: createFormRoutes({
        hasTrainer: (pid) => pid !== 'ios-app-v2:p3',
        onStored,
        freeBytes: async () => free,
        logWarn,
      }),
      log: () => {},
      logWarn: () => {},
    }),
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  closeDb();
  fs.rmSync(dir.data, { recursive: true, force: true });
});

function request(method: string, url: string, token: string, headers: http.OutgoingHttpHeaders = {}) {
  const { port } = server.address() as AddressInfo;
  return http.request({
    method,
    host: '127.0.0.1',
    port,
    path: url,
    headers: { Authorization: `Bearer ${token}`, ...headers },
  });
}

function call(
  method: string,
  url: string,
  token: string,
  body?: Buffer | string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request(method, url, token, headers);
    req.on('error', reject);
    req.on('response', (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (raw += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw) }));
    });
    req.end(body);
  });
}

const open = (token = 'tok-p1', body: object = { batch: BATCH, of: 3, text: 'темп' }) =>
  call('POST', '/ios/form/batch', token, JSON.stringify(body));
const clipUrl = (over: Record<string, string> = {}): string =>
  `/ios/form/clip?${new URLSearchParams({
    batch: BATCH,
    n: '1',
    shot_at: '2026-12-29T03:03:31Z',
    duration: '31.7',
    sha256: SHA,
    ...over,
  })}`;
const send = (token = 'tok-p1', over: Record<string, string> = {}, bytes = BYTES) =>
  call('POST', clipUrl(over), token, bytes, { 'Content-Type': 'video/mp4' });
const files = (): string[] =>
  fs.existsSync(dir.data)
    ? (fs.readdirSync(dir.data, { recursive: true }) as string[]).filter((f) =>
        fs.statSync(path.join(dir.data, f)).isFile(),
      )
    : [];

describe('who may', () => {
  it('401 on a wrong token, also under a big body, and nothing is written', async () => {
    expect(await open('nobody')).toEqual({ status: 401, json: { error: 'unauthorized' } });
    expect((await send('nobody', {}, Buffer.alloc(5_000_000))).status).toBe(401);
    expect(files()).toEqual([]);
  });

  it('403 without a trainer', async () => {
    expect(await open('tok-p3')).toEqual({ status: 403, json: { error: 'no_trainer' } });
  });

  it('another person sees no batch and cannot add to it', async () => {
    await open('tok-p1');
    await send('tok-p1');
    expect(await call('GET', `/ios/form/batch?batch=${BATCH}`, 'tok-p2')).toEqual({
      status: 404,
      json: { error: 'unknown_batch' },
    });
    expect((await send('tok-p2', { n: '2' })).status).toBe(404);
    expect(fs.existsSync(path.join(dir.data, 'user-memory', 'p2'))).toBe(false);
    expect(fs.existsSync(clipDir('p1', BATCH, 2))).toBe(false);
  });
});

describe('POST /ios/form/batch', () => {
  it('opens once: the second time gives the same answer', async () => {
    expect(await open()).toEqual({ status: 200, json: { ok: true, of: 3, have: [] } });
    await send();
    expect(await open('tok-p1', { batch: BATCH, of: 9, text: 'другое' })).toEqual({
      status: 200,
      json: { ok: true, of: 3, have: [1] },
    });
    expect(getBatch('p1', BATCH)).toMatchObject({ platform_id: 'ios-app-v2:p1', of_count: 3, text: 'темп' });
  });

  it('leaves no folder behind before a clip is there', async () => {
    await open();
    expect(files()).toEqual([]);
  });

  it('400 on anything out of the contract', async () => {
    for (const bad of [
      { batch: '../../greg', of: 3, text: '' },
      { batch: `${BATCH}/..`, of: 3, text: '' },
      { batch: BATCH, of: 0, text: '' },
      { batch: BATCH, of: 16, text: '' },
      { batch: BATCH, of: '3', text: '' },
      { batch: BATCH, of: 3, text: 'x'.repeat(4001) },
      { batch: BATCH, of: 3, text: 5 },
    ]) {
      expect(await open('tok-p1', bad)).toEqual({ status: 400, json: { error: 'bad_request' } });
    }
    expect((await call('POST', '/ios/form/batch', 'tok-p1', 'not json')).status).toBe(400);
    expect((await call('POST', '/ios/form/batch', 'tok-p1', 'null')).status).toBe(400);
  });
});

describe('POST /ios/form/clip', () => {
  it('stores and queues a clip, and tells the host', async () => {
    await open();
    expect(await send('tok-p1', { n: '2' })).toEqual({ status: 200, json: { ok: true, of: 3, have: [2] } });
    const d = clipDir('p1', BATCH, 2);
    expect(fs.readFileSync(path.join(d, 'clip.mp4')).equals(BYTES)).toBe(true);
    expect(fs.readFileSync(path.join(d, 'meta.json'), 'utf8')).toBe(
      '{"shot_at":"2026-12-29T03:03:31Z","duration":31.7}',
    );
    expect(queuedDirs()).toEqual([d]);
    expect(onStored).toHaveBeenCalledTimes(1);
  });

  it('the same clip again: 200, nothing doubled', async () => {
    await open();
    await send();
    const before = files().sort();
    expect(await send()).toEqual({ status: 200, json: { ok: true, of: 3, have: [1] } });
    expect(files().sort()).toEqual(before);
  });

  it('404 for a batch that was not opened', async () => {
    expect(await send()).toEqual({ status: 404, json: { error: 'unknown_batch' } });
  });

  it('400 on `..` and other bad parameters, and nothing is written', async () => {
    await open();
    const bads: Record<string, string>[] = [
      { batch: '..' },
      { batch: '../../greg/form' },
      { n: '..' },
      { n: '../2' },
      { n: '0' },
      { n: '4' }, // more than `of`
      { shot_at: 'yesterday' },
      { shot_at: '2026-13-45T03:03:31Z' },
      { duration: '0' },
      { duration: '300.1' },
      { duration: 'NaN' },
      { sha256: 'abc' },
    ];
    for (const bad of bads) {
      expect(await send('tok-p1', bad)).toEqual({ status: 400, json: { error: 'bad_request' } });
    }
    expect(files()).toEqual([]);
  });

  it('takes a clip of five minutes', async () => {
    await open();
    expect((await send('tok-p1', { duration: '300' })).status).toBe(200);
  });

  it('422 when the checksum differs, and the next try goes through', async () => {
    await open();
    expect(await send('tok-p1', { sha256: '0'.repeat(64) })).toEqual({ status: 422, json: { error: 'checksum' } });
    expect(files()).toEqual([]);
    expect((await send()).status).toBe(200);
  });

  it('413 over 40 MB, by its length and without one', async () => {
    await open();
    const big = Buffer.alloc(MAX_CLIP_BYTES + 1);
    expect(await send('tok-p1', {}, big)).toEqual({ status: 413, json: { error: 'too_big' } });
    const chunked = await call('POST', clipUrl(), 'tok-p1', big, { 'Transfer-Encoding': 'chunked' });
    expect(chunked).toEqual({ status: 413, json: { error: 'too_big' } });
    expect(files()).toEqual([]);
  });

  it('lets the rest of a refused body run out, so the connection stays usable', async () => {
    await open();
    const socket = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
    let answers = '';
    socket.setEncoding('utf8').on('data', (d) => (answers += d));
    const head = 'HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer tok-p1\r\n';
    const mb = Buffer.alloc(1024 * 1024);
    socket.write(`POST ${clipUrl()} ${head}Transfer-Encoding: chunked\r\n\r\n`);
    for (let i = 0; i < 60; i++) {
      socket.write('100000\r\n');
      socket.write(mb);
      socket.write('\r\n');
    }
    socket.write(`0\r\n\r\nGET /ios/form/batch?batch=${BATCH} ${head}\r\n`);
    await vi.waitFor(() => expect(answers.match(/HTTP\/1\.1 \d+/g)).toEqual(['HTTP/1.1 413', 'HTTP/1.1 200']), {
      timeout: 4000,
    });
    socket.destroy();
  });

  it('507 when the disk is nearly full', async () => {
    await open();
    free = MIN_FREE_BYTES;
    expect(await send()).toEqual({ status: 507, json: { error: 'no_space' } });
    expect(files()).toEqual([]);
  });

  it('a cut upload leaves nothing, and the next try goes through', async () => {
    await open();
    const req = request('POST', clipUrl(), 'tok-p1', { 'Content-Length': BYTES.length });
    req.on('error', () => {});
    req.write(BYTES.subarray(0, 100_000));
    const parts = path.join(dir.data, 'form-parts');
    await vi.waitFor(() => expect(fs.readdirSync(parts)).toHaveLength(1));
    req.destroy();
    await vi.waitFor(() => expect(fs.readdirSync(parts)).toHaveLength(0));
    expect(files()).toEqual([]);
    expect(onStored).not.toHaveBeenCalled();
    expect(await send()).toEqual({ status: 200, json: { ok: true, of: 3, have: [1] } });
  });
});

/**
 * As nginx may ask: `Connection: close`, the whole body first, only then a look
 * at the answer. Resolves with the status, or 0 when the answer was lost.
 */
function sendThenRead(url: string, token: string, body: Buffer): Promise<number> {
  return new Promise((resolve) => {
    const socket = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
    let answer = '';
    socket.pause();
    socket.on('error', () => {});
    socket.on('data', (d) => (answer += d.toString('latin1')));
    socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(answer)?.[1] ?? 0)));
    socket.write(
      `POST ${url} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n` +
        `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
    );
    socket.write(body, () => setTimeout(() => socket.resume(), 100));
  });
}

describe('an answer given before the body has run out', () => {
  const big = Buffer.alloc(8 * 1024 * 1024);

  it('200 for a clip that is there', async () => {
    await open();
    await send();
    expect(await sendThenRead(clipUrl(), 'tok-p1', big)).toBe(200);
  });

  it('401', async () => {
    expect(await sendThenRead(clipUrl(), 'nobody', big)).toBe(401);
  });

  it('404', async () => {
    expect(await sendThenRead(clipUrl(), 'tok-p1', big)).toBe(404);
  });

  it('413', async () => {
    await open();
    expect(await sendThenRead(clipUrl(), 'tok-p1', Buffer.alloc(MAX_CLIP_BYTES + 1))).toBe(413);
  });

  it('leaves nothing hanging when the client breaks off meanwhile', async () => {
    const req = request('POST', clipUrl(), 'tok-p1', { 'Content-Length': BYTES.length });
    req.on('error', () => {});
    req.write(BYTES.subarray(0, 1000));
    await vi.waitFor(() => expect(logWarn).toHaveBeenCalled()); // refused, the body is still coming
    req.destroy();
    const connections = (): Promise<number> => new Promise((r) => server.getConnections((_e, n) => r(n)));
    await vi.waitFor(async () => expect(await connections()).toBe(0));
  });
});

describe('what goes wrong', () => {
  it('400 on an empty body', async () => {
    await open();
    const empty = createHash('sha256').digest('hex');
    expect(await send('tok-p1', { sha256: empty }, Buffer.alloc(0))).toEqual({
      status: 400,
      json: { error: 'bad_request' },
    });
    expect(files()).toEqual([]);
  });

  it('logs a cut upload as cut, not as a fault of the host', async () => {
    await open();
    const req = request('POST', clipUrl(), 'tok-p1', { 'Content-Length': BYTES.length });
    req.on('error', () => {});
    req.write(BYTES.subarray(0, 100_000));
    const parts = path.join(dir.data, 'form-parts');
    await vi.waitFor(() => expect(fs.readdirSync(parts)).toHaveLength(1));
    req.destroy();
    await vi.waitFor(() => expect(logWarn).toHaveBeenCalled());
    expect(logWarn.mock.calls).toEqual([['form clip refused', { word: 'cut', batch: BATCH, n: 1 }]]);
  });
});

describe('GET /ios/form/batch', () => {
  it('says what is here, 404 for what is not', async () => {
    await open();
    await send('tok-p1', { n: '3' });
    await send('tok-p1', { n: '1' });
    expect(await call('GET', `/ios/form/batch?batch=${BATCH}`, 'tok-p1')).toEqual({
      status: 200,
      json: { ok: true, of: 3, have: [1, 3] },
    });
    expect((await call('GET', '/ios/form/batch?batch=2026-01-01-000000', 'tok-p1')).status).toBe(404);
    expect((await call('GET', '/ios/form/batch?batch=..', 'tok-p1')).status).toBe(400);
    expect((await call('GET', '/ios/form/nothing', 'tok-p1')).status).toBe(404);
  });
});
