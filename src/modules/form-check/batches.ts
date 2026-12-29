/** Batches of workout clips as the app opened them, and what has been told about each (table form_batches). */
import { getDb } from '../../db/connection.js';

export interface FormBatch {
  person_key: string;
  batch: string;
  platform_id: string;
  of_count: number;
  text: string;
  accepted: number;
  stuck_told: number;
  told_count: number;
  created_at: string;
}

/** Opened twice is opened once: the first `of` and `text` stay. */
export function openBatch(b: Pick<FormBatch, 'person_key' | 'batch' | 'platform_id' | 'of_count' | 'text'>): FormBatch {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO form_batches (person_key, batch, platform_id, of_count, text, created_at)
       VALUES (@person_key, @batch, @platform_id, @of_count, @text, @created_at)`,
    )
    .run({ ...b, created_at: new Date().toISOString() });
  return getBatch(b.person_key, b.batch)!;
}

export function getBatch(personKey: string, batch: string): FormBatch | undefined {
  return getDb().prepare('SELECT * FROM form_batches WHERE person_key = ? AND batch = ?').get(personKey, batch) as
    | FormBatch
    | undefined;
}

/** Batches the trainer has not been told about in full. One that never gets complete stays here: a late clip makes it ready again. */
export function unfinishedBatches(): FormBatch[] {
  return getDb().prepare('SELECT * FROM form_batches WHERE told_count < of_count ORDER BY batch').all() as FormBatch[];
}

/** Notes what went out. What is not named stays as it is in the table, whatever the caller's copy of the row says. */
export function noteTold(b: FormBatch, what: Partial<Pick<FormBatch, 'accepted' | 'stuck_told' | 'told_count'>>): void {
  getDb()
    .prepare(
      `UPDATE form_batches SET accepted = COALESCE(@accepted, accepted), stuck_told = COALESCE(@stuck_told, stuck_told),
         told_count = COALESCE(@told_count, told_count)
       WHERE person_key = @person_key AND batch = @batch`,
    )
    .run({ accepted: null, stuck_told: null, told_count: null, ...what, person_key: b.person_key, batch: b.batch });
}
