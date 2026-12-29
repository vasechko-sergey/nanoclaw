import Foundation
import GRDB

enum Schema {
    static func migrate(_ writer: any DatabaseWriter) throws {
        var m = DatabaseMigrator()
        m.registerMigration("v1") { db in
            try db.execute(sql: """
                CREATE TABLE conversations (
                  id TEXT PRIMARY KEY,
                  title TEXT,
                  created_at INTEGER NOT NULL,
                  last_message_at INTEGER NOT NULL,
                  archived INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE messages (
                  id TEXT PRIMARY KEY,
                  conversation_id TEXT NOT NULL REFERENCES conversations(id),
                  dir TEXT NOT NULL CHECK (dir IN ('out','in')),
                  seq INTEGER,
                  text TEXT NOT NULL,
                  attachments_json TEXT,
                  context_json TEXT,
                  status TEXT NOT NULL,
                  failure_reason TEXT,
                  ts INTEGER NOT NULL,
                  server_ts INTEGER,
                  created_at INTEGER NOT NULL
                );
                CREATE INDEX idx_msg_conv_ts ON messages (conversation_id, ts);
                CREATE INDEX idx_msg_status ON messages (status);
                CREATE TABLE attachments (
                  id TEXT PRIMARY KEY,
                  message_id TEXT NOT NULL REFERENCES messages(id),
                  kind TEXT NOT NULL CHECK (kind IN ('image','file')),
                  name TEXT NOT NULL,
                  mime_type TEXT NOT NULL,
                  byte_size INTEGER NOT NULL,
                  local_path TEXT,
                  remote_id TEXT
                );
                CREATE TABLE cursors (
                  k TEXT PRIMARY KEY,
                  v INTEGER NOT NULL
                );
                CREATE TABLE inbound_dedup (
                  id TEXT PRIMARY KEY,
                  seq INTEGER NOT NULL,
                  received_at INTEGER NOT NULL
                );
            """)
        }
        // v2 retired the legacy file-based ConversationStore shim — moved
        // pin/active state into GRDB. v3 (below) then dropped grouping
        // entirely; this block stays as the migration audit trail.
        m.registerMigration("v2-conversation-meta") { db in
            try db.execute(sql: """
                ALTER TABLE conversations ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
                CREATE TABLE kv (
                  k TEXT PRIMARY KEY,
                  v TEXT
                );
            """)
        }
        m.registerMigration("v3-single-chat") { db in
            // Destructive: single timeline replaces grouped conversations.
            try db.execute(sql: """
                DROP TABLE IF EXISTS inbound_dedup;
                DROP TABLE IF EXISTS attachments;
                DROP TABLE IF EXISTS messages;
                DROP TABLE IF EXISTS conversations;
                DROP TABLE IF EXISTS kv;

                CREATE TABLE messages (
                  id            TEXT PRIMARY KEY,
                  dir           TEXT NOT NULL CHECK (dir IN ('out','in')),
                  seq           INTEGER,
                  text          TEXT NOT NULL,
                  attachments_json TEXT,
                  context_json  TEXT,
                  status        TEXT NOT NULL,
                  failure_reason TEXT,
                  ts            INTEGER NOT NULL,
                  server_ts     INTEGER,
                  created_at    INTEGER NOT NULL
                );
                CREATE INDEX idx_msg_ts ON messages (ts);
                CREATE INDEX idx_msg_status ON messages (status);

                CREATE TABLE attachments (
                  id           TEXT PRIMARY KEY,
                  message_id   TEXT NOT NULL REFERENCES messages(id),
                  kind         TEXT NOT NULL CHECK (kind IN ('image','file')),
                  name         TEXT NOT NULL,
                  mime_type    TEXT NOT NULL,
                  byte_size    INTEGER NOT NULL,
                  local_path   TEXT,
                  remote_id    TEXT
                );

                CREATE TABLE inbound_dedup (
                  id          TEXT PRIMARY KEY,
                  seq         INTEGER NOT NULL,
                  received_at INTEGER NOT NULL
                );
            """)
            // cursors table from v1 stays; it doesn't reference conversations.
        }
        m.registerMigration("v4-agent-id") { db in
            // Per-agent grouping for the single timeline. Existing rows default
            // to 'jarvis' for back-compat with the pre-multi-agent app state.
            try db.execute(sql: """
                ALTER TABLE messages ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'jarvis';
                CREATE INDEX idx_msg_agent_ts ON messages (agent_id, ts);
            """)
        }
        m.registerMigration("v5-set-log-queue") { db in
            try db.execute(sql: """
                CREATE TABLE set_log_queue (
                  workout_id      TEXT NOT NULL,
                  exercise_slug   TEXT NOT NULL,
                  set_idx         INTEGER NOT NULL,
                  reps            INTEGER NOT NULL,
                  weight          REAL NOT NULL,
                  reps_in_reserve INTEGER NOT NULL,
                  ts_iso          TEXT NOT NULL,
                  delivered       INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX idx_set_log_pending ON set_log_queue (delivered, workout_id, set_idx);
            """)
        }
        m.registerMigration("v6-drop-attachments-table") { db in
            // The `attachments` table was created but never written to or read —
            // all attachment data lived in `messages.attachments_json`. Image
            // bytes now live in ChatImageStore (on disk). Drop the dead table.
            try db.execute(sql: "DROP TABLE IF EXISTS attachments;")
        }
        m.registerMigration("v7-message-actions") { db in
            // Inbound action cards: persist the offered buttons (actions_json) and
            // the answered choice (action_choice) so a card survives app reload.
            try db.execute(sql: "ALTER TABLE messages ADD COLUMN actions_json TEXT;")
            try db.execute(sql: "ALTER TABLE messages ADD COLUMN action_choice TEXT;")
        }
        m.registerMigration("v8-workout-plan") { db in
            try db.execute(sql: "ALTER TABLE messages ADD COLUMN workout_plan_json TEXT;")
        }
        m.registerMigration("v9-message-edited") { db in
            // Agent edit-in-place: mark a row as edited so the UI can show "(ред.)".
            try db.execute(sql: "ALTER TABLE messages ADD COLUMN edited INTEGER NOT NULL DEFAULT 0;")
        }
        m.registerMigration("v10-voice-only") { db in
            // Voice-only rows: text hidden behind a placeholder until the
            // rendered voice note attaches. 1 = voice-only; cleared to 0 on
            // render failure (text revealed).
            try db.execute(sql: "ALTER TABLE messages ADD COLUMN voice_only INTEGER NOT NULL DEFAULT 0;")
        }
        m.registerMigration("v11-dedup-notified-at") { db in
            // Tracks which inbound message ids have already raised a local
            // notification, so live-push and background-pull never double-notify.
            // NULL = not yet notified.
            try db.execute(sql: "ALTER TABLE inbound_dedup ADD COLUMN notified_at INTEGER;")
        }
        m.registerMigration("v12-set-log-deviation") { db in
            try db.execute(sql: "ALTER TABLE set_log_queue ADD COLUMN deviation_json TEXT;")
        }
        m.registerMigration("v13-active-workout") { db in
            try db.execute(sql: """
                CREATE TABLE active_workout (
                  agent_id    TEXT PRIMARY KEY,
                  workout_id  TEXT NOT NULL,
                  plan_json   TEXT NOT NULL,
                  cursor_json TEXT NOT NULL,
                  message_id  TEXT NOT NULL,
                  updated_at  REAL NOT NULL
                );
            """)
        }
        m.registerMigration("v14-set-log-deviations") { db in
            // A set can deviate on several axes at once (weight + reps + rir), so
            // store the full array. Keeps the old single `deviation_json` column
            // (SQLite can't drop it cheaply); it stays NULL for new rows and is
            // read only as a backward-compat fallback in `SetLogQueue.pending()`.
            try db.execute(sql: "ALTER TABLE set_log_queue ADD COLUMN deviations_json TEXT;")
        }
        m.registerMigration("v15-message-feedback") { db in
            // F21: persist the user's per-message 👍/👎 selection so the lit thumb
            // survives cell recycle, message reload, and app relaunch — it used to
            // live only in MessageRow's @State. NULL = unrated; 'up' | 'down'
            // otherwise. Mirrors the nullable `action_choice` column. This records
            // ONLY the local display selection; the host send stays on the existing
            // Feedback envelope.
            try db.execute(sql: "ALTER TABLE messages ADD COLUMN feedback TEXT;")
        }
        m.registerMigration("v16-control-event-queue") { db in
            // F4: durable outbox for workout lifecycle events
            // (workout_complete / workout_abort / exercise_swap_confirm). These
            // used to be fire-and-forget WS sends — a user finishing a workout
            // while the socket was down lost the whole record. Now persisted here
            // and drained on auth, exactly like `set_log_queue` (v5). Generic over
            // `kind` + a JSON-encoded V2 payload so the three share one
            // persist/drain/dedup mechanism; `delivered` marks a row sent so a
            // second drain never double-fires. `rowid ASC` preserves user order.
            try db.execute(sql: """
                CREATE TABLE control_event_queue (
                  kind         TEXT NOT NULL,
                  payload_json TEXT NOT NULL,
                  ts_iso       TEXT NOT NULL,
                  delivered    INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX idx_control_event_pending ON control_event_queue (delivered);
            """)
        }
        m.registerMigration("v17-dedup-ws-at") { db in
            // Separates "the WS delivered and stored this message" from "a row
            // exists in inbound_dedup". The background pull path notifies first
            // and `recordNotified` creates the dedup row; the WS drain then read
            // that row as already-handled and returned before storing the full
            // envelope — so a question card pulled while the phone slept stayed a
            // text stub with no option buttons. NULL = not yet WS-processed.
            // Existing rows are backfilled as WS-seen: they were already rendered
            // (or already notified) under the old semantics, and re-processing
            // them would re-raise stale notifications.
            try db.execute(sql: """
                ALTER TABLE inbound_dedup ADD COLUMN ws_at INTEGER;
                UPDATE inbound_dedup SET ws_at = received_at;
            """)
        }
        m.registerMigration("v18-form-batch") { db in
            // Workout clips on their way to Payne: a `FormBatch` as JSON in the
            // row of the message that shows it. NULL = an ordinary message.
            try db.execute(sql: "ALTER TABLE messages ADD COLUMN form_batch_json TEXT;")
        }
        try m.migrate(writer)
    }
}
