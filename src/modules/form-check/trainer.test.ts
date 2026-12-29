// The real way into the chat: access rows, session and its inbound.db. Only the container and the app's adapter are stubs.
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => ({ data: `/tmp/nanoclaw-test-form-trainer-${process.pid}` }));
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<object>('../../config.js')),
  DATA_DIR: dir.data,
}));
const wakeContainer = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../container-runner.js', async () => ({
  ...(await vi.importActual<object>('../../container-runner.js')),
  wakeContainer,
}));

import { adapterRouteToAgent } from '../../adapter-route.js';
import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../db/index.js';
import { getDb } from '../../db/connection.js';
import { findSessionForAgent } from '../../db/sessions.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { inboundDbPath } from '../../session-manager.js';
import '../permissions/index.js'; // the real access gate
import { addMember } from '../permissions/db/agent-group-members.js';
import { upsertUser } from '../permissions/db/users.js';
import type { FormBatch } from './batches.js';
import { hasTrainer, sendLine, tellTrainer } from './trainer.js';

// The real way, watched: one test makes it fail.
vi.mock('../../adapter-route.js', async () => {
  const actual = await vi.importActual<typeof import('../../adapter-route.js')>('../../adapter-route.js');
  return { adapterRouteToAgent: vi.fn(actual.adapterRouteToAgent) };
});

const now = '2026-12-29T04:00:00.000Z';
const P1 = 'ios-app-v2:p1';
const P2 = 'ios-app-v2:p2';
const batch = { person_key: 'p1', batch: '2026-12-29-101500', platform_id: P1 } as FormBatch;

const deliver = vi.fn<ChannelDeliveryAdapter['deliver']>();

beforeEach(() => {
  fs.rmSync(dir.data, { recursive: true, force: true });
  runMigrations(initTestDb());
  wakeContainer.mockClear();
  deliver.mockReset().mockImplementation(async (_c, _p, _t, _k, content) => JSON.parse(content).id);
  createAgentGroup({ id: 'ag-1', name: 'Trainer', folder: 'payne', agent_provider: null, created_at: now });
  for (const pid of [P1, P2]) {
    createMessagingGroup({
      id: `mg-${pid}`,
      channel_type: 'ios-app-v2',
      platform_id: pid,
      name: null,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
      denied_at: null,
    });
    upsertUser({ id: pid, kind: 'human', display_name: null, person_key: pid.slice(-2), created_at: now });
  }
  addMember({ user_id: P1, agent_group_id: 'ag-1', added_by: null, added_at: now });
});
afterEach(() => {
  closeDb();
  fs.rmSync(dir.data, { recursive: true, force: true });
});

function inbound(): { id: string; content: string; trigger: number }[] {
  const session = findSessionForAgent('ag-1', `mg-${P1}`, null)!;
  const db = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
  try {
    return db.prepare('SELECT id, content, trigger FROM messages_in').all() as ReturnType<typeof inbound>;
  } finally {
    db.close();
  }
}

it('a member has a trainer, others and unknown devices have none', () => {
  expect(hasTrainer(P1)).toBe(true);
  expect(hasTrainer(P2)).toBe(false);
  expect(hasTrainer('ios-app-v2:nobody')).toBe(false);
});

it('anyone has a trainer on a public channel', () => {
  getDb().prepare("UPDATE messaging_groups SET unknown_sender_policy = 'public' WHERE platform_id = ?").run(P2);
  expect(hasTrainer(P2)).toBe(true);
});

describe('sendLine', () => {
  it('goes to the app under its fixed id, as a message of the trainer', async () => {
    setDeliveryAdapter({ deliver });
    expect(await sendLine(batch, 'form-accepted-x', 'Принял 1 ролик.')).toBe(true);
    expect(deliver).toHaveBeenCalledWith(
      'ios-app-v2',
      P1,
      null,
      'chat',
      '{"id":"form-accepted-x","text":"Принял 1 ролик."}',
      undefined,
      'ag-1',
    );
  });

  it('did not go out when the app channel is not up', async () => {
    deliver.mockResolvedValue(undefined);
    setDeliveryAdapter({ deliver });
    expect(await sendLine(batch, 'form-accepted-x', 'x')).toBe(false);
  });
});

describe('tellTrainer', () => {
  it('writes one row into his chat session, not from the owner, and wakes him', async () => {
    setDeliveryAdapter({ deliver });
    expect(await tellTrainer(batch, 'form-ready-x-1', 'Ролики готовы: партия x')).toBe(true);
    const rows = inbound();
    expect(rows).toMatchObject([{ id: 'form-ready-x-1', trigger: 1 }]);
    expect(JSON.parse(rows[0].content)).toEqual({ text: 'Ролики готовы: партия x', sender: 'system', senderId: P1 });
    expect(findSessionForAgent('ag-1', `mg-${P1}`, null)?.owner_key).toBe('p1');
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect(deliver).not.toHaveBeenCalled(); // the app hears nothing of it
  });

  it('counts a message that is there already as sent, and writes no second one', async () => {
    await tellTrainer(batch, 'form-ready-x-1', 'a');
    expect(await tellTrainer(batch, 'form-ready-x-1', 'a')).toBe(true);
    expect(inbound()).toHaveLength(1);
  });

  it('takes no other fault for sent', async () => {
    const full = Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' });
    vi.mocked(adapterRouteToAgent).mockRejectedValueOnce(full);
    await expect(tellTrainer(batch, 'form-ready-x-1', 'a')).rejects.toBe(full);
  });

  it('is not sent for a person without access', async () => {
    expect(await tellTrainer({ ...batch, platform_id: P2 }, 'form-ready-x-1', 'a')).toBe(false);
  });
});
