import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration025: Migration = {
  version: 25,
  name: 'form-batches',
  up(db: Database.Database) {
    // One row per batch of workout clips the app opened. It holds what the disk
    // does not say: how many clips are to come, what was typed with them, whom
    // to answer, and what has been told already. Which clips arrived and which
    // are counted is NOT here: clip.mp4 and status.json in the clip's folder say it.
    db.prepare(
      `CREATE TABLE form_batches (
         person_key  TEXT NOT NULL,
         batch       TEXT NOT NULL,
         platform_id TEXT NOT NULL,
         of_count    INTEGER NOT NULL,
         text        TEXT NOT NULL,
         accepted    INTEGER NOT NULL DEFAULT 0, -- «Принял N роликов» went out
         stuck_told  INTEGER NOT NULL DEFAULT 0, -- «подсчёт стоит» went out
         told_count  INTEGER NOT NULL DEFAULT 0, -- clips in the last «Ролики готовы»
         created_at  TEXT NOT NULL,
         PRIMARY KEY (person_key, batch)
       )`,
    ).run();
  },
};
