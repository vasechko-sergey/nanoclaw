// The path of a batch through the host as it runs: the real adapter with its
// token table, transport.db and HTTP server, the real session. Stubs: the
// container, and the counting service, whose part the test plays on the disk.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { dir, env } = vi.hoisted(() => ({
  dir: { data: `/tmp/nanoclaw-test-form-e2e-${process.pid}` },
  env: {} as Record<string, string>,
}));
vi.mock('../../../config.js', async () => ({
  ...(await vi.importActual<object>('../../../config.js')),
  DATA_DIR: dir.data,
  OWNER_PERSON_KEY: 'p1',
}));
vi.mock('../../../env.js', () => ({
  readEnvFile: (keys: string[]) => Object.fromEntries(keys.filter((k) => env[k]).map((k) => [k, env[k]])),
}));
vi.mock('../../../container-runner.js', async () => ({
  ...(await vi.importActual<object>('../../../container-runner.js')),
  wakeContainer: vi.fn(async () => true),
}));

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../../db/index.js';
import { findSessionForAgent } from '../../../db/sessions.js';
import { setDeliveryAdapter } from '../../../delivery.js';
import { clipDir, queuedDirs } from '../../../modules/form-check/clips.js';
import { sweepFormBatches } from '../../../modules/form-check/sweep.js';
import '../../../modules/permissions/index.js';
import { addMember } from '../../../modules/permissions/db/agent-group-members.js';
import { upsertUser } from '../../../modules/permissions/db/users.js';
import { inboundDbPath } from '../../../session-manager.js';
import type { ChannelAdapter, ChannelSetup } from '../../adapter.js';
import { createV2Adapter } from './index.js';
import { openTransportDb } from './transport-db.js';

const now = '2026-12-29T04:00:00.000Z';
const DEVICE = 'ios-app-v2:default'; // the owner's, seeded by the adapter for IOS_APP_TOKEN
const BATCH = '2026-12-29-101500';
let adapter: ChannelAdapter;

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

beforeEach(async () => {
  fs.rmSync(dir.data, { recursive: true, force: true });
  fs.mkdirSync(dir.data, { recursive: true });
  env.IOS_APP_TOKEN = 'tok-e2e';
  env.IOS_APP_V2_PORT = String(await freePort());
  env.IOS_APP_V2_DB_PATH = path.join(dir.data, 'transport.db');
  runMigrations(initTestDb());
  createAgentGroup({ id: 'ag-1', name: 'Trainer', folder: 'payne', agent_provider: null, created_at: now });
  createMessagingGroup({
    id: 'mg-1',
    channel_type: 'ios-app-v2',
    platform_id: DEVICE,
    name: null,
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now,
    denied_at: null,
  });
  upsertUser({ id: DEVICE, kind: 'ios-app-v2', display_name: null, person_key: 'p1', created_at: now });
  addMember({ user_id: DEVICE, agent_group_id: 'ag-1', added_by: null, added_at: now });

  const half = path.join(dir.data, 'form-parts', 'half');
  fs.mkdirSync(path.dirname(half));
  fs.writeFileSync(half, 'left by the last run');

  const createServer = vi.spyOn(http, 'createServer');
  adapter = createV2Adapter()!;
  await adapter.setup({} as ChannelSetup);
  // Node's own limit for a whole request is five minutes, too short for 40 MB on a gym's network.
  expect(createServer.mock.results[0].value.requestTimeout).toBe(30 * 60_000);
  createServer.mockRestore();
  setDeliveryAdapter({
    deliver: (_channel, platformId, threadId, kind, content, files, agentGroupId) =>
      adapter.deliver(platformId, threadId, { kind, content: JSON.parse(content), files, agentGroupId }),
  });
  const transport = openTransportDb(env.IOS_APP_V2_DB_PATH);
  transport.upsertDevice(DEVICE, {});
  transport.raw.close();
});
afterEach(async () => {
  await adapter.teardown();
  closeDb();
  fs.rmSync(dir.data, { recursive: true, force: true });
});

function post(url: string, body: Buffer | string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method: 'POST',
        host: '127.0.0.1',
        port: env.IOS_APP_V2_PORT,
        path: url,
        headers: { Authorization: 'Bearer tok-e2e' },
      },
      (res) => res.resume().on('end', () => resolve(res.statusCode ?? 0)),
    );
    req.on('error', reject);
    req.end(body);
  });
}
function postClip(n: number): Promise<number> {
  const bytes = Buffer.alloc(100_000, `made-up bytes ${n}`);
  const q = new URLSearchParams({
    batch: BATCH,
    n: String(n),
    shot_at: '2026-12-29T03:03:31Z',
    duration: '31.7',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  return post(`/ios/form/clip?${q}`, bytes);
}
/** What waits for the phone. It is offline the whole time. */
function forPhone(): { id: string; type: string; text: string; agent_id: string }[] {
  const db = new Database(env.IOS_APP_V2_DB_PATH, { readonly: true });
  try {
    const rows = db.prepare('SELECT id, type, payload_json FROM outbound_queue ORDER BY seq').all() as {
      id: string;
      type: string;
      payload_json: string;
    }[];
    return rows.map(({ id, type, payload_json }) => ({ id, type, ...JSON.parse(payload_json) }));
  } finally {
    db.close();
  }
}

it('takes a batch, answers the owner, wakes the trainer', async () => {
  expect(fs.existsSync(path.join(dir.data, 'form-parts'))).toBe(false); // the half clip is gone

  expect(await post('/ios/form/batch', JSON.stringify({ batch: BATCH, of: 2, text: 'посмотри темп' }))).toBe(200);
  expect(await postClip(1)).toBe(200);
  expect(await postClip(2)).toBe(200);
  // The last upload itself brings the line, nobody waits for the next minute.
  await vi.waitFor(() => expect(forPhone()).toHaveLength(1));
  expect(forPhone()).toMatchObject([
    {
      id: `form-accepted-${BATCH}`,
      type: 'message',
      agent_id: 'payne',
      text: 'Принял 2 ролика. Разбор будет примерно через 25 минут, пришлю сюда.',
    },
  ]);

  expect(queuedDirs().sort()).toEqual([clipDir('p1', BATCH, 1), clipDir('p1', BATCH, 2)]);
  for (const n of [1, 2]) fs.writeFileSync(path.join(clipDir('p1', BATCH, n), 'status.json'), '{"state":"done"}');
  fs.rmSync(path.join(dir.data, 'form-queue'), { recursive: true });
  await sweepFormBatches();
  await sweepFormBatches();

  const session = findSessionForAgent('ag-1', 'mg-1', null)!;
  const db = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
  const rows = db.prepare('SELECT id, content FROM messages_in').all() as { id: string; content: string }[];
  db.close();
  expect(rows.map((r) => r.id)).toEqual([`form-ready-${BATCH}-2`]);
  expect(JSON.parse(rows[0].content).text).toBe(
    `Ролики готовы: партия ${BATCH}\nБоец написал вместе с роликами: «посмотри темп»`,
  );
  expect(forPhone()).toHaveLength(1); // the message to the trainer is not shown to the owner
});

it('comes up although a leftover cannot be removed', async () => {
  await adapter.teardown();
  const locked = path.join(dir.data, 'form-parts', 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'half'), 'x');
  fs.chmodSync(locked, 0o500);
  try {
    adapter = createV2Adapter()!;
    await adapter.setup({} as ChannelSetup);
    expect(await post('/ios/form/batch', JSON.stringify({ batch: BATCH, of: 1, text: '' }))).toBe(200);
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

it('shuts down while a clip is coming in', async () => {
  await post('/ios/form/batch', JSON.stringify({ batch: BATCH, of: 1, text: '' }));
  const q = `batch=${BATCH}&n=1&shot_at=2026-12-29T03:03:31Z&duration=1&sha256=${'0'.repeat(64)}`;
  const req = http.request({
    method: 'POST',
    host: '127.0.0.1',
    port: env.IOS_APP_V2_PORT,
    path: `/ios/form/clip?${q}`,
    headers: { Authorization: 'Bearer tok-e2e', 'Content-Length': 1000 },
  });
  const cut = new Promise((resolve) => req.on('error', resolve));
  req.write('half');
  await vi.waitFor(() => expect(fs.readdirSync(path.join(dir.data, 'form-parts'))).toHaveLength(1));
  const t0 = Date.now();
  await adapter.teardown();
  expect(Date.now() - t0).toBeLessThan(1000);
  await cut;
  adapter = createV2Adapter()!; // for afterEach
  await adapter.setup({} as ChannelSetup);
});
