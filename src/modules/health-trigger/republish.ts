/**
 * Rebuild Greg's public card when the night arrives after the card went out.
 *
 * The card is published once a day at a fixed hour (08:45 owner time) and then
 * stands frozen. The night it should stand on reaches the host only when the
 * phone uploads after the watch has handed the night over — and nothing ties
 * that to 08:45. On 2026-11-13 the last upload before the card was at 05:41,
 * before the watch had synced the night; the next came at 09:00, fifteen
 * minutes after the card. The card read «Сон 0ч», readiness 33 red, energy 0,
 * «Лёгкий день» for the whole day; the night was 6.2 h and readiness 62.
 *
 * publish.js writes `night: <date>` into the card's frontmatter — the newest
 * night the card was built on. When that is not the card's own `updated` day
 * and health.db now holds a night for that day, the host queues one run of the
 * publish series' own content (the pre-task script `publish.js`, model-free;
 * the `publish` skill only if the script fails) into Greg's headless session.
 * Once per card day: the task id carries the date.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OWNER_PERSON_KEY } from '../../config.js';
import { wakeContainer } from '../../container-runner.js';
import { findActiveHeadlessSession } from '../../db/sessions.js';
import { log } from '../../log.js';
import { openInboundDb } from '../../session-manager.js';
import { insertTask } from '../scheduling/db.js';

/** `updated` and `night` from the card's frontmatter; null when absent. */
export function readCardDates(text: string): { updated: string | null; night: string | null } {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const get = (key: string) => new RegExp(`^${key}:[ \\t]*(\\S+)[ \\t]*$`, 'm').exec(fm)?.[1] ?? null;
  return { updated: get('updated'), night: get('night') };
}

/**
 * The card day to rebuild, or null. A card without `night` (written before the
 * field existed, or by the model's skill fallback) counts as built without it:
 * at worst that costs one model-free rebuild for the day.
 */
export function nightArrivedAfterCard(
  card: { updated: string | null; night: string | null },
  rows: { date: string; sleepHours?: number | null }[],
): string | null {
  if (!card.updated || card.night === card.updated) return null;
  const day = rows.find((r) => r.date === card.updated);
  return day?.sleepHours != null && day.sleepHours > 0 ? card.updated : null;
}

export interface RepublishArgs {
  /** Greg's agent group id; unset = no-op, as for the sick-day trigger. */
  agentGroupId: string | undefined;
  ownerKey: string;
  /** data/user-memory/<person>/<health agent>: holds memories/public.md. */
  memRoot: string;
  /** health.db rows after this upload. */
  rows: { date: string; sleepHours?: number | null }[];
  now?: Date;
}

export async function republishOnNight({
  agentGroupId,
  ownerKey,
  memRoot,
  rows,
  now = new Date(),
}: RepublishArgs): Promise<void> {
  if (!agentGroupId) return;
  const cardPath = join(memRoot, 'memories', 'public.md');
  if (!existsSync(cardPath)) return;
  const date = nightArrivedAfterCard(readCardDates(readFileSync(cardPath, 'utf8')), rows);
  if (!date) return;

  // The owner's headless session is stored with owner_key NULL — the same
  // fallback sick-day.ts applies when it matches sessions to the uploader.
  const session =
    findActiveHeadlessSession(agentGroupId, ownerKey) ??
    (ownerKey === OWNER_PERSON_KEY ? findActiveHeadlessSession(agentGroupId, null) : undefined);
  if (!session) return;

  const taskId = `task-republish-${agentGroupId}-${date}`;
  const db = openInboundDb(agentGroupId, session.id);
  try {
    if (db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(taskId)) return;
    // The series' own content: whatever the morning card runs, the rebuild runs.
    // No series here (another person's Greg) — nothing publishes a card to rebuild.
    const series = db
      .prepare(
        "SELECT content FROM messages_in WHERE kind = 'task' AND series_id LIKE 'task-publish%' ORDER BY seq DESC LIMIT 1",
      )
      .get() as { content: string } | undefined;
    if (!series) return;
    insertTask(db, {
      id: taskId,
      processAfter: now.toISOString(),
      recurrence: null,
      platformId: null,
      channelType: null,
      threadId: null,
      content: series.content,
    });
  } finally {
    db.close();
  }
  log.info('card rebuild queued: the night arrived after the card', { agentGroupId, sessionId: session.id, date });
  await wakeContainer(session);
}
