/**
 * The SQLite schema of Izzy's storage (#155): every store's tables, and the schema's versioning.
 *
 * `PRAGMA user_version` holds the schema version. Each version is one step; pending steps run in
 * one `BEGIN IMMEDIATE` transaction. Before a real file that already holds anything (a table,
 * index, view or trigger, whatever its version) is changed, a copy is written beside it with
 * `VACUUM INTO`, outside the transaction, to a path that must not exist, and made mode 0600:
 * `<name>.pre-v<N>.sqlite`, N being the first version the change applies (for the default file,
 * `isambard.pre-v2.sqlite` before version 2). That copy is the only snapshot the schema change keeps. A new,
 * empty file and the in-memory database get no copy.
 *
 * The two vector tables (`memory_vec`, `memory_embeddings`) are not here: they are created by the vector feature whenever it is
 * enabled and they are missing, independently of the schema version.
 */
import type { Database } from 'bun:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import path from 'node:path';
import { immediateTransaction, refuseThenable } from './transaction';
import { DatabaseOpenRefusedError, SchemaCopyExistsError } from '@/errors';

/** The in-memory database path, the one path exempt from the file, WAL and pre-change copy rules. */
export const MEMORY_DATABASE_PATH = ':memory:';

/**
 * One schema version: the statements that take the file from `version - 1` to `version`. `apply`
 * is synchronous and returns nothing, so a promise-returning (async) step is a type error.
 */
export interface SchemaStep {
    readonly version: number
    readonly apply:   (db: Database) => undefined
}

/** Version 1: every table and index of every store (the vector tables apart). */
export const SCHEMA_V1_SQL = String.raw`
CREATE TABLE memories (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  path             TEXT NOT NULL UNIQUE,
  dir              TEXT GENERATED ALWAYS AS (CASE WHEN instr(substr(path, 2), '/') = 0 THEN '/'
                     ELSE rtrim(rtrim(path, replace(path, '/', '')), '/') END) STORED,
  namespace        TEXT GENERATED ALWAYS AS (substr(path, 2, CASE WHEN instr(substr(path, 2), '/') = 0
                     THEN length(path) ELSE instr(substr(path, 2), '/') - 1 END)) STORED,
  content          TEXT NOT NULL,
  content_type     TEXT NOT NULL,
  content_hash     TEXT NOT NULL,           -- sha256 hex of path || '\n' || content
  metadata         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata) AND json_type(metadata) = 'object'),
  access_count     INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  last_accessed_at TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  expires_at       INTEGER
) STRICT;
CREATE INDEX memories_dir               ON memories(dir, created_at, id);
CREATE INDEX memories_namespace_updated ON memories(namespace, updated_at DESC, id DESC);
CREATE INDEX memories_expires           ON memories(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE memory_tags (
  tag       TEXT NOT NULL,                  -- lower-case
  memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  PRIMARY KEY (tag, memory_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX memory_tags_by_memory ON memory_tags(memory_id);
CREATE TABLE contacts (
  person_id       TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  notes           TEXT,
  internal        TEXT CHECK (internal IS NULL OR json_valid(internal)),  -- today's optional _internal object, kept whole
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE contact_identifiers (
  person_id        TEXT NOT NULL REFERENCES contacts(person_id) ON DELETE CASCADE,
  position         INTEGER NOT NULL,       -- keeps the order of the identifiers array
  platform         TEXT NOT NULL,
  value            TEXT NOT NULL,
  normalized_value TEXT NOT NULL,          -- lower-case, trimmed (existing rule)
  PRIMARY KEY (person_id, position)
) STRICT, WITHOUT ROWID;
CREATE INDEX contact_identifiers_lookup ON contact_identifiers(platform, normalized_value);

CREATE TABLE allowlist (
  person_id TEXT PRIMARY KEY REFERENCES contacts(person_id) ON DELETE CASCADE,
  added_at  TEXT NOT NULL,
  added_by  TEXT NOT NULL,
  notes     TEXT
) STRICT, WITHOUT ROWID;
CREATE TABLE calendar_registrations (
  scope      TEXT PRIMARY KEY,             -- a user id, or 'SHARED'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE calendar_servers (
  scope       TEXT NOT NULL REFERENCES calendar_registrations(scope) ON DELETE CASCADE,
  position    INTEGER NOT NULL,            -- order in the user's list
  server_id   TEXT NOT NULL,               -- existing uuid; data, not a key (today nothing makes it unique)
  description TEXT NOT NULL,
  server_url  TEXT NOT NULL,
  username    TEXT NOT NULL,
  password    TEXT NOT NULL,
  PRIMARY KEY (scope, position)
) STRICT, WITHOUT ROWID;

CREATE TABLE calendar_entries (
  scope           TEXT NOT NULL,
  server_position INTEGER NOT NULL,
  position        INTEGER NOT NULL,
  calendar_path   TEXT NOT NULL,
  label           TEXT NOT NULL,
  PRIMARY KEY (scope, server_position, position),
  FOREIGN KEY (scope, server_position) REFERENCES calendar_servers(scope, position) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE discord_channels (
  channel_id TEXT PRIMARY KEY,
  scope      TEXT NOT NULL,                -- guild id, or 'DM'
  is_muted   INTEGER NOT NULL DEFAULT 0 CHECK (is_muted IN (0,1)),
  well_known TEXT,                         -- general | catch-up | perch-time | fallback
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX        discord_channels_scope      ON discord_channels(scope);
CREATE UNIQUE INDEX discord_channels_well_known ON discord_channels(well_known) WHERE well_known IS NOT NULL;
CREATE TABLE session_journal (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  role       TEXT NOT NULL,
  at         TEXT NOT NULL,
  type       TEXT NOT NULL,
  entry      TEXT NOT NULL CHECK (json_valid(entry)),   -- the whole validated entry
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX session_journal_role_at ON session_journal(role, at, id);

CREATE TABLE session_resume (
  role       TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE operational_state (
  owner      TEXT NOT NULL,                -- discord | bsky
  name       TEXT NOT NULL,                -- e.g. channels/<id>/checkpoint
  content    TEXT NOT NULL,                -- JSON text; validity is the reader's decision, as today
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner, name)
) STRICT, WITHOUT ROWID;
CREATE TABLE outbox (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  service         TEXT NOT NULL,
  priority        INTEGER NOT NULL,        -- 0 high, 1 medium, 2 low
  dedupe_key      TEXT NOT NULL,
  next_attempt_at TEXT,
  item            TEXT NOT NULL CHECK (json_valid(item)),   -- the whole validated outbox item
  expires_at      INTEGER NOT NULL,
  UNIQUE (service, priority, dedupe_key)
) STRICT;
CREATE INDEX outbox_due ON outbox(service, priority, seq);
CREATE TABLE allowlist_sagas (
  id         TEXT PRIMARY KEY,
  state      TEXT NOT NULL,                -- pending_name | pending_review | completed
  saga       TEXT NOT NULL CHECK (json_valid(saga)),    -- the whole validated saga
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE approved_actions (
  id                     TEXT PRIMARY KEY,
  state                  TEXT NOT NULL,    -- approved | sending | executed | failed | unverified
  type                   TEXT NOT NULL,
  params                 TEXT NOT NULL CHECK (json_valid(params)),
  approval_channel_id    TEXT NOT NULL,
  approval_message_id    TEXT NOT NULL,
  claim_id               TEXT,
  failure_kind           TEXT,
  last_error             TEXT,
  first_claimed_at       TEXT,
  ambiguous_sends        INTEGER,
  resolved_by            TEXT,
  outcome_report_pending INTEGER CHECK (outcome_report_pending IN (0,1)),   -- NULL = absent
  outcome_notified       INTEGER CHECK (outcome_notified IN (0,1)),
  escalated              INTEGER CHECK (escalated IN (0,1)),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,    -- also the revision that guards compare
  expires_at             INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX approved_actions_state ON approved_actions(state);

CREATE TABLE approved_action_admin_pings (
  action_id  TEXT PRIMARY KEY,             -- no foreign key on purpose: it must outlive any change to the action row
  channel_id TEXT,
  message_id TEXT,
  expires_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE bsky_rejections (
  uuid        TEXT PRIMARY KEY,
  rejected_at TEXT NOT NULL,
  rejection   TEXT NOT NULL CHECK (json_valid(rejection)),   -- the persisted shape, unchanged
  expires_at  INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`;

/**
 * The two permanent triggers of the revision history, by name: version 2 creates them on `memories`.
 * Without either, history is silently not recorded.
 */
export const REVISION_CAPTURE_TRIGGERS = ['memories_revision_update', 'memories_revision_delete'] as const;

/**
 * Version 2: the revision history of the `identity`, `state` and `users` memories (never `events`).
 * `memory_revisions` is permanent data, kept forever and never rewritten, and rooted in no query over
 * `memories`. Each trigger copies the OLD row, with its tags read by subquery: the backend replaces
 * tags after the parent UPDATE, and the foreign-key cascade runs after a BEFORE DELETE trigger, so the
 * old tags are still there. `tags` is the sorted JSON array of the tags just before the change.
 */
export const SCHEMA_V2_SQL = String.raw`
CREATE TABLE memory_revisions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  path              TEXT NOT NULL,
  content           TEXT NOT NULL,
  content_type      TEXT NOT NULL,
  metadata          TEXT NOT NULL CHECK (json_valid(metadata) AND json_type(metadata) = 'object'),
  tags              TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  created_at        TEXT NOT NULL,           -- the memory row's created_at
  source_updated_at TEXT NOT NULL,           -- the memory row's updated_at just before the change
  superseded_at     TEXT NOT NULL,           -- when the change happened
  cause             TEXT NOT NULL CHECK (cause IN ('update', 'delete'))
) STRICT;
CREATE INDEX memory_revisions_path ON memory_revisions(path, id);

CREATE TRIGGER memories_revision_update BEFORE UPDATE OF content, content_type ON memories
WHEN old.namespace IN ('identity', 'state', 'users')
 AND (old.content IS NOT new.content OR old.content_type IS NOT new.content_type)
BEGIN
  INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause)
  VALUES (old.path, old.content, old.content_type, old.metadata,
          (SELECT json_group_array(tag) FROM (SELECT tag FROM memory_tags WHERE memory_id = old.id ORDER BY tag)),
          old.created_at, old.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'update');
END;

CREATE TRIGGER memories_revision_delete BEFORE DELETE ON memories
WHEN old.namespace IN ('identity', 'state', 'users')
BEGIN
  INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause)
  VALUES (old.path, old.content, old.content_type, old.metadata,
          (SELECT json_group_array(tag) FROM (SELECT tag FROM memory_tags WHERE memory_id = old.id ORDER BY tag)),
          old.created_at, old.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delete');
END;
`;

/** The shipped schema steps, oldest first. */
export const SCHEMA_STEPS: readonly SchemaStep[] = [
    {
        version: 1,
        apply:   (db) => {
            db.run(SCHEMA_V1_SQL);
        },
    },
    {
        version: 2,
        apply:   (db) => {
            db.run(SCHEMA_V2_SQL);
        },
    },
];

/** The newest schema version the code knows. */
export const SCHEMA_VERSION = 2;

/** Reads `PRAGMA user_version`. */
export function readUserVersion(db: Database): number {
    // The pragma always returns exactly one row.
    return (db.query<{ user_version: number }, []>('PRAGMA user_version').get() as { user_version: number }).user_version;
}

/** The path of the copy written before the file changes to `version`: `<name>.pre-v<N>.sqlite` beside it. */
export function preChangeCopyPath(file: string, version: number): string {
    return path.join(path.dirname(file), `${path.parse(file).name}.pre-v${version}.sqlite`);
}

/** Refuses a schema version newer than the newest step: the code does not know that schema. */
function refuseTooNew(file: string, version: number, known: number): void {
    if(version > known) {
        throw new DatabaseOpenRefusedError(file, 'schema-too-new', `schema version ${version} is newer than version ${known}, the newest this code knows`);
    }
}

/** True when the database already holds a table, index, view or trigger of its own. */
function holdsAnything(db: Database): boolean {
    // count(*) always returns exactly one row.
    return (db.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get() as { n: number }).n > 0;
}

/** Writes the pre-change copy (mode 0600) before the file changes to `version`; an existing copy path stops the change. */
function writePreChangeCopy(db: Database, file: string, version: number): void {
    const copyPath = preChangeCopyPath(file, version);
    // eslint-disable-next-line n/no-sync -- bun:sqlite is synchronous; the check guards the synchronous VACUUM INTO just below
    if(existsSync(copyPath)) {
        throw new SchemaCopyExistsError(file, copyPath);
    }
    db.query('VACUUM INTO ?').run(copyPath);
    // eslint-disable-next-line n/no-sync -- as above: the copy holds everything the file does, so it is made private at once
    chmodSync(copyPath, 0o600);
}

/**
 * Brings the database at `file` to the newest version in `steps`. A version newer than the newest
 * step is refused (the code does not know its schema), both before and under the write lock. A
 * real file that already holds anything gets its pre-change copy first. The pending steps and the
 * version change commit together or not at all; a step that returns a thenable is refused.
 */
export function migrate(db: Database, file: string, steps: readonly SchemaStep[] = SCHEMA_STEPS): void {
    const before = readUserVersion(db);
    const known = Math.max(...steps.map(step => step.version));
    refuseTooNew(file, before, known);
    // Steps are in ascending version order, so the first pending one is the next version.
    const next = steps.find(step => step.version > before);
    if(next === undefined) {
        return;
    }
    if(file !== MEMORY_DATABASE_PATH && holdsAnything(db)) {
        writePreChangeCopy(db, file, next.version);
    }
    immediateTransaction(db, () => {
        // Read again under the write lock: another connection may have migrated meanwhile.
        const current = readUserVersion(db);
        refuseTooNew(file, current, known);
        for(const step of steps) {
            if(step.version > current) {
                // eslint-disable-next-line typescript/no-confusing-void-expression -- typed undefined, but a promise can still arrive past the type (a cast), so the value is checked at run time
                refuseThenable(step.apply(db), 'migrate', `schema step ${step.version}`);
                db.run(`PRAGMA user_version = ${step.version}`);
            }
        }
    });
}
