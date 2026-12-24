// SQLite via node:sqlite (no native deps). Append migrations; never edit a shipped one.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateBuiltinBrains } from './routes/syncDoc.js';

export const MIGRATIONS = [
  {
    id: 1,
    name: 'initial',
    sql: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        email TEXT,
        avatar_url TEXT,
        password_hash TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX users_email ON users(email) WHERE email IS NOT NULL;

      CREATE TABLE identities (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT '',
        tokens_enc TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (provider, subject)
      );
      CREATE INDEX identities_user ON identities(user_id);

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('web', 'app')),
        user_agent TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX sessions_user ON sessions(user_id);
      CREATE INDEX sessions_expires ON sessions(expires_at);

      CREATE TABLE sync_docs (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        json TEXT NOT NULL,
        rev INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE secrets (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ref TEXT NOT NULL,
        value_enc TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, ref)
      );

      CREATE TABLE inbox (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        source TEXT,
        until INTEGER,
        created_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX inbox_user_pending ON inbox(user_id, consumed_at);

      CREATE TABLE connector_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX connector_tokens_user ON connector_tokens(user_id);

      CREATE TABLE server_tracks (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        artist TEXT NOT NULL DEFAULT '',
        album TEXT NOT NULL DEFAULT '',
        album_artist TEXT,
        year INTEGER,
        genre TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        mime TEXT,
        size INTEGER,
        mtime INTEGER,
        art_path TEXT,
        added_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX server_tracks_artist ON server_tracks(artist, album);
    `,
  },
  {
    id: 2,
    name: 'auth flows, connector urls, user state',
    sql: `
      -- OAuth round trips (state + PKCE verifier) and one-time codes (native exchange, link tickets).
      CREATE TABLE auth_flows (
        id TEXT PRIMARY KEY,           -- sha256 of the state / code / ticket
        kind TEXT NOT NULL,            -- oauth | exchange | link
        provider TEXT,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        data TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX auth_flows_expires ON auth_flows(expires_at);

      ALTER TABLE connector_tokens ADD COLUMN token_enc TEXT;
      ALTER TABLE identities ADD COLUMN profile TEXT NOT NULL DEFAULT '{}';

      -- Small per-user live state (now playing reported by the client for MCP tools).
      CREATE TABLE user_state (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, key)
      );
    `,
  },
  {
    id: 3,
    name: 'chatgpt plan connections',
    sql: `
      -- Sign in with ChatGPT registrations (one issued client id per user + ChatGPT account/workspace). The
      -- registration stays after sign-out so the next sign-in reuses it; tokens_enc is cleared on sign-out.
      CREATE TABLE chatgpt_accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL,
        subject TEXT,
        email TEXT,
        name TEXT,
        scopes TEXT NOT NULL DEFAULT '',
        tokens_enc TEXT,
        status TEXT NOT NULL DEFAULT 'pending',  -- pending | connected | not_enabled | expired | signed_out
        active INTEGER NOT NULL DEFAULT 0,
        paused_until INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (user_id, client_id)
      );
      CREATE INDEX chatgpt_accounts_user ON chatgpt_accounts(user_id, active);
    `,
  },
  {
    id: 4,
    name: 'online edition: verified emails, subscriptions, usage',
    sql: `
      -- Set when the user proved they own the email (a sign-in code, or Google/Apple said it is verified).
      ALTER TABLE users ADD COLUMN email_verified_at INTEGER;

      -- One Stripe customer per user.
      CREATE TABLE billing_customers (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        customer_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );

      -- Stripe subscriptions as last read from Stripe (the source of truth). Times in ms.
      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY,                    -- Stripe subscription id
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        customer_id TEXT NOT NULL,
        plan TEXT NOT NULL,                     -- voice | brain | both
        price_id TEXT,
        item_id TEXT,
        status TEXT NOT NULL,                   -- Stripe status: active, trialing, past_due, canceled ...
        current_period_start INTEGER,
        current_period_end INTEGER,
        cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
        grace_until INTEGER,                    -- a failed renewal keeps the plan until then
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX subscriptions_user ON subscriptions(user_id);

      -- Webhook idempotency: every event id handled once.
      CREATE TABLE stripe_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        result TEXT
      );

      -- Included AI spend per user, billing period and category (brain | voice | premium). 1 micro = 1e-6 USD.
      CREATE TABLE usage_totals (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period TEXT NOT NULL,
        category TEXT NOT NULL,
        cost_micros INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        units INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, period, category)
      );

      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period TEXT NOT NULL,
        at INTEGER NOT NULL,
        category TEXT NOT NULL,
        model TEXT,
        units INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER NOT NULL,
        estimated INTEGER NOT NULL DEFAULT 0,
        generation_id TEXT
      );
      CREATE INDEX usage_events_user ON usage_events(user_id, at);

      -- Platform-wide spend per UTC day (kept when accounts are deleted, so the daily guard cannot be reset).
      CREATE TABLE platform_spend (
        day TEXT PRIMARY KEY,
        cost_micros INTEGER NOT NULL DEFAULT 0,
        alerted_at INTEGER
      );
    `,
  },
  {
    id: 5,
    name: 'hosts on the built-in brain get none (the scripted fallback is automatic now)',
    run: (db) => migrateBuiltinBrains(db),
  },
  {
    id: 6,
    name: 'synced songs, playlist lists and unplayable marks (per record, incremental)',
    sql: `
      -- One row per synced record: kind 'track' (a song that is a reference: YouTube, Spotify, a stream, a
      -- Subsonic or server library song; files never come here), 'members' (a playlist's songs in order, by
      -- track key) or 'unplayable' (a song that cannot play, by track key). json NULL = deleted (tombstone).
      -- updated_at is the device's edit time (newer wins); seq is the account's change counter for pulls.
      CREATE TABLE sync_items (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT,
        updated_at INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (user_id, kind, id)
      );
      CREATE INDEX sync_items_seq ON sync_items(user_id, seq);

      -- Per account: the last seq handed out, and up to which seq tombstones were dropped (older cursors start over).
      CREATE TABLE sync_item_meta (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL DEFAULT 0,
        pruned_seq INTEGER NOT NULL DEFAULT 0,
        pruned_at INTEGER NOT NULL DEFAULT 0
      );
    `,
  },
  {
    id: 7,
    name: 'reported AI breaks',
    sql: `
      -- A break someone flagged from the app (store rules: AI content can be reported without leaving the app).
      -- kind 'break'; json = { stationName?, at, lines: [{ hostName, text }], note? } as sent. Goes with the account.
      CREATE TABLE reports (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX reports_user ON reports(user_id, created_at);
      CREATE INDEX reports_created ON reports(created_at);
    `,
  },
  {
    id: 8,
    name: 'notion connections and the notes hosts add',
    sql: `
      -- One Notion workspace per account (the user's own consent on Notion). tokens_enc is sealed; settings =
      -- { readIds, read: [{ id, type, title }], write: { id, title, parentId? }, writesOn, recapOn, recapDay? }.
      CREATE TABLE notion_links (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL,
        workspace_id TEXT,
        workspace_name TEXT,
        workspace_icon TEXT,
        tokens_enc TEXT NOT NULL,
        settings TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- Every block the hosts added (or tried to), so the listener can see it and undo it. Only these block ids are
      -- ever deleted. status: done | failed | undone.
      CREATE TABLE notion_activity (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        source TEXT NOT NULL,          -- call | app | recap
        kind TEXT NOT NULL,            -- todo | note
        text TEXT NOT NULL,
        page_id TEXT,
        page_title TEXT,
        block_id TEXT,
        status TEXT NOT NULL,
        error TEXT,
        undone_at INTEGER,
        ref TEXT                       -- the ask it answers (an inbox item id ...): the same ask never writes twice
      );
      CREATE INDEX notion_activity_user ON notion_activity(user_id, at);
      CREATE UNIQUE INDEX notion_activity_ref ON notion_activity(user_id, ref) WHERE ref IS NOT NULL;
    `,
  },
  {
    id: 9,
    name: 'what the hosts looked up',
    sql: `
      -- Every lookup a host made for the listener (agent tools): what was read, when, by which host, why. Shown in the
      -- app (Settings, What your hosts can see, Lookups), counted for the daily caps, kept 30 days, goes with the account.
      -- where_ran: server (this server ran it) | device (the app ran it and reported it).
      CREATE TABLE agent_lookups (
        id INTEGER PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        tool TEXT NOT NULL,
        what TEXT NOT NULL,
        host TEXT,
        purpose TEXT,
        ok INTEGER NOT NULL DEFAULT 1,
        ms INTEGER,
        cost_micros INTEGER NOT NULL DEFAULT 0,
        where_ran TEXT NOT NULL DEFAULT 'server'
      );
      CREATE INDEX agent_lookups_user ON agent_lookups(user_id, at);
    `,
  },
  {
    id: 10,
    name: 'actions the listener confirmed',
    sql: `
      -- What the hosts proposed to do in the listener's Google account (add an event, a task, answer an invitation)
      -- and what happened: proposed -> confirmed -> executing -> done | failed; proposed -> cancelled | expired;
      -- done -> undone. enc is sealed (aad action:<user>:<id>): { payload, summary, others, said, context, result,
      -- undo }. The confirmation token is stored as its sha256 only. Kept 90 days, goes with the account.
      CREATE TABLE actions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        level INTEGER NOT NULL,
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        enc TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        ref TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        confirmed_at INTEGER,
        confirmed_via TEXT,
        token_hash TEXT,
        token_expires_at INTEGER,
        token_used_at INTEGER,
        executed_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        undoable INTEGER NOT NULL DEFAULT 0,
        undo_started_at INTEGER,
        undone_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX actions_user ON actions(user_id, created_at);
      CREATE INDEX actions_used ON actions(user_id, token_used_at);
      CREATE INDEX actions_created ON actions(created_at);
      CREATE UNIQUE INDEX actions_ref ON actions(user_id, ref) WHERE ref IS NOT NULL;
    `,
  },
  {
    id: 11,
    name: 'past versions of the synced doc',
    sql: `
      -- The last SYNC_DOC_REVISIONS (20) versions of each account's sync doc, so a bad sync can be undone (admin
      -- restore). sealed: the stored doc JSON, sealed with the secrets key (aad <user>:sync:rev:<rev>). size: its
      -- length in characters. Pruned on every push; goes with the account.
      CREATE TABLE sync_doc_revisions (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rev INTEGER NOT NULL,
        at INTEGER NOT NULL,
        size INTEGER NOT NULL,
        sealed TEXT NOT NULL,
        PRIMARY KEY (user_id, rev)
      );
    `,
  },
  {
    id: 12,
    name: 'your devices: devices, the account music key state, relay usage',
    sql: `
      -- One install of the app signed in to an account (devices/routes.js). status: pending (asked to join, has no key)
      -- | approved (has the account music key, wrapped_key = that key wrapped for this device's public key; the server
      -- cannot open it). session_id: the session this install uses now (NULL after it moved away). catalog: the
      -- device's song list sealed with the account music key (unreadable here), with its rev, song count and size.
      CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id TEXT,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        public_key TEXT NOT NULL,
        status TEXT NOT NULL,
        wrapped_key TEXT,
        approved_by TEXT,
        approved_at INTEGER,
        serves INTEGER NOT NULL DEFAULT 0,
        requested_at INTEGER,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        catalog_rev INTEGER,
        catalog_count INTEGER,
        catalog_size INTEGER,
        catalog_at INTEGER,
        catalog TEXT
      );
      CREATE INDEX devices_user ON devices(user_id);
      CREATE UNIQUE INDEX devices_session ON devices(session_id) WHERE session_id IS NOT NULL;

      -- The account music key's public fingerprint and the key sealed with the recovery key (never the key itself).
      CREATE TABLE device_keys (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        key_id TEXT NOT NULL,
        recovery TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        created_by TEXT
      );

      -- Bytes the server relayed between an account's devices per UTC day (DEVICE_RELAY_MB_PER_DAY). Goes with the account.
      CREATE TABLE device_relay_usage (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, day)
      );
    `,
  },
  {
    id: 13,
    name: 'your devices: Start over marks',
    sql: `
      -- Start over (DELETE /api/devices/key) marks every device of the account: reset_at = when, reset_by = the device
      -- that started over (NULL: a session without a device). A device that held the old key shows who reset it and
      -- waits for the person; the mark goes when the device is approved again. device_keys keeps the mark of the
      -- Start over that came before the key was made.
      ALTER TABLE devices ADD COLUMN reset_by TEXT;
      ALTER TABLE devices ADD COLUMN reset_at INTEGER;
      ALTER TABLE device_keys ADD COLUMN reset_by TEXT;
      ALTER TABLE device_keys ADD COLUMN reset_at INTEGER;
    `,
  },
  {
    id: 14,
    name: 'server state: the update check, the version that last ran',
    sql: `
      -- Server-wide values (no account's data): the self-hosted update check's last answer (updates/check.js) and the
      -- version that last started on this data (it names the backup made before the next database change).
      CREATE TABLE server_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: 15,
    name: 'per-listener Microsoft and Todoist connections',
    sql: `
      CREATE TABLE connected_links (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK(provider IN ('microsoft', 'todoist')),
        account_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        tokens_enc TEXT NOT NULL,
        settings TEXT NOT NULL,
        linked_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, provider)
      );
    `,
  },
];

/** A start that must stop with a plain message (index.js prints it without a stack). */
export class DatabaseStartError extends Error {
  /** @param {'database_newer' | 'backup_failed'} code */
  constructor(code, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DatabaseStartError';
    this.code = code;
  }
}

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

/**
 * What migrate() would do: the ids already applied, the migrations still to run, and the applied ids this server does
 * not know (a newer Host-Caster ran on this data).
 */
export function migrationPlan(db, migrations = MIGRATIONS) {
  const applied = hasTable(db, 'migrations') ? db.prepare('SELECT id FROM migrations ORDER BY id').all().map((r) => r.id) : [];
  const done = new Set(applied);
  const known = new Set(migrations.map((m) => m.id));
  return { applied, pending: migrations.filter((m) => !done.has(m.id)), unknown: applied.filter((id) => !known.has(id)) };
}

function refuseNewer(unknown, migrations) {
  const newest = Math.max(...migrations.map((m) => m.id));
  return new DatabaseStartError(
    'database_newer',
    `This data was used by a newer Host-Caster (it has database changes ${unknown.join(', ')}; this version knows up to ` +
      `${newest}). Nothing was changed. Update Host-Caster instead of going back, or restore a backup from the backups ` +
      'folder next to the database (docs/SELF-HOSTING.md, Updating).',
  );
}

/** Applies pending migrations in order, each in its own transaction. Returns the ids applied. */
export function migrate(db, migrations = MIGRATIONS) {
  const { unknown } = migrationPlan(db, migrations);
  if (unknown.length) throw refuseNewer(unknown, migrations);
  db.exec(`CREATE TABLE IF NOT EXISTS migrations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const done = new Set(db.prepare('SELECT id FROM migrations').all().map((r) => r.id));
  const applied = [];
  for (const m of migrations) {
    if (done.has(m.id)) continue;
    db.exec('BEGIN');
    try {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      db.prepare('INSERT INTO migrations (id, name, applied_at) VALUES (?, ?, ?)').run(m.id, m.name, Date.now());
      db.exec('COMMIT');
      applied.push(m.id);
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${m.id} (${m.name}) failed: ${err.message}`, { cause: err });
    }
  }
  return applied;
}

/** Backups made before a database change, newest kept: <DATA_DIR>/backups/hostcaster-before-<from>-to-<to>-<UTC>.db */
export const BACKUP_KEEP = 5;
const BACKUP_NAME = /^hostcaster-before-.+-(\d{8}T\d{6}Z)(?:-(\d+))?\.db$/;

/** 2026-12-02T17:19:00.123Z -> 20261202T171900Z */
const utcStamp = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');

const SAFE_VERSION = /^\d+\.\d+\.\d+[\w.+-]{0,30}$/;

function stateValue(db, key) {
  if (!hasTable(db, 'server_state')) return undefined;
  return db.prepare('SELECT value FROM server_state WHERE key = ?').get(key)?.value;
}

/**
 * Copies the database (VACUUM INTO, a consistent snapshot while it is open) to `dir` before pending migrations change
 * it, checks the copy (PRAGMA quick_check) and keeps the newest BACKUP_KEEP. Names say from and to: the versions when
 * the last one to run on this data is recorded, else the migration ids. Throws DatabaseStartError when anything fails
 * (the caller stops; nothing was changed). Returns the backup's path.
 */
export function backupBeforeMigrating(db, { dir, plan, migrations = MIGRATIONS, version, now = Date.now() }) {
  const lastId = plan.applied.at(-1);
  const newestId = migrations.at(-1).id;
  const fromVersion = stateValue(db, 'version');
  const byVersion = SAFE_VERSION.test(fromVersion ?? '') && SAFE_VERSION.test(version ?? '');
  const base = `hostcaster-before-${byVersion ? fromVersion : lastId}-to-${byVersion ? version : newestId}-${utcStamp(now)}`;
  let path = '';
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    path = join(dir, `${base}.db`);
    for (let n = 2; existsSync(path); n++) path = join(dir, `${base}-${n}.db`);
    db.prepare('VACUUM INTO ?').run(path);
    try {
      chmodSync(path, 0o600);
    } catch {
      // a file system without modes (some mounts): the copy still counts
    }
    const copy = new DatabaseSync(path);
    let check;
    try {
      check = copy.prepare('PRAGMA quick_check').all().map((r) => Object.values(r)[0]);
    } finally {
      copy.close();
    }
    if (check.length !== 1 || check[0] !== 'ok') throw new Error(`the copy did not pass its check (${check.slice(0, 3).join('; ')})`);
  } catch (err) {
    if (path) rmSync(path, { force: true });
    throw new DatabaseStartError(
      'backup_failed',
      `Could not back up the database before this update changes it (${err.message}). Nothing was changed. Make room ` +
        `on the disk or let the server write to ${dir}, then start again. SKIP_MIGRATION_BACKUP=1 updates without a backup.`,
      err,
    );
  }
  pruneBackups(dir);
  return path;
}

/** Keeps the newest `keep` backups made before database changes; other files in the folder are left alone. */
export function pruneBackups(dir, keep = BACKUP_KEEP) {
  const ours = readdirSync(dir)
    .map((name) => ({ name, m: BACKUP_NAME.exec(name) }))
    .filter((f) => f.m)
    .sort((a, b) => (a.m[1] === b.m[1] ? Number(b.m[2] ?? 1) - Number(a.m[2] ?? 1) : a.m[1] < b.m[1] ? 1 : -1));
  for (const f of ours.slice(keep)) rmSync(join(dir, f.name), { force: true });
}

/**
 * Opens (creating if needed) and migrates the database. Use ':memory:' in tests. A file that already has data and
 * pending migrations is backed up first (backupBeforeMigrating; `backup: false` skips it, SKIP_MIGRATION_BACKUP=1);
 * a database with migrations this server does not know is refused. `version` (the server's) is recorded after.
 * @param {string} file
 * @param {{ backup?: boolean, version?: string, log?: { info: Function } }} [opts]
 */
export function openDb(file, { backup = true, version, log } = {}) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const plan = migrationPlan(db);
    if (plan.unknown.length) throw refuseNewer(plan.unknown, MIGRATIONS);
    // a new database (nothing applied yet) has nothing to lose
    if (backup && file !== ':memory:' && file !== '' && plan.applied.length && plan.pending.length) {
      const path = backupBeforeMigrating(db, { dir: join(dirname(file), 'backups'), plan, version });
      log?.info({ backup: path }, `database backed up before ${plan.pending.length} change(s)`);
    }
    migrate(db);
    if (version && stateValue(db, 'version') !== version) {
      db.prepare(
        'INSERT INTO server_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).run('version', version, Date.now());
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
