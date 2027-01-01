/**
 * The migration mechanism. It uses `user_version` as the version number and applies forward only.
 * Each version is applied in one transaction, and if it fails midway the version number is not raised.
 */
import type { Database } from 'better-sqlite3-multiple-ciphers'
import { log } from './logger.js'
import { foldPath } from './uri.js'
import { clipPermissionInput, exceedsStoredLimits, isRecord, storedToolInput } from './clip-json.js'
import type { JsonValue } from '../shared/agent.js'
import { webHostOf } from '@shared/web-view.js'

export interface Migration {
  readonly version: number
  readonly name: string
  readonly up: string
  /**
   * Makes a migration that only adds a column idempotent (TODO 1106). If this table already has this column, the number is advanced without running `up`
   * (`ALTER TABLE … ADD COLUMN` has no IF NOT EXISTS. There is a test that rewinds the number and applies again).
   */
  readonly skipIfColumn?: { readonly table: string; readonly column: string }
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const rows = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]
  return rows.some((row) => row.name === column)
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'files',
    up: `
      -- Scan results of FsService. Follows the reference scope and exclusion list in ARCHITECTURE.md 4.4.
      -- path_folded is the primary key: APFS is case-insensitive by default,
      -- so the folded value is the basis of identity (PHASE1_BRIEF 3.3).
      CREATE TABLE files (
        path_folded   TEXT PRIMARY KEY,
        path          TEXT NOT NULL,
        parent_folded TEXT,
        name          TEXT NOT NULL,
        name_folded   TEXT NOT NULL,
        ext           TEXT NOT NULL DEFAULT '',
        is_dir        INTEGER NOT NULL,
        size          INTEGER NOT NULL DEFAULT 0,
        mtime_ms      INTEGER NOT NULL DEFAULT 0,
        dev           INTEGER NOT NULL DEFAULT 0,
        ino           INTEGER NOT NULL DEFAULT 0,
        seen_at       INTEGER NOT NULL
      );
      CREATE INDEX files_parent ON files (parent_folded, is_dir DESC, name_folded);
      CREATE INDEX files_name ON files (name_folded);

      -- Directories the scan could not access. TCC denials are recorded instead of raised as errors,
      -- and used to guide the user to Full Disk Access in one go (PHASE1_BRIEF 3.3).
      CREATE TABLE scan_denials (
        path_folded TEXT PRIMARY KEY,
        path        TEXT NOT NULL,
        code        TEXT NOT NULL,
        seen_at     INTEGER NOT NULL
      );

      -- Record of one scan run. Used for UI progress and for deciding whether to rescan.
      CREATE TABLE scan_runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        root        TEXT NOT NULL,
        started_at  INTEGER NOT NULL,
        finished_at INTEGER,
        seen        INTEGER NOT NULL DEFAULT 0,
        indexed     INTEGER NOT NULL DEFAULT 0,
        excluded    INTEGER NOT NULL DEFAULT 0,
        denied      INTEGER NOT NULL DEFAULT 0,
        state       TEXT NOT NULL
      );
    `
  },
  {
    version: 2,
    name: 'threads',
    up: `
      -- Threads (ARCHITECTURE.md 4.3.1). Always persisted.
      -- The backend column corresponds to 4.6.1, "a thread has a backend as an attribute".
      -- Column names must not use backend-specific words (constraint 6). The table in 4.3.1 lists
      -- "<backend name>_session_id", which became backend_session_id, and cli_version, which became
      -- backend_version.
      CREATE TABLE threads (
        id                 TEXT PRIMARY KEY,
        title              TEXT NOT NULL,
        cwd                TEXT NOT NULL,
        -- Scope readable without approval (4.4). A JSON array of absolute paths.
        allowed_dirs       TEXT NOT NULL DEFAULT '[]',
        backend            TEXT NOT NULL DEFAULT 'agent-cli',
        -- 'none' | 'days' | 'forever' (4.3.1)
        retention          TEXT NOT NULL DEFAULT 'forever',
        retention_days     INTEGER,
        unread             INTEGER NOT NULL DEFAULT 0,
        archived           INTEGER NOT NULL DEFAULT 0,
        -- Unsafe option (4.2). When set to 1, user settings are loaded and unapproved operations can occur.
        load_user_settings INTEGER NOT NULL DEFAULT 0,
        created_at         INTEGER NOT NULL,
        updated_at         INTEGER NOT NULL,
        last_event_at      INTEGER
      );
      CREATE INDEX threads_updated ON threads (archived, updated_at DESC);

      -- Sessions. **A normal resume does not add a row** (spike 1: --resume does not
      -- change session_id). Rows are added only on a branch (4.3.1).
      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        thread_id          TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        backend_session_id TEXT NOT NULL,
        forked_from        TEXT,
        started_at         INTEGER NOT NULL,
        ended_at           INTEGER,
        backend_version    TEXT,
        -- The cumulative turn count is counted on the aios side (result.num_turns is not cumulative — spike 1).
        turns              INTEGER NOT NULL DEFAULT 0,
        cost_usd           REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX sessions_thread ON sessions (thread_id, started_at);
      CREATE UNIQUE INDEX sessions_backend ON sessions (backend_session_id);

      -- Canonical source of the timeline (the canonical store of 6.5).
      -- Not stored (4.3.1 / constraint 10): the contents of tool_result, thinking, deltas,
      -- the bodies of attached images, huge arguments. payload is JSON that has already been redacted.
      CREATE TABLE thread_events (
        id                 TEXT PRIMARY KEY,
        thread_id          TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        session_id         TEXT,
        seq                INTEGER NOT NULL,
        ts                 INTEGER NOT NULL,
        kind               TEXT NOT NULL,
        actor              TEXT NOT NULL DEFAULT 'main',
        parent_tool_use_id TEXT,
        payload            TEXT NOT NULL,
        payload_bytes      INTEGER NOT NULL
      );
      CREATE INDEX thread_events_thread ON thread_events (thread_id, seq);

      -- App settings (parallelism, idle stop, default retention). One key per row.
      CREATE TABLE app_settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `
  },
  {
    version: 3,
    name: 'documents',
    up: `
      -- Common Document schema (ARCHITECTURE.md 6.3) and indexes (6.4).
      --
      -- **The Phase 1 files table is merged into this one** (the homework item of 12.4).
      -- files held path, path_folded and parent_folded and carried two indexes, so
      -- a row was 640 bytes (160 MB for 250,000 entries). documents
      -- **never stores a path**: a row holds only name and the parent id, and the absolute path is
      -- reconstructed by walking the parent chain. Non-fs sources (conversations, transcripts) have a uri.
      --
      -- Constraint 9: there is no body column. The body in 6.3 is for hand-off inside the pipeline.
      CREATE TABLE documents (
        id           INTEGER PRIMARY KEY,
        -- 'fs' | 'conversation' | 'transcript' | a future plugin name
        source       TEXT NOT NULL,
        -- fs: documents.id of the parent directory. Used for the tree view and path reconstruction.
        parent_id    INTEGER REFERENCES documents(id) ON DELETE CASCADE,
        -- fs: file name / others: title
        name         TEXT NOT NULL,
        name_folded  TEXT NOT NULL,
        -- 'directory' | 'file' | 'message'
        kind         TEXT NOT NULL,
        -- ID unique within a non-fs source (thread_events.id for conversations, file#offset for transcripts)
        source_id    TEXT,
        -- NULL for fs (the path is reconstructed from the parent chain). thread:// for conversations, transcript:// for transcripts
        uri          TEXT,
        ext          TEXT NOT NULL DEFAULT '',
        size         INTEGER NOT NULL DEFAULT 0,
        mtime_ms     INTEGER NOT NULL DEFAULT 0,
        updated_at   INTEGER NOT NULL DEFAULT 0,
        -- For change detection (mtime+size for fs, uuid for conversations). Read by the Deduplicate stage of 6.2.
        version      TEXT NOT NULL DEFAULT '',
        -- SHA-256 of the extracted body. NULL if not yet extracted.
        content_hash TEXT,
        -- Language detection in the Metadata stage of 6.2. For 'ja' the text is word-segmented; otherwise it is kept as is.
        lang         TEXT,
        sensitivity  TEXT NOT NULL DEFAULT 'normal',
        -- 6.3: separates "searchable" from "OK to hand to the AI". The gateway returns only ui+ai.
        exposure     TEXT NOT NULL DEFAULT 'ui+ai',
        metadata     TEXT,
        -- 'pending' | 'indexed' | 'skipped' | 'failed'. **The interrupt and resume position is kept here**.
        index_state  TEXT NOT NULL DEFAULT 'pending',
        indexed_at   INTEGER,
        seen_at      INTEGER NOT NULL DEFAULT 0
      );
      -- The fs tree. At most one of each name under the same parent (APFS is case-insensitive by default).
      CREATE UNIQUE INDEX documents_tree ON documents (parent_id, name_folded)
        WHERE source = 'fs';
      CREATE UNIQUE INDEX documents_source ON documents (source, source_id)
        WHERE source_id IS NOT NULL;
      -- File-name search (carried over from Phase 1. A separate window from body search).
      CREATE INDEX documents_name ON documents (name_folded);
      -- Fetching the remaining items of an index build. It is a partial index, so even with 1 million rows the scan touches only the remaining items.
      CREATE INDEX documents_pending ON documents (index_state, id)
        WHERE index_state = 'pending';

      -- Search unit (the Chunk stage of 6.2). **Holds no body** — only the position in the canonical source,
      -- and display snippets are cut from the canonical source (6.5, the snippet quality problem of spike 11).
      CREATE TABLE chunks (
        id          INTEGER PRIMARY KEY,
        document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        seq         INTEGER NOT NULL,
        -- Byte range inside the canonical source (a file / thread_events.payload / a transcript line).
        byte_start  INTEGER NOT NULL,
        byte_end    INTEGER NOT NULL,
        chars       INTEGER NOT NULL
      );
      CREATE INDEX chunks_document ON chunks (document_id, seq);

      -- FTS5 (6.4.1). Made **contentless (content='')** so no copy of the body is created.
      -- It holds only word-segmented shadow text, which is not in a readable form,
      -- so snippet() is not used (6.5). contentless_delete=1 is a SQLite 3.43+ feature,
      -- and the actual machine has 3.53.4. This lets deletion (tombstones) be written as a plain DELETE.
      -- rowid matches chunks.id.
      CREATE VIRTUAL TABLE chunk_fts USING fts5(
        text,
        tokenize = 'unicode61 remove_diacritics 2',
        content = '',
        contentless_delete = 1
      );

      -- Record of one index build (UI progress and the resume decision).
      CREATE TABLE index_runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at  INTEGER NOT NULL,
        finished_at INTEGER,
        indexed     INTEGER NOT NULL DEFAULT 0,
        skipped     INTEGER NOT NULL DEFAULT 0,
        failed      INTEGER NOT NULL DEFAULT 0,
        state       TEXT NOT NULL
      );

      -- Dead letter of failed documents (6.2). Used for per-source retries and statistics.
      CREATE TABLE index_failures (
        document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        reason      TEXT NOT NULL,
        at          INTEGER NOT NULL
      );

      -- The Phase 1 files table was merged into documents, so drop it.
      -- Its contents can be rebuilt by a scan (the canonical source is the file on disk — 6.5).
      DROP TABLE files;
    `
  },
  {
    version: 4,
    name: 'index-progress',
    up: `
      -- Keeps the progress aggregation (GROUP BY index_state) from becoming a full table scan.
      -- Scanning 250,000 rows every second costs more than the indexing itself (measured on a real machine in Phase 3).
      CREATE INDEX documents_state ON documents (index_state);
    `
  },
  {
    version: 5,
    name: 'plugins',
    up: `
      -- Phase 4 (ARCHITECTURE.md chapters 7 / 8). The four tables of the plugin foundation.

      -- Audit log (chapter 8 / 7.7). **Stored in a table of the encrypted DB** (user decision, 12.9)
      -- — to stay consistent with constraint 11 and to avoid plugin IDs, paths and URLs
      -- piling up in a plaintext file.
      -- **No values are kept**: target goes only as far as a path / host / source name,
      -- and never includes bodies, arguments or queries (the logging convention of IMPLEMENTATION_BRIEF chapter 7).
      CREATE TABLE audit_log (
        id         INTEGER PRIMARY KEY,
        at         INTEGER NOT NULL,
        plugin_id  TEXT NOT NULL,
        capability TEXT NOT NULL,
        op         TEXT NOT NULL,
        target     TEXT,
        -- 'allow' | 'deny'
        decision   TEXT NOT NULL,
        reason     TEXT,
        ms         INTEGER
      );
      -- Listing is always "the newest N rows". **Never COUNT all rows** (the lesson of 12.7).
      CREATE INDEX audit_log_at ON audit_log (at DESC, id DESC);
      CREATE INDEX audit_log_plugin ON audit_log (plugin_id, at DESC);

      -- Plugin enabled / disabled (7.1). Bundled plugins are always enabled, so they have no row.
      CREATE TABLE plugin_state (
        plugin_id  TEXT PRIMARY KEY,
        enabled    INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      -- Per-capability user consent (7.7). The manifest declaration is the "upper bound that may be requested",
      -- and the grant is recorded here. It can be revoked in the settings screen.
      CREATE TABLE plugin_consents (
        plugin_id  TEXT NOT NULL,
        capability TEXT NOT NULL,
        -- 'granted' | 'denied'
        decision   TEXT NOT NULL,
        at         INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, capability)
      );

      -- The **canonical source** of plugin-derived body text (6.5).
      -- The skeleton in chapter 8 assumed a cache/<plugin>/ directory,
      -- but placing it as plaintext files conflicts with constraint 11 (the whole DB is encrypted).
      -- It is placed in exactly one location inside the encrypted DB (12.9).
      -- documents holds no body (constraint 9), and chunks point to byte ranges here.
      CREATE TABLE plugin_documents (
        source     TEXT NOT NULL,
        source_id  TEXT NOT NULL,
        title      TEXT NOT NULL,
        uri        TEXT NOT NULL,
        body       TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source, source_id)
      );
    `
  },
  {
    version: 6,
    name: 'stale-sweep-indexes',
    up: `
      -- documents.parent_id is a self-referencing foreign key (ON DELETE CASCADE), so
      -- every time a row is deleted SQLite looks up "children that have this row as parent". There was no index for that.
      -- documents_tree is a **partial index** (WHERE source = 'fs'), and SQLite cannot use a partial index for
      -- foreign-key child lookups. As a result, deleting one row became a full scan of documents,
      -- and the post-scan cleanup (IndexStore.removeStale) blocked the main thread for 100 seconds.
      --
      -- Measured with 300,000 rows: deleting 1,000 rows went from 14.240 s to 0.032 s (445x).
      -- parent_id is not updated by upsert, so scan writes do not get slower
      -- (upserting 300,000 entries on a rescan: 822 ms -> 821 ms).
      CREATE INDEX IF NOT EXISTS documents_parent ON documents (parent_id);

      -- An index for looking up the cleanup target rows themselves. Without it, the cleanup walks documents_tree from one end,
      -- doing a rowid lookup for each row, and on a 2.9 GB encrypted DB that means decrypting nearly every page of the table
      -- with ChaCha20.
      -- seen_at is rewritten on every row at every scan, so this is the one index that adds writes
      -- (upserting 300,000 entries on a rescan: 821 ms -> 1,164 ms). A whole scan takes about 2 minutes
      -- for 1.14 million entries on the real machine, so this is lost in the noise.
      CREATE INDEX IF NOT EXISTS documents_seen ON documents (source, seen_at);
    `
  },
  {
    version: 7,
    name: 'thread-defaults',
    up: `
      -- T5 (docs/TODO_PLAN.md, ARCHITECTURE.md 4.3.1 / 4.3.2).
      -- The model / thinking at thread creation, and the history of working directories.
      -- The backend column already exists in migration 2.

      -- NULL = the backend default. The id is opaque (only compat/ knows the real strings — constraint 6).
      ALTER TABLE threads ADD COLUMN model_id TEXT;
      -- Neutral vocabulary 'off' | 'low' | 'medium' | 'high'. NULL = default.
      ALTER TABLE threads ADD COLUMN thinking TEXT;

      -- Source of settings (4.2 / 4.6.2). A JSON array ('user' | 'project' | 'local').
      -- Replaces load_user_settings (a single boolean): T0 showed that "" also stops the cwd's instruction file
      -- and that it takes effect with project, so a boolean can no longer express it.
      -- Existing rows: 0 (= "") maps to ["project"], and 1 (= all) maps to all three.
      -- 0 -> ["project"] changes behavior (the instruction file starts taking effect), but that is the point of T5.
      ALTER TABLE threads ADD COLUMN setting_sources TEXT NOT NULL DEFAULT '["project"]';
      UPDATE threads SET setting_sources =
        CASE WHEN load_user_settings = 1 THEN '["user","project","local"]' ELSE '["project"]' END;
      ALTER TABLE threads DROP COLUMN load_user_settings;

      -- History of working directories (TODO 6). Paths live only inside the encrypted DB (constraint 11).
      -- The renderer is given only a file:// URI and a name.
      CREATE TABLE cwd_history (
        path         TEXT PRIMARY KEY,
        last_used_at INTEGER NOT NULL,
        use_count    INTEGER NOT NULL DEFAULT 1
      );
    `
  },
  {
    version: 8,
    name: 'file-name-search',
    up: `
      -- T8 (docs/TODO_PLAN.md, ARCHITECTURE.md 6.6). Changes file-name search
      -- from "a full table scan" to "a full scan of a covering partial index".
      --
      -- Premise: matching is qlm-style (split on whitespace -> AND of all terms -> contiguous match -> order by tier),
      -- which cannot be written in SQL. So all we ask of SQL is "hand out candidates cheaply from one end",
      -- and if every needed column is in the index, not a single table page needs to be decrypted.
      -- Measurements at a realistic scale are in the table in 6.6.
      --
      -- The column order is (id, ...) because pages are cut by keyset paging (id > ? ORDER BY id LIMIT n).
      -- Waiting with an iterator held open blocks writes on the same connection,
      -- so one page = one statement, and control returns to the event loop in between.
      CREATE INDEX IF NOT EXISTS documents_name_scan
        ON documents (id, name, parent_id) WHERE source = 'fs';

      -- For path matching (tier 2). Rows hold no absolute path (6.3), so
      -- the whole directory tree is read to build paths. It is a partial index of
      -- directories only, so about 100,000+ rows on the real machine (about 1/8 of the whole including files).
      CREATE INDEX IF NOT EXISTS documents_dir_tree
        ON documents (id, parent_id, name) WHERE source = 'fs' AND kind = 'directory';

      -- Index for the old file-name search. LIKE '%q%' has a leading %,
      -- so it was never used in the first place (only prefix matches can use it).
      -- Name uniqueness is handled by documents_tree (parent_id, name_folded),
      -- so dropping this leaves no query that can no longer be answered.
      DROP INDEX IF EXISTS documents_name;
    `
  },
  {
    version: 9,
    name: 'approval-strict',
    up: `
      -- T12 (docs/TODO_PLAN_2.md, ARCHITECTURE.md 4.2 "default allow / stop patterns / strict mode").
      -- Per-thread strict mode. When 1, neither the default allow list nor the stop patterns are consulted,
      -- and every permission request that arrives is put into the inbox. Existing rows are 0 (the new, relaxed default behavior).
      -- The default allow list and the stop patterns themselves live in app_settings
      -- (approval.autoAllowTools / approval.bashDenyPatterns), so no column is needed.
      ALTER TABLE threads ADD COLUMN approval_strict INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    version: 10,
    name: 'approval-rules',
    up: `
      -- T22 (ARCHITECTURE.md 4.2.1). Makes rules created with "always allow" survive a restart.
      -- Until T12 they lived only in ApprovalBroker's memory.
      --
      -- **Why the thread row is the home**: a rule's key is "thread x tool name"
      -- (the command for Bash), and **no rule can outlive its thread**.
      -- Kept on the row, its lifetime matches the thread, and DELETE FROM threads removes the rules too
      -- (no extra cleanup path / no rules accumulate that belong to no thread).
      -- Putting all threads' rules as JSON under a single app_settings key would let forgotten deletions
      -- quietly pile up, and we would have to carry yet another sweeper for them.
      --
      -- The content is a JSON array, each element being {id, toolName, command, createdAt}.
      -- **threadId and threadTitle are not stored** — the row itself has them,
      -- so they are filled in on read (renaming a thread does not leave the rule displayed under the old name).
      -- A corrupt value is treated as an empty array (the rules just vanish, which errs on the side of asking for approval).
      ALTER TABLE threads ADD COLUMN approval_rules TEXT NOT NULL DEFAULT '[]';
    `
  },
  {
    version: 11,
    name: 'approval-rules-global',
    up: `
      -- T40 (ARCHITECTURE.md 4.2.1.1, owner decision 2026-09-22). Made approval rules
      -- **one app-wide table**. Threads are short-lived, so tying rules to a thread
      -- meant redoing the same approval every time a new thread was started.
      --
      -- The new home is approval.rules in app_settings (the same place as the default allow list).
      -- The column added by migration 10 is **dropped**: migrating its contents would spread a permission
      -- pressed once in one thread to all threads. Re-pressing takes one click, so not migrating is the safer side.
      -- Leaving the column would keep a "value present but never read" state, so the whole column is dropped
      -- (DROP COLUMN needs SQLite 3.35 or later. Here it is 3.53.4).
      ALTER TABLE threads DROP COLUMN approval_rules;
    `
  },
  {
    version: 12,
    name: 'thread-viewer-state',
    up: `
      -- Item 63 (ARCHITECTURE.md 5.3 "per-thread display memory"). Remembers, per thread,
      -- the file last viewed in ViewerPane and the in-file search term at that time (item 56).
      -- It lives on the thread row, so deleting the row deletes the memory too, and there is no cleanup concern.
      --
      -- last_viewer_uri: a file: URI. NULL = nothing open (including the state closed with the close button).
      -- last_viewer_highlight: the search term. NULL = no highlight. Always NULL when uri is NULL.
      ALTER TABLE threads ADD COLUMN last_viewer_uri TEXT;
      ALTER TABLE threads ADD COLUMN last_viewer_highlight TEXT;
    `
  },
  {
    version: 13,
    name: 'thread-soft-delete',
    up: `
      -- Item 64 (ARCHITECTURE.md 4.3.3, owner decision 2026-09-23). Makes thread deletion
      -- a soft delete. Deleting writes a time into deleted_at instead of running DELETE,
      -- and the threads / sessions / thread_events rows remain. NULL = alive.
      --
      -- archived (migration 1, no writer) is not repurposed: this avoids a future "archive for tidying up"
      -- and "deleted" sharing one column. No physical purge is built, so
      -- the threads table does not shrink. The list filter is archived = 0 AND deleted_at IS NULL.
      ALTER TABLE threads ADD COLUMN deleted_at INTEGER;
    `
  },
  {
    version: 14,
    name: 'thread-summary-columns',
    up: `
      -- Item 75 (ARCHITECTURE.md 4.3 "thread list delivery"). Keeps on the thread row the totals
      -- (turns / cost_usd) and the one-line preview needed for one sidebar row. Previously, every time the list
      -- was delivered, each thread ran a SUM over sessions and a fetch of the last row of thread_events
      -- (2N+1 statements on main's JS thread, on every event).
      --
      -- Writers: ThreadStore.addTurn (turns / cost_usd) and appendEvents / clearTimeline /
      -- applyRetention (preview). turns / cost_usd on sessions remain as a per-session breakdown.
      -- preview may be a sentence before normalization (whitespace folding and truncation to 120 characters), and the reader
      -- (ThreadStore) normalizes it every time. The backfill below cannot normalize in SQL, so it just cuts a bit longer.
      ALTER TABLE threads ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE threads ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
      ALTER TABLE threads ADD COLUMN preview TEXT;

      UPDATE threads SET turns = s.turns, cost_usd = s.cost
      FROM (
        SELECT thread_id, SUM(turns) AS turns, SUM(cost_usd) AS cost
        FROM sessions GROUP BY thread_id
      ) AS s
      WHERE threads.id = s.thread_id;

      -- Guarded with json_valid so that json_extract throwing on a corrupt payload does not take down the whole migration.
      UPDATE threads SET preview = p.text
      FROM (
        SELECT thread_id,
               CASE WHEN json_valid(payload)
                    THEN substr(json_extract(payload, '$.text'), 1, 480) END AS text
        FROM (
          SELECT thread_id, payload,
                 ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY seq DESC) AS rn
          FROM thread_events
          WHERE kind IN ('assistant_text', 'user_text')
        )
        WHERE rn = 1
      ) AS p
      WHERE threads.id = p.thread_id;
    `
  },
  {
    version: 15,
    name: 'thread-columns-and-cleanup',
    up: `
      -- Items 83 / 84 (ARCHITECTURE.md 4.3 / 4.3.3 / 6.2, owner decision 2026-09-23).
      -- Two items in one migration (one number).

      -- ---- Item 83: clarifying the meaning of thread rows ----
      --
      -- title_auto: 1 = the title is still the provisional one from creation, and may be named from the first line of the next send.
      -- Previously this was decided by string equality with the default title, and if the user manually gave that title,
      -- it was overwritten on the next send. Existing rows are backfilled to 1 when "the current title is exactly the default title" (the string
      -- is the provisional title manager.ts wrote at the time. This backfill is the only time the string is inspected. New rows from TODO 66 onward
      -- write the provisional title as an empty string, and the reader returns the title of rows with title_auto = 1 as empty).
      ALTER TABLE threads ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0;
      UPDATE threads SET title_auto = 1 WHERE title = '新しいスレッド';

      -- Decouple the list order from updated_at. updated_at goes back to meaning 'the time the row was touched',
      -- and the order becomes COALESCE(last_event_at, created_at), newest first (marking as read or toggling strict mode
      -- used to make a thread jump to the top). The old index includes archived, so drop it before the column.
      DROP INDEX IF EXISTS threads_updated;
      -- An expression index representing the same order. Make it a partial index with the same condition as the list's WHERE deleted_at IS NULL,
      -- so that walking it backwards with the ORDER BY expression and the tiebreak (rowid) needs no temporary B-tree.
      CREATE INDEX threads_recent ON threads (COALESCE(last_event_at, created_at))
        WHERE deleted_at IS NULL;

      -- thread_events.session_id stays as 'the aios-internal session id that produced the event'
      -- (assigned per process). After --resume it does not match sessions.id (the first internal id is kept
      -- by ON CONFLICT), so it is not a column that joins to sessions. Nobody joins on it.

      -- ---- Item 84: columns / tables that are write-only or read-only ----
      --
      -- threads.archived: it had no writer (retracts the 'for the future' note of item 64).
      ALTER TABLE threads DROP COLUMN archived;
      -- index_runs: a table that is never written and never read.
      DROP TABLE IF EXISTS index_runs;
      -- documents.sensitivity: nobody reads or writes it. DROP COLUMN rewrites the whole table,
      -- so at real-machine scale (over 1 million rows) startup stalls for a few seconds, once (scripts/bench/migration-15.mts:
      -- 2.5 s on a synthetic 1.15 million rows, 365 MB encrypted DB).
      ALTER TABLE documents DROP COLUMN sensitivity;

      -- cwd_history: path was the primary key without folding, so the same directory differing only in case
      -- became 2 rows. Make the folded value the primary key and keep the display path in a separate column.
      -- aios_fold_path is a function registered by runMigrations (exactly foldPath from common/uri.ts).
      -- Duplicates are merged into 1 row: counts are summed; the time and display path come from the most recently used row.
      CREATE TABLE cwd_history_folded (
        path_folded  TEXT PRIMARY KEY,
        path         TEXT NOT NULL,
        last_used_at INTEGER NOT NULL,
        use_count    INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO cwd_history_folded (path_folded, path, last_used_at, use_count)
        SELECT aios_fold_path(path), path, MAX(last_used_at), SUM(use_count)
        FROM cwd_history GROUP BY aios_fold_path(path);
      DROP TABLE cwd_history;
      ALTER TABLE cwd_history_folded RENAME TO cwd_history;

      -- scan_denials: add a way to keep and read them (material for the permanent TCC banner, 12.8). There is 1 row per path,
      -- but it kept growing as more denied paths appeared, so keep only the newest 1,000 rows.
      -- The only writer is FsIndexer in the index process. The cap is enforced by this trigger (do not add
      -- cleanup logic on the writer side). Denials are a few per scan, so a COUNT on each insert is cheap.
      -- ON CONFLICT DO UPDATE does not fire the INSERT trigger (correct, since no row is added).
      DELETE FROM scan_denials WHERE path_folded NOT IN (
        SELECT path_folded FROM scan_denials ORDER BY seen_at DESC LIMIT 1000
      );
      CREATE INDEX scan_denials_seen ON scan_denials (seen_at);
      CREATE TRIGGER scan_denials_cap AFTER INSERT ON scan_denials
      WHEN (SELECT COUNT(*) FROM scan_denials) > 1000
      BEGIN
        DELETE FROM scan_denials WHERE path_folded IN (
          SELECT path_folded FROM scan_denials ORDER BY seen_at, path_folded
          LIMIT (SELECT COUNT(*) - 1000 FROM scan_denials)
        );
      END;
    `
  },
  {
    version: 16,
    name: 'thread-fork-origin',
    up: `
      -- Item 113 (ARCHITECTURE.md 4.5.6): provenance of a thread created by branching from a rewind.
      -- A single JSON {threadId, eventId, files, backendSessionId, atMessageId}.
      -- The original thread and message (the renderer's band and jump target), whether files were also rewound, and, for the first launch,
      -- the backend session id and response identifier needed to 'resume the original session as a separate session,
      -- from the conversation up to that response'. Once the sessions row is
      -- inserted at the first session_started it is no longer used for launching (afterwards it is a normal resume). NULL for normally created threads.
      -- The message identifier itself is messageId in thread_events.payload (user_text / assistant_text /
      -- tool_use), and no column is added (it only adds to the row's JSON, so no migration is needed).
      ALTER TABLE threads ADD COLUMN fork_origin TEXT;
    `
  },
  {
    version: 17,
    name: 'thread-transcript-origin',
    up: `
      -- Item 111 (ARCHITECTURE.md 4.5.9): provenance of a thread continued from a conversation started in the terminal / VS Code (a backend transcript).
      -- A single JSON {sessionId, fileId, limit, fork}.
      -- sessionId is the backend session id of the original conversation (the input for --resume when continuing with the same id),
      -- fileId is an opaque id of the transcript file (knowledge of its location lives only in the adapter), and limit is the size of the
      -- file (in bytes) at the time of continuing = the read cutoff for the past portion. Lines after that are
      -- in aios's own thread_events, so they must not be shown twice as past. If fork is true, it was branched as a separate session
      -- (--fork-session). The past portion is read from the transcript each time and shown; it is not imported into this DB (constraints 9 / 10).
      -- NULL for normally created threads.
      ALTER TABLE threads ADD COLUMN transcript_origin TEXT;
    `
  },
  {
    version: 18,
    name: 'scheduled-jobs',
    up: `
      -- TODO 323 stage 1 (ARCHITECTURE.md 6.2.4, wave 18 bundle A): scheduled jobs.
      -- The only writer is main's ScheduledJobStore (the index process does not touch it).
      -- spec / action are JSON (ScheduleSpec in shared/schedule.ts / the contents per kind).
      -- The cwd of an action is a path in main (passed to the renderer as a URI). The prompt is a setting the user wrote,
      -- not a conversation, so it does not go through redaction (the whole DB is encrypted, constraint 11).
      -- anchor_at: the reference for 'run when the first scheduled time after this time arrives'. It is advanced to now on creation, on a time change, on enabling,
      -- and when it ran on schedule / was skipped (however many runs were missed while stopped, it catches up just once).
      CREATE TABLE scheduled_jobs (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        enabled        INTEGER NOT NULL DEFAULT 1,
        kind           TEXT NOT NULL,
        spec           TEXT NOT NULL,
        action         TEXT NOT NULL,
        anchor_at      INTEGER NOT NULL,
        last_run_at    INTEGER,
        last_thread_id TEXT,
        last_outcome   TEXT,
        last_error     TEXT,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );
      -- A mark on threads started by a scheduled prompt (the clock icon in the list). The mark remains even if the job is deleted.
      ALTER TABLE threads ADD COLUMN schedule_job_id TEXT;
    `
  },
  {
    version: 19,
    name: 'scheduled-jobs-last-skip-at',
    up: `
      -- Observation from TODO 351 (wave 18 bundle D): 'last run' (last_run_at, the run that happened) and 'skipped'
      -- (recordSkip rewrites only the result and does not move last_run_at) can read as pointing at different runs.
      -- Keep the scheduled time of the skipped run itself in a separate column and show both times in the list.
      ALTER TABLE scheduled_jobs ADD COLUMN last_skip_at INTEGER;
    `
  },
  {
    version: 21,
    name: 'thread-interrupted',
    up: `
      -- TODO 521 (wave 26 bundle B): a mark that a response stopped partway. The value is a reason code (interrupt-* in
      -- shared/reason.ts), and NULL means it did not stop. The only writer is main's SessionManager
      -- (set on a failed result or when the process ends mid-turn, cleared when the next turn starts normally).
      -- It holds no body text (constraints 9 / 10). 20 is a skipped number (bundle A took 22 because 21 had already reached main first).
      ALTER TABLE threads ADD COLUMN interrupted TEXT;
    `
  },
  {
    version: 22,
    name: 'web-history-favorites',
    up: `
      -- TODO 522 (ARCHITECTURE.md 5.2.1, wave 26 bundle A. The number was going to be 20, but 21 (bundle B) reached main first.
      -- A DB already at 21 would silently skip 20, so it became 22): history and Favorites for the Sidebar's web mode.
      -- The only writer is main's WebDataStore (the index process does not touch it). Only titles, URLs, and times; no page body.
      -- URLs go through persistableWebUrl before saving (drop the query if it matches the redaction table; if it still matches, do not keep it).
      -- History is 1 row per URL (visited_at is advanced on each visit). The cap is 1,000 rows / 90 days (oldest removed first).
      CREATE TABLE web_history (
        id         INTEGER PRIMARY KEY,
        url        TEXT NOT NULL UNIQUE,
        title      TEXT NOT NULL DEFAULT '',
        visited_at INTEGER NOT NULL
      );
      CREATE INDEX web_history_visited ON web_history(visited_at);
      -- Favorites are added by the user with the star. The order is position (reordered by drag). There are no folders.
      CREATE TABLE web_favorites (
        id         INTEGER PRIMARY KEY,
        url        TEXT NOT NULL UNIQUE,
        title      TEXT NOT NULL DEFAULT '',
        position   INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `
  },
  {
    version: 23,
    name: 'thread-worktrees',
    up: `
      -- TODO 633 stage 1 / 700 (wave 33 bundle A, ARCHITECTURE 4.4). The only writer is main's SessionManager.
      -- worktree_cwd: if the conversation moved into a worktree midway, the path of that worktree (NULL = still the original cwd).
      -- Files, the BottomBar git summary, and resume (the cwd for --resume) look at this. The list grouping stays by cwd.
      -- outside_write_at: for a run split off into a worktree, the time a write outside the worktree (to the main working copy) was last seen (700).
      ALTER TABLE threads ADD COLUMN worktree_cwd TEXT;
      ALTER TABLE threads ADD COLUMN outside_write_at INTEGER;
      -- Worktrees this conversation created (the destination it moved to, children that ran in a worktree, and launch specifications). They are subject to cleanup when the conversation is deleted.
      -- If removed by cleanup, the row is removed too. If kept, the reason (changes / unpushed / locked / failed / unsafe) is written to kept.
      -- Only the path and branch; no contents (constraints 9 / 10).
      CREATE TABLE thread_worktrees (
        thread_id  TEXT NOT NULL,
        path       TEXT NOT NULL,
        branch     TEXT,
        origin     TEXT NOT NULL,
        repo_cwd   TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        kept       TEXT,
        PRIMARY KEY (thread_id, path)
      );
    `
  },
  {
    version: 24,
    name: 'thread-worktrees-restore',
    up: `
      -- Fix from the TODO 633 code-review (wave 33, ARCHITECTURE 4.4). The only writer is main's SessionManager.
      -- removed_head: the HEAD commit of a worktree removed by cleanup. When the conversation is restored, it is recreated from this commit
      -- with the same path and branch name (owner decision 2026-10-11). NULL = not removed (alive or kept).
      -- Rows for removed worktrees are kept in the table (previously the row was deleted along with the worktree).
      ALTER TABLE thread_worktrees ADD COLUMN removed_head TEXT;
      -- worktree_lost: the path of a worktree that could not be recreated at restore. The conversation goes back to the original cwd and a mark is shown on its list row
      -- (no dialog is shown, per TODO 167). Cleared the next time it enters a worktree.
      ALTER TABLE threads ADD COLUMN worktree_lost TEXT;
    `
  },
  {
    version: 25,
    name: 'scheduled-jobs-max-runs',
    up: `
      -- TODO 725 (wave 34 bundle A, ARCHITECTURE.md 6.2.4): a cap on the number of scheduled runs. The only writer is main's
      -- ScheduledJobStore. max_runs: null = unlimited. run_count: the number of runs that actually happened (skipped and
      -- unsupported runs are not counted). Toggling enabled -> disabled -> enabled restarts run_count from 0
      -- (ScheduledJobStore.updateJob). It does not apply to 'once' (spec.kind === 'once') - always null.
      ALTER TABLE scheduled_jobs ADD COLUMN max_runs INTEGER;
      ALTER TABLE scheduled_jobs ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    version: 26,
    name: 'web-favicons',
    up: `
      -- TODO 722 (wave 34 bundle B, ARCHITECTURE 5.2.1): show a favicon on history / Favorite rows.
      -- The favicon is kept **per host** (shared by history and Favorites, separate from the tab favicon - 579).
      -- host is filled in at write time (recordVisit / addFavorite(sBatch)) with aios_web_host(url).
      -- Existing rows stay NULL, so this migration backfills them all at once (the UPDATE below).
      CREATE TABLE web_favicons (
        host       TEXT PRIMARY KEY,
        icon       TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      ALTER TABLE web_history ADD COLUMN host TEXT;
      ALTER TABLE web_favorites ADD COLUMN host TEXT;
      CREATE INDEX web_history_host ON web_history(host);
      CREATE INDEX web_favorites_host ON web_favorites(host);
      UPDATE web_history SET host = aios_web_host(url) WHERE host IS NULL;
      UPDATE web_favorites SET host = aios_web_host(url) WHERE host IS NULL;
    `
  },
  {
    version: 27,
    name: 'web-favicons-failed-at',
    up: `
      -- TODO 743 (wave 35 bundle A, ARCHITECTURE 5.2.1): backfill Favorite favicons in the background at startup.
      -- A host that failed is not retried for 7 days. icon stays NOT NULL (so as not to add to the meaning of 'a row with no icon'
      -- across the app), and a failure record is distinguished by an empty-string icon + this failed_at
      -- (WebDataStore.markFaviconFailed / hostsWithoutFavicon; rows with a real icon are never overwritten).
      ALTER TABLE web_favicons ADD COLUMN failed_at INTEGER;
    `
  },
  {
    version: 28,
    name: 'thread-viewer-history',
    up: `
      -- TODO 772 (wave 36 bundle B, ARCHITECTURE 5.3): keep the viewer's back / forward history per conversation. The only writer is main's
      -- ViewerHistoryService. history is JSON of {entries:[{uri,highlight}], index} (up to the latest 50 steps, no body text).
      -- It is not a column of threads so that several KB are not carried every time a row is read (list delivery). Being a separate table with a foreign key,
      -- it is deleted together with DELETE FROM threads in the 3-minute physical delete (526) (a logical delete keeps it, and restore brings it back).
      CREATE TABLE thread_viewer_history (
        thread_id  TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        history    TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `
  },
  {
    version: 29,
    name: 'clip-permission-request-input',
    up: `
      -- TODO 838: the payload.input of an approval request (permission_request) kept things like the full text of a Write intact
      -- (contrary to the 4.3.1 rule 'do not store huge bodies of arguments', and also to constraint 9). Existing rows are trimmed again by the at-save rules (each string 1,000 characters,
      -- arrays 50 items). Only long rows are targeted. They are already redacted, so redaction is not applied again.
      -- The space is not reclaimed until a VACUUM (not done automatically).
      -- To parse the JSON of a large payload only once per row, payload_bytes is computed in a separate statement from the rewritten value.
      UPDATE thread_events
         SET payload = aios_clip_permission_payload(payload)
       WHERE kind = 'permission_request' AND length(payload) > 2000;
      UPDATE thread_events
         SET payload_bytes = length(CAST(payload AS BLOB))
       WHERE kind = 'permission_request' AND payload_bytes <> length(CAST(payload AS BLOB));
    `
  },
  {
    version: 30,
    name: 'chunk-id-high-water',
    up: `
      -- TODO 965 (wave 51 bundle D): do not reuse chunks.id (= the rowid of chunk_fts). chunks.id is INTEGER PRIMARY KEY but
      -- not AUTOINCREMENT, so it becomes 'max + 1', and when the top rows are deleted the same rowid is handed to a different document. Even if you INSERT with a rowid that already exists in the contentless
      -- chunk_fts, it is not an error, and the new terms are added while the old terms remain (terms from a deleted file hit a different document).
      -- Moreover, the old terms can never be removed (DELETE only places a tombstone on the last inserted version; docs/notes/wave51.md).
      -- Making it AUTOINCREMENT would require rebuilding the table (copying 7.1 million rows in main), so here we only add a 1-row high-water table.
      -- The only writer is IndexStore in the index process (replaceChunks assigns ids above last_id itself and advances last_id).
      -- rebuild_below: the seed of the high-water mark (= the max id of chunks / chunk_fts at the time this table was created). Documents that have chunks with an id at or below this
      -- may have a dirty FTS because of rowid reuse, and the index process's idle work (upkeep.ts) re-indexes them little by little.
      -- **This only creates the table; the seed is inserted when the index process opens** (IndexStore.seedChunkIdSeq). Index tables are not read
      -- on main's JS thread (constraint 8.1, test/index-bundle.test.ts). Only the index process writes to chunks, so ids do not move from the migration
      -- until the index process opens, and the seed is the same.
      -- Keep it idempotent (there is a test that resets user_version and applies it again).
      CREATE TABLE IF NOT EXISTS chunk_id_seq (
        id            INTEGER PRIMARY KEY CHECK (id = 1),
        last_id       INTEGER NOT NULL,
        rebuild_below INTEGER NOT NULL
      );
    `
  },
  {
    version: 31,
    name: 'documents-recent',
    up: `
      -- TODO 999 (wave 53 bundle B) used to create the partial index documents_recent for 'recent files' here. In fix bundle X (review)
      -- the contents were removed: a migration runs on main's JS thread, and a CREATE INDEX on documents with over 1 million rows holds main for several seconds
      -- (contrary to constraint 8.1, 'execute not a single index SQL statement in main'). The index is created by IndexStore in the index process when it opens, using
      -- CREATE INDEX IF NOT EXISTS (IndexStore.ensureRecentIndex). The number is not renumbered (already used, phase0-4.md):
      -- a DB that already applied 31 has the index and IF NOT EXISTS passes through, and a DB that has not only gets user_version raised to 31.
      SELECT 1;
    `
  },
  {
    version: 32,
    name: 'scheduled-jobs-strict-off',
    up: `
      -- TODO 1015 (wave 55): the default of strict mode for scheduled jobs was returned to OFF (overturning 959's 'default ON'). Jobs created after 959 are
      -- strongly suspected of being 'still on the default ON', and the stored value alone cannot tell whether the user set it, so every job with a saved prompt is set to false
      -- (owner decision 2026-10-26). Outbound sends are always asked about even when not strict.
      UPDATE scheduled_jobs
         SET action = json_set(action, '$.approvalStrict', json('false'))
       WHERE kind = 'prompt' AND json_valid(action);
    `
  },
  {
    version: 33,
    name: 'plugin-task-state',
    up: `
      -- TODO 952 stage 1 (wave 56 bundle A): the state a plugin's scheduled task carries over (the position to continue from. For aios.gmail, the historyId and
      -- the pageToken of the full import). The plugin keeps no state of its own; main stores the state returned by the task here
      -- and hands it back in the arguments of the next call. No body text is stored (the canonical copy is plugin_documents, constraint 9). Deleted when the plugin is removed or on logout.
      CREATE TABLE IF NOT EXISTS plugin_task_state (
        plugin_id  TEXT NOT NULL,
        task_id    TEXT NOT NULL,
        state      TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, task_id)
      );
    `
  },
  {
    version: 34,
    name: 'thread-os-sandbox',
    up: `
      -- TODO 1106 (wave 68 bundle A, ARCHITECTURE 4.2.4): a per-thread OS sandbox (launch the backend with the sandbox enabled).
      -- Existing rows are OFF (the default for interactive threads). Unattended threads (scheduled jobs) are turned ON when created (owner decision 2026-11-03).
      ALTER TABLE threads ADD COLUMN os_sandbox INTEGER NOT NULL DEFAULT 0;
    `,
    skipIfColumn: { table: 'threads', column: 'os_sandbox' }
  },
  {
    version: 35,
    name: 'triggers',
    up: `
      -- TODO 1216 (wave 84 bundle A, ARCHITECTURE 6.2.6): triggers. Each event reported by an extension starts one unattended conversation.
      -- trigger_rules: the user's rules (per trigger). Disabled by default. capped_* is 'the number skipped today because of the cap' (not carried over).
      CREATE TABLE IF NOT EXISTS trigger_rules (
        plugin_id    TEXT NOT NULL,
        trigger_id   TEXT NOT NULL,
        enabled      INTEGER NOT NULL DEFAULT 0,
        instructions TEXT,
        cwd          TEXT,
        model_id     TEXT,
        thinking     TEXT,
        daily_cap    INTEGER NOT NULL DEFAULT 20,
        capped_day   TEXT,
        capped_count INTEGER NOT NULL DEFAULT 0,
        updated_at   INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, trigger_id)
      );
      -- trigger_events: deduplication and the daily count. The key is only a SHA-256 (no contents are kept). No title, reference text, or body (constraint 9).
      -- state: queued / started / failed / gave-up. Old rows are swept by age in days (TriggerStore.sweep).
      CREATE TABLE IF NOT EXISTS trigger_events (
        id          INTEGER PRIMARY KEY,
        plugin_id   TEXT NOT NULL,
        trigger_id  TEXT NOT NULL,
        key_hash    TEXT NOT NULL,
        thread_id   TEXT,
        state       TEXT NOT NULL,
        attempts    INTEGER NOT NULL DEFAULT 0,
        reason      TEXT,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS trigger_events_key ON trigger_events (plugin_id, trigger_id, key_hash);
      CREATE INDEX IF NOT EXISTS trigger_events_created ON trigger_events (plugin_id, trigger_id, created_at);
      -- A mark of the conversation's origin (JSON: pluginId / triggerId / url). The mark in the list and a link in the heading. NULL = a normal conversation.
      ALTER TABLE threads ADD COLUMN trigger_origin TEXT;
    `,
    // The column and two tables go in the same transaction, so if the column exists the tables do too (for the test that rewinds the number and applies again).
    skipIfColumn: { table: 'threads', column: 'trigger_origin' }
  },
  {
    version: 36,
    name: 'trigger-events-pending',
    up: `
      -- Wave 84 fix V (code-review, ARCHITECTURE 6.2.6): the contents of an event that was accepted but has not yet started a conversation (JSON: title / url / cwd /
      -- prompt. No key is kept. title / prompt are after redaction). This is so the queue can be restored across app quits. It is reset to NULL once started, given up on, or
      -- discarded (the contents are held only while waiting).
      ALTER TABLE trigger_events ADD COLUMN pending TEXT;
    `,
    skipIfColumn: { table: 'trigger_events', column: 'pending' }
  },
  {
    version: 37,
    name: 'thread-auto-pick-recommended',
    up: `
      -- TODO 1222 (wave 85 bundle B, ARCHITECTURE 4.2.2): keep the automatic selection of a question's recommendation per conversation. Default OFF.
      -- The value of the earlier global setting (app_settings approval.autoPickRecommended) is not carried over (it simply stops being read).
      ALTER TABLE threads ADD COLUMN auto_pick_recommended INTEGER NOT NULL DEFAULT 0;
    `,
    skipIfColumn: { table: 'threads', column: 'auto_pick_recommended' }
  },
  {
    version: 38,
    name: 'trigger-rules-allowed-tools',
    up: `
      -- TODO 1227 (wave 85 bundle D, ARCHITECTURE 6.2.6): the names of the non-bundled extension's own tools, from the extension that raised the event for that rule,
      -- that may be allowed in an unattended read-only turn (a JSON array of strings). NULL / empty = allow nothing (default). The user chooses them when editing the rule.
      ALTER TABLE trigger_rules ADD COLUMN allowed_tools TEXT;
    `,
    skipIfColumn: { table: 'trigger_rules', column: 'allowed_tools' }
  },
  {
    version: 39,
    name: 'trigger-rules-owner',
    up: `
      -- TODO 1227 fix X (wave 85, security review, ARCHITECTURE 6.2.6): the identity of the extension at the time the rule was enabled / the tool was allowed
      -- (a fact main holds: 'bundled' for bundled, and for external the SHA-256 of the whole extension directory's contents). It is compared with the current identity at startup and when receiving an event,
      -- and if it differs (could not be loaded / replaced / an updated external extension), the rule is set back to disabled and the tool permission is removed.
      -- auto_disabled is the reason at that time ('plugin-missing' / 'plugin-changed'). It returns to NULL when the user writes the rule. The row is not deleted.
      ALTER TABLE trigger_rules ADD COLUMN owner_identity TEXT;
      ALTER TABLE trigger_rules ADD COLUMN auto_disabled TEXT;
    `,
    skipIfColumn: { table: 'trigger_rules', column: 'owner_identity' }
  },
  {
    version: 40,
    name: 'plugin-consents-owner',
    up: `
      -- TODO 1233 (wave 86 bundle A, ARCHITECTURE 7.7): the identity of the extension at the time consent was decided (same value as trigger_rules.owner_identity:
      -- 'bundled' for bundled, and for external the SHA-256 of the whole extension directory's contents). Consent takes effect only for rows matching the current identity
      -- (something else claiming the same id, or an external extension whose contents changed, must re-consent). For NULL (rows before this migration),
      -- if it is bundled now, 'bundled' is filled in; if external, it does not take effect (re-consent).
      ALTER TABLE plugin_consents ADD COLUMN owner_identity TEXT;
    `,
    skipIfColumn: { table: 'plugin_consents', column: 'owner_identity' }
  },
  {
    version: 41,
    name: 'plugin-state-owner',
    up: `
      -- TODO 1237 (wave 87 bundle D, ARCHITECTURE 7.2 / 7.7): the identity of the extension at the time enabled / disabled was decided (same value as plugin_consents.owner_identity:
      -- 'bundled' for bundled, and for external the SHA-256 of the whole extension directory's contents). A row takes effect only when it matches the current identity
      -- (something else claiming the same id, or an external extension whose contents changed, goes back to the default). For NULL (rows before this migration), if it is bundled now,
      -- 'bundled' is filled in; if external, only disabled rows get the current identity filled in at the first computation (the closing side).
      ALTER TABLE plugin_state ADD COLUMN owner_identity TEXT;
      -- A marker for uninstall. If the transaction that deletes rows fails after the directory has been thrown away, it remains and is not cleared until the next startup cleans up the rows, canonical copy, and index documents
      -- (so that consent, rules, and settings do not take effect again while the folder is in the trash).
      CREATE TABLE IF NOT EXISTS plugin_uninstall_pending (
        plugin_id TEXT PRIMARY KEY,
        at        INTEGER NOT NULL
      );
    `,
    skipIfColumn: { table: 'plugin_state', column: 'owner_identity' }
  },
  {
    version: 42,
    name: 'plugin-rows-per-owner',
    up: `
      -- TODO 1246 (wave 89 bundle B, ARCHITECTURE 7.2 / 7.7): keep enabled / disabled and consent in **a row per identity**. owner_identity is added to the primary key,
      -- so bundled ('bundled') and external (SHA-256) become separate rows even with the same id (a write to one does not overwrite the other's disable / deny).
      -- owner_identity is NOT NULL - rows before migrations 40 / 41 (NULL) are moved to '' (no identity). The code reads '' as null.
      -- The table is rebuilt. Traces of an interrupted run (a leftover _new) are dropped first, and running it again on an already rebuilt table gives the same result (COALESCE is harmless).
      DROP TABLE IF EXISTS plugin_state_new;
      CREATE TABLE plugin_state_new (
        plugin_id      TEXT NOT NULL,
        enabled        INTEGER NOT NULL DEFAULT 1,
        updated_at     INTEGER NOT NULL,
        owner_identity TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (plugin_id, owner_identity)
      );
      INSERT INTO plugin_state_new (plugin_id, enabled, updated_at, owner_identity)
        SELECT plugin_id, enabled, updated_at, COALESCE(owner_identity, '') FROM plugin_state;
      DROP TABLE plugin_state;
      ALTER TABLE plugin_state_new RENAME TO plugin_state;

      DROP TABLE IF EXISTS plugin_consents_new;
      CREATE TABLE plugin_consents_new (
        plugin_id      TEXT NOT NULL,
        capability     TEXT NOT NULL,
        decision       TEXT NOT NULL,
        at             INTEGER NOT NULL,
        owner_identity TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (plugin_id, capability, owner_identity)
      );
      INSERT INTO plugin_consents_new (plugin_id, capability, decision, at, owner_identity)
        SELECT plugin_id, capability, decision, at, COALESCE(owner_identity, '') FROM plugin_consents;
      DROP TABLE plugin_consents;
      ALTER TABLE plugin_consents_new RENAME TO plugin_consents;
    `
  },
  {
    version: 43,
    name: 'role-grants',
    up: `
      -- TODO 983 stage 1 (wave 89 bundle A, ARCHITECTURE 4.2.5): a per-role permission table. The roles for stages 1 to 3 are a single scheduled job (role_key = 'job:<jobId>').
      -- Rows are added by 'allow this role from now on' in the approval slot. Values are stored only after redaction (command-exact matching uses a hash). tool_result is not kept.
      -- The only writer is main's RoleGrantStore. Rows are verified on every read, and mismatching rows do not take effect (the closing side).
      CREATE TABLE IF NOT EXISTS role_grants (
        id           TEXT PRIMARY KEY,
        role_key     TEXT NOT NULL,
        tool_name    TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject      TEXT,
        subject_hash TEXT,
        access       TEXT,
        scope        TEXT NOT NULL,
        thread_id    TEXT,
        expires_at   INTEGER,
        source       TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        last_used_at INTEGER,
        use_count    INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS role_grants_role ON role_grants (role_key);
    `
  },
  {
    version: 44,
    name: 'scheduled-jobs-snooze',
    up: `
      -- TODO 1265 (wave 94 bundle D, ARCHITECTURE 6.2.4): a reminder's snooze. The time (epoch ms) it notifies again, or NULL.
      -- Independent of the repeat's anchor (anchor_at). Existing rows keep their kind ('prompt' / 'plugin' / ...) and get NULL.
      ALTER TABLE scheduled_jobs ADD COLUMN snooze_at INTEGER;
    `,
    skipIfColumn: { table: 'scheduled_jobs', column: 'snooze_at' }
  },
  {
    version: 45,
    name: 'roles',
    up: `
      -- TODO 972 (wave 96 bundle A, ARCHITECTURE 4.3.4): a role (shown to the user as a "Teammate") is the parent of conversations.
      -- One row = the things that stay the same across its conversations: name, working folder (NULL = a scratch area per conversation),
      -- standing instructions (the user's own text, kept as written like a scheduled prompt) and the default Model / Thinking.
      -- Later items add their own columns (allowed connectors, the permission table 983, the hand-over memory 984).
      -- No role row is made for existing conversations (owner decision 2026-11-21: no default role).
      CREATE TABLE IF NOT EXISTS roles (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        cwd          TEXT,
        instructions TEXT NOT NULL DEFAULT '',
        model_id     TEXT,
        thinking     TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
    `
  },
  {
    version: 46,
    name: 'thread-role',
    up: `
      -- TODO 972: the role a conversation belongs to (roles.id), or NULL. Existing rows stay NULL (they are listed as before).
      ALTER TABLE threads ADD COLUMN role_id TEXT;
    `,
    skipIfColumn: { table: 'threads', column: 'role_id' }
  },
  {
    version: 47,
    name: 'role-approval-strict',
    up: `
      -- TODO 983 stage 4 (wave 97 bundle A, ARCHITECTURE 4.2.5): a Teammate's strict-mode toggle (default OFF, owner decision 2026-11-21).
      -- When 1, every conversation started under the role (by hand or by a scheduled job) starts in strict mode; a job's own
      -- approvalStrict is combined with OR (the closing side). Existing roles get 0 (unchanged behaviour).
      ALTER TABLE roles ADD COLUMN approval_strict INTEGER NOT NULL DEFAULT 0;
    `,
    skipIfColumn: { table: 'roles', column: 'approval_strict' }
  },
  {
    version: 48,
    name: 'thread-started-unattended',
    up: `
      -- TODO 1289 (code-review, wave 97 fix Y, ARCHITECTURE 7.6.9): 1 = a bundle conversation started from an unattended turn (a scheduled
      -- job's, or another such bundle's). Its turns that a person did not start count as unattended across a restart. Written only by
      -- main's ThreadStore. Existing rows get 0 (before this the mark was in memory only and is gone anyway).
      ALTER TABLE threads ADD COLUMN started_unattended INTEGER NOT NULL DEFAULT 0;
    `,
    skipIfColumn: { table: 'threads', column: 'started_unattended' }
  },
  {
    version: 49,
    name: 'thread-drill',
    up: `
      -- TODO 982 (ARCHITECTURE 4.2.5 "drill"): 1 = a drill conversation that has not been sent yet, 2 = its one run was sent. 0 = not a drill.
      -- Written only by main's ThreadStore; never cleared (the gateway stops outward operations while it is non-zero). Existing rows get 0.
      ALTER TABLE threads ADD COLUMN drill INTEGER NOT NULL DEFAULT 0;
      -- The operations a drill stopped (one row each), for the list shown after the run and "allow from now on" (TODO 1292 item 2).
      -- Only the smallest description is kept - a path, a masked command or URL, a recipient, a masked subject, the body's length - never the
      -- body (constraints 9 / 10). grant_candidates is the JSON of the rows "allow from now on" would add (the same values role_grants keeps),
      -- decided by main when the op was stopped; grant_refusal is why there is none.
      CREATE TABLE IF NOT EXISTS drill_ops (
        id               TEXT PRIMARY KEY,
        thread_id        TEXT NOT NULL,
        created_at       INTEGER NOT NULL,
        tool_use_id      TEXT,
        tool_name        TEXT NOT NULL,
        target_kind      TEXT,
        target           TEXT,
        subject          TEXT,
        size             INTEGER,
        grant_candidates TEXT,
        grant_refusal    TEXT,
        granted_at       INTEGER
      );
      CREATE INDEX IF NOT EXISTS drill_ops_thread ON drill_ops (thread_id, created_at);
    `,
    skipIfColumn: { table: 'threads', column: 'drill' }
  },
  {
    version: 50,
    name: 'plugin-documents-uri-index',
    up: `
      -- TODO 1284 item 2: PluginDocumentStore.readByUri looks a row up by uri inside one owner's namespace. The table's only index is its
      -- (source, source_id) primary key, so that lookup scanned every row. uri is NOT NULL but not unique (two documents may share one), so this
      -- is a plain index; source is the second column so the owner test is answered from the index alone. IF NOT EXISTS lets it be re-applied.
      CREATE INDEX IF NOT EXISTS plugin_documents_uri ON plugin_documents (uri, source);
    `
  },
  {
    version: 51,
    name: 'thread-import-pending',
    up: `
      -- TODO 1318 (review X, ARCHITECTURE 8.6): the id of the import run that is adding this thread, until the file's second tag check
      -- passes; NULL for every other thread. Such a row is also written with deleted_at set, so every read of live threads misses it, and
      -- this column keeps it out of the deleted list and its restore. The run publishes its rows in one statement (both columns back to
      -- NULL); a failed run removes them, and what is left (a failed cleanup, a crash, a quit) is removed at the next launch.
      -- Written only by main's ThreadStore. Existing rows get NULL (no table rewrite).
      ALTER TABLE threads ADD COLUMN import_pending TEXT;
    `,
    skipIfColumn: { table: 'threads', column: 'import_pending' }
  },
  {
    version: 52,
    name: 'trigger-rules-batch-minutes',
    up: `
      -- TODO 1392 stage 2 (ARCHITECTURE 6.2.6): trigger_rules.batch_minutes = collect events for this many minutes and start one conversation for
      -- all of them; 0 (the default) = one conversation per event, as before. Written only by main's TriggerStore. Existing rows get 0 (no behaviour change).
      -- An older build's SELECT / upsert never name this column, so it keeps the value.
      ALTER TABLE trigger_rules ADD COLUMN batch_minutes INTEGER NOT NULL DEFAULT 0;
    `,
    skipIfColumn: { table: 'trigger_rules', column: 'batch_minutes' }
  },
  {
    version: 53,
    name: 'write-proposals',
    up: `
      -- TODO 1392 stage 3a (ARCHITECTURE 6.2.6.1): the proposals an unattended trigger conversation made instead of writing. One row per proposal, written only by main's
      -- ProposalStore. payload is the frozen content (the AI's arguments, the extension's preview and execution material) as canonical JSON; it is the one copy of the
      -- text until the row reaches a final state, then it is set to NULL (only its length stays). It lives in the encrypted DB (constraint 11) and is never logged.
      -- event_hash is the SHA-256 of the event key (never the key); (plugin_id, tool, event_hash) is what "one proposal per event" and "declined: do not propose again" look at.
      -- CREATE ... IF NOT EXISTS so the migration can be applied again over a half-applied one.
      CREATE TABLE IF NOT EXISTS write_proposals (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id     TEXT NOT NULL,
        plugin_id     TEXT NOT NULL,
        trigger_id    TEXT NOT NULL,
        tool          TEXT NOT NULL,
        tool_fp       TEXT NOT NULL,
        identity      TEXT NOT NULL,
        event_hash    TEXT NOT NULL,
        hash          TEXT NOT NULL,
        state         TEXT NOT NULL,
        irreversible  INTEGER NOT NULL DEFAULT 0,
        payload       TEXT,
        body_len      INTEGER NOT NULL DEFAULT 0,
        failure       TEXT,
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS write_proposals_thread ON write_proposals (thread_id, state);
      CREATE INDEX IF NOT EXISTS write_proposals_event ON write_proposals (plugin_id, tool, event_hash);
    `
  },
  {
    version: 54,
    name: 'thread-sandbox-missing',
    up: `
      -- TODO 1405 (3, ARCHITECTURE 4.2.4): 1 = the conversation was created with the OS sandbox wanted (a scheduled job, a trigger, a Teammate or a
      -- drill) but the backend could not use it, so it started WITHOUT. The scheduled-job and trigger lists show a small mark for the last run's
      -- conversation. Written only by main's ThreadStore; cleared when the sandbox is turned ON later. Not exported. Existing rows get 0.
      ALTER TABLE threads ADD COLUMN sandbox_missing INTEGER NOT NULL DEFAULT 0;
    `,
    skipIfColumn: { table: 'threads', column: 'sandbox_missing' }
  },
  {
    version: 55,
    name: 'thread-viewer-recents',
    up: `
      -- TODO 1485 (ARCHITECTURE 5.2): what a conversation showed in the viewer, for the "recent" section of the start screen. The list is
      -- read per working folder through threads.cwd, so the folder is not stored here: a deleted conversation drops out, a restored one comes
      -- back, and the rows go with the conversation. URIs and times only, at most 20 rows per conversation. Written only by main's ThreadStore.
      CREATE TABLE IF NOT EXISTS thread_viewer_recents (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        uri       TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, uri)
      );
      CREATE INDEX IF NOT EXISTS thread_viewer_recents_opened ON thread_viewer_recents(opened_at);
    `
  },
  {
    version: 56,
    name: 'clip-tool-use-input',
    // TODO 1571: `tool_use` rows saved before TODO 1531 by a backend that hands its arguments over whole still hold the body of a write
    // (constraint 9). They are cut by the rule of save time (common/clip-json.ts). Only rows not marked as already cut, and only those the
    // limits would change, are rewritten, so a second run changes nothing. The two conditions in front of the function keep it off the rest
    // (a string over the limit or an array over the item limit cannot fit in 100 characters). `payload_bytes = -1` marks the rewritten rows.
    up: `
      UPDATE thread_events SET payload = aios_clip_tool_use_payload(payload), payload_bytes = -1
       WHERE kind = 'tool_use' AND length(payload) > 100 AND instr(payload, '"truncated":false') > 0
         AND aios_tool_use_over_limit(payload);
      UPDATE thread_events SET payload_bytes = length(CAST(payload AS BLOB)) WHERE payload_bytes = -1;
    `
  }
]

/** The parsed payload of a `tool_use` row whose arguments are not yet cut and are over the limits; null for anything else (broken JSON too). */
function uncutToolUse(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!isRecord(parsed) || parsed['truncated'] === true || !exceedsStoredLimits(parsed['input'])) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Functions callable from a migration's SQL. SQLite's lower() folds only ASCII,
 * so path folding (NFC + toLowerCase) uses the JS implementation as it is (migration 15).
 */
function registerMigrationFunctions(db: Database): void {
  db.function('aios_fold_path', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? foldPath(value) : null
  )
  // TODO 722: used by migration 26's UPDATE to fill the host column of the existing web_history / web_favorites.
  // TODO 838: migration 29. The same truncation as at save time (common/clip-json.ts). Broken JSON is left alone.
  db.function('aios_clip_permission_payload', { deterministic: true }, (value: unknown) => {
    if (typeof value !== 'string') return value
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || !('input' in parsed)) return value
      const record = parsed as Record<string, unknown>
      return JSON.stringify({ ...record, input: clipPermissionInput(record['input'] as JsonValue) })
    } catch {
      return value
    }
  })
  // TODO 1571: migration 56.
  db.function('aios_tool_use_over_limit', { deterministic: true }, (value: unknown) => (uncutToolUse(value) === null ? 0 : 1))
  db.function('aios_clip_tool_use_payload', { deterministic: true }, (value: unknown) => {
    const record = uncutToolUse(value)
    if (record === null) return value
    try {
      return JSON.stringify({ ...record, ...storedToolInput(record['input'] as JsonValue, false) })
    } catch {
      return value
    }
  })
  db.function('aios_web_host', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? webHostOf(value) : null
  )
}

/**
 * The latest migration number this version of aios knows. The downgrade safety net
 * (TODO 103) uses it to decide "the DB is newer".
 */
export const LATEST_KNOWN_MIGRATION = MIGRATIONS.reduce(
  (max, migration) => Math.max(max, migration.version),
  0
)

/**
 * The downgrade safety net (TODO 103, wave 11 bundle G). In a migration scheme that only moves forward with the single `user_version`,
 * **opening a DB made by a newer version with an older version risks the old version's SQL writing columns and tables
 * that only the new version knows about, without knowing them** (the section after Phase 3: it has the same root as the known pitfall
 * that when numbers collide one side is silently skipped - "`user_version` points beyond what this version knows").
 * It carries `dbVersion` (the actual `user_version`) and `knownVersion` (the latest migration number
 * this version knows). **The caller (both main and the index process) must catch this exception before writing and exit without opening** -
 * degrading to memory-only looks safe because the DB is not overwritten, but to the user it only looks like "the scan started over",
 * while in fact the newer version's data is left untouched, which is confusing.
 */
export class DatabaseTooNewError extends Error {
  constructor(
    readonly dbVersion: number,
    readonly knownVersion: number
  ) {
    super(`database user_version ${dbVersion} is newer than the ${knownVersion} this build knows`)
    this.name = 'DatabaseTooNewError'
  }
}

export function runMigrations(db: Database): number {
  const current = db.pragma('user_version', { simple: true }) as number
  if (current > LATEST_KNOWN_MIGRATION) throw new DatabaseTooNewError(current, LATEST_KNOWN_MIGRATION)
  let applied = current
  if (MIGRATIONS.some((migration) => migration.version > applied)) registerMigrationFunctions(db)

  for (const migration of MIGRATIONS) {
    if (migration.version <= applied) continue
    const started = Date.now()
    db.exec('BEGIN')
    try {
      const skip = migration.skipIfColumn
      if (skip === undefined || !hasColumn(db, skip.table, skip.column)) db.exec(migration.up)
      // pragma uses string interpolation, but version comes from the constant table above, not from external input.
      db.pragma(`user_version = ${migration.version}`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    applied = migration.version
    log.info('db.migrated', {
      version: migration.version,
      name: migration.name,
      ms: Date.now() - started
    })
  }

  return applied
}
