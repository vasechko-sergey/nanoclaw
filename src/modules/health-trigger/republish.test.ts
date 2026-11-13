import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const wakeContainer = vi.fn<(...args: unknown[]) => Promise<void>>();
const findActiveHeadlessSession = vi.fn<(...args: unknown[]) => unknown>();
let inbound: Database.Database;

vi.mock('../../container-runner.js', () => ({
  wakeContainer: (...args: unknown[]) => wakeContainer(...args),
}));
vi.mock('../../db/sessions.js', () => ({
  findActiveHeadlessSession: (...args: unknown[]) => findActiveHeadlessSession(...args),
}));
vi.mock('../../config.js', () => ({ OWNER_PERSON_KEY: 'owner' }));
// The real inbound DB opener needs the session tree on disk; the test hands the
// module one in-memory messages_in instead and keeps it open across calls.
vi.mock('../../session-manager.js', () => ({
  openInboundDb: () => new Proxy(inbound, { get: (t, k) => (k === 'close' ? () => {} : Reflect.get(t, k, t)) }),
}));

const { readCardDates, nightArrivedAfterCard, republishOnNight } = await import('./republish.js');

const PUBLISH = JSON.stringify({
  prompt: 'Load the `publish` skill',
  script: 'bun /workspace/agent/scripts/publish.js',
});

function freshInbound(withSeries = true): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE messages_in (
    id TEXT PRIMARY KEY, seq INTEGER UNIQUE, kind TEXT, timestamp TEXT, status TEXT, tries INTEGER DEFAULT 0,
    process_after TEXT, recurrence TEXT, platform_id TEXT, channel_type TEXT, thread_id TEXT, content TEXT, series_id TEXT,
    trigger INTEGER DEFAULT 1, on_wake INTEGER DEFAULT 0)`);
  if (withSeries) {
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, content, series_id)
       VALUES ('task-1', 742, 'task', '2026-11-13 00:46:08', 'pending', '2026-11-14T00:45:00.000Z', '45 8 * * *', ?, 'task-publish-greg')`,
    ).run(PUBLISH);
  }
  return db;
}

function memRootWithCard(frontmatter: string): string {
  const root = mkdtempSync(join(tmpdir(), 'greg-mem-'));
  mkdirSync(join(root, 'memories'));
  writeFileSync(join(root, 'memories', 'public.md'), `---\n${frontmatter}\nsummary: x\n---\nbody\n`);
  return root;
}

const NIGHT = [
  { date: '2026-11-12', sleepHours: 6.3 },
  { date: '2026-11-13', sleepHours: 6.2 },
];
const SESSION = { id: 'sess-greg-headless', agent_group_id: 'greg' };

describe('readCardDates', () => {
  it('reads updated and night from the frontmatter only', () => {
    expect(readCardDates('---\nupdated: 2026-11-13\nnight: 2026-11-12\nsummary: a\n---\nnight: 1999-01-01\n')).toEqual({
      updated: '2026-11-13',
      night: '2026-11-12',
    });
    expect(readCardDates('---\nupdated: 2026-11-13\nsummary: a\n---\n')).toEqual({
      updated: '2026-11-13',
      night: null,
    });
    expect(readCardDates('no frontmatter')).toEqual({ updated: null, night: null });
  });
});

describe('nightArrivedAfterCard', () => {
  it('2026-11-13: card on the 12th night, the 13th night now in health.db → rebuild the 13th', () => {
    expect(nightArrivedAfterCard({ updated: '2026-11-13', night: '2026-11-12' }, NIGHT)).toBe('2026-11-13');
  });

  it('a card already standing on its own night is left alone', () => {
    expect(nightArrivedAfterCard({ updated: '2026-11-13', night: '2026-11-13' }, NIGHT)).toBeNull();
  });

  it('no night for the card day yet — nothing to rebuild with', () => {
    expect(
      nightArrivedAfterCard({ updated: '2026-11-13', night: '2026-11-12' }, [{ date: '2026-11-13', sleepHours: null }]),
    ).toBeNull();
    expect(nightArrivedAfterCard({ updated: '2026-11-13', night: '2026-11-12' }, [NIGHT[0]])).toBeNull();
  });

  it('a card without the field counts as built without the night', () => {
    expect(nightArrivedAfterCard({ updated: '2026-11-13', night: null }, NIGHT)).toBe('2026-11-13');
  });
});

describe('republishOnNight', () => {
  beforeEach(() => {
    wakeContainer.mockReset().mockResolvedValue(undefined);
    findActiveHeadlessSession.mockReset();
  });

  const run = (memRoot: string) =>
    republishOnNight({
      agentGroupId: 'greg',
      ownerKey: 'owner',
      memRoot,
      rows: NIGHT,
      now: new Date('2026-11-13T01:00:30Z'),
    });

  it("queues the publish series' own content once, into the owner's headless session, and wakes it", async () => {
    inbound = freshInbound();
    // The owner's headless session is stored with owner_key NULL.
    findActiveHeadlessSession.mockImplementation((_g, key) => (key === null ? SESSION : undefined));
    const mem = memRootWithCard('updated: 2026-11-13\nnight: 2026-11-12');

    await run(mem);
    await run(mem); // the next upload, minutes later

    const tasks = inbound
      .prepare("SELECT id, content, process_after, recurrence FROM messages_in WHERE id LIKE 'task-republish-%'")
      .all() as { id: string; content: string; process_after: string; recurrence: string | null }[];
    expect(tasks).toEqual([
      {
        id: 'task-republish-greg-2026-11-13',
        content: PUBLISH,
        process_after: '2026-11-13T01:00:30.000Z',
        recurrence: null,
      },
    ]);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect(wakeContainer).toHaveBeenCalledWith(SESSION);
  });

  it('does nothing when the card already stands on its night', async () => {
    inbound = freshInbound();
    findActiveHeadlessSession.mockReturnValue(SESSION);
    await run(memRootWithCard('updated: 2026-11-13\nnight: 2026-11-13'));
    expect(inbound.prepare("SELECT count(*) n FROM messages_in WHERE id LIKE 'task-republish-%'").get()).toEqual({
      n: 0,
    });
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('a session with no publish series has no card to rebuild', async () => {
    inbound = freshInbound(false);
    findActiveHeadlessSession.mockReturnValue(SESSION);
    await run(memRootWithCard('updated: 2026-11-13\nnight: 2026-11-12'));
    expect(inbound.prepare('SELECT count(*) n FROM messages_in').get()).toEqual({ n: 0 });
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('no card, no session, or no agent group configured — no-op', async () => {
    inbound = freshInbound();
    findActiveHeadlessSession.mockReturnValue(undefined);
    await run(memRootWithCard('updated: 2026-11-13\nnight: 2026-11-12'));
    await run(mkdtempSync(join(tmpdir(), 'greg-mem-')));
    await republishOnNight({ agentGroupId: undefined, ownerKey: 'owner', memRoot: '/nope', rows: NIGHT });
    expect(wakeContainer).not.toHaveBeenCalled();
  });
});
