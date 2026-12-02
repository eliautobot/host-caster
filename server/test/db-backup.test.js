// The database before a new version changes it: a checked copy in DATA_DIR/backups (newest 5 kept), a start that stops
// when the copy fails, and a database a newer Host-Caster used refused (both editions).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { backupBeforeMigrating, BACKUP_KEEP, DatabaseStartError, migrate, migrationPlan, MIGRATIONS, openDb } from '../src/db.js';
import { createServer } from '../src/index.js';

const NEWEST = MIGRATIONS.at(-1).id;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hostcaster-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A database file as the version before this one left it (migrations up to NEWEST - 1), with one account in it. */
function olderDb(dir, { upTo = NEWEST - 1 } = {}) {
  const file = join(dir, 'hostcaster.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db, MIGRATIONS.filter((m) => m.id <= upTo));
  db.prepare('INSERT INTO users (id, name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('u1', 'DJ', 'dj@example.com', 1, 1);
  db.prepare('INSERT INTO sync_docs (user_id, json, rev, updated_at) VALUES (?, ?, ?, ?)').run('u1', '{"stations":[1,2,3]}', 7, 1);
  db.close();
  return file;
}

const backupsIn = (dir) => (existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')).sort() : []);
const appliedIn = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT id FROM migrations ORDER BY id').all().map((r) => r.id);
  } finally {
    db.close();
  }
};

test('a new database needs no backup', (t) => {
  const dir = tempDir(t);
  openDb(join(dir, 'hostcaster.db'), { version: '0.1.13' }).close();
  assert.deepEqual(backupsIn(dir), []);
  assert.equal(existsSync(join(dir, 'backups')), false);
});

test('pending migrations on a file with data: a checked copy first, then the change; the data is intact', (t) => {
  const dir = tempDir(t);
  const file = olderDb(dir);
  const logged = [];
  const db = openDb(file, { version: '0.1.13', log: { info: (obj, msg) => logged.push({ obj, msg }) } });
  const files = backupsIn(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], new RegExp(`^hostcaster-before-${NEWEST - 1}-to-${NEWEST}-\\d{8}T\\d{6}Z\\.db$`));
  assert.equal(logged[0].obj.backup, join(dir, 'backups', files[0]));
  // the copy is the database as it was: the old migrations, the account and its synced doc
  const copy = new DatabaseSync(join(dir, 'backups', files[0]), { readOnly: true });
  t.after(() => copy.close());
  assert.equal(copy.prepare('SELECT max(id) AS id FROM migrations').get().id, NEWEST - 1);
  assert.equal(copy.prepare('SELECT json FROM sync_docs WHERE user_id = ?').get('u1').json, '{"stations":[1,2,3]}');
  assert.equal(copy.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  // the live one moved on, with everything in it
  assert.equal(db.prepare('SELECT max(id) AS id FROM migrations').get().id, NEWEST);
  assert.equal(db.prepare('SELECT rev FROM sync_docs WHERE user_id = ?').get('u1').rev, 7);
  assert.equal(db.prepare("SELECT value FROM server_state WHERE key = 'version'").get().value, '0.1.13');
  db.close();
  // nothing pending: no second copy
  openDb(file, { version: '0.1.13' }).close();
  assert.equal(backupsIn(dir).length, 1);
});

test('the name says the versions once the last one to run is recorded', (t) => {
  const dir = tempDir(t);
  const db = openDb(join(dir, 'hostcaster.db'), { version: '0.1.13' });
  t.after(() => db.close());
  const next = [...MIGRATIONS, { id: NEWEST + 1, name: 'next', sql: 'SELECT 1' }];
  const path = backupBeforeMigrating(db, {
    dir: join(dir, 'backups'), plan: migrationPlan(db, next), migrations: next, version: '0.1.14', now: Date.UTC(2026, 11, 2, 17, 19, 0),
  });
  assert.equal(path, join(dir, 'backups', 'hostcaster-before-0.1.13-to-0.1.14-20261202T171900Z.db'));
  // the same second again: a second file, not a failure
  const again = backupBeforeMigrating(db, {
    dir: join(dir, 'backups'), plan: migrationPlan(db, next), migrations: next, version: '0.1.14', now: Date.UTC(2026, 11, 2, 17, 19, 0),
  });
  assert.equal(again, join(dir, 'backups', 'hostcaster-before-0.1.13-to-0.1.14-20261202T171900Z-2.db'));
});

test(`the newest ${BACKUP_KEEP} backups are kept; other files in the folder are left alone`, (t) => {
  const dir = tempDir(t);
  const db = openDb(join(dir, 'hostcaster.db'));
  t.after(() => db.close());
  mkdirSync(join(dir, 'backups'));
  writeFileSync(join(dir, 'backups', 'my-own-copy.db'), 'mine');
  const plan = { applied: [NEWEST - 1], pending: [MIGRATIONS.at(-1)], unknown: [] };
  for (let day = 1; day <= 8; day++) backupBeforeMigrating(db, { dir: join(dir, 'backups'), plan, now: Date.UTC(2026, 0, day) });
  const left = backupsIn(dir);
  assert.equal(left.length, BACKUP_KEEP + 1);
  assert.ok(left.includes('my-own-copy.db'));
  for (const day of ['04', '05', '06', '07', '08']) assert.ok(left.some((f) => f.includes(`-202601${day}T000000Z`)), day);
});

test('a backup that fails stops the start and changes nothing; SKIP_MIGRATION_BACKUP goes on without one', (t) => {
  const dir = tempDir(t);
  const file = olderDb(dir);
  writeFileSync(join(dir, 'backups'), 'a file where the folder should be');
  assert.throws(
    () => openDb(file, { version: '0.1.13' }),
    (err) => err instanceof DatabaseStartError && err.code === 'backup_failed' && /Nothing was changed/.test(err.message) && /SKIP_MIGRATION_BACKUP=1/.test(err.message),
  );
  assert.equal(Math.max(...appliedIn(file)), NEWEST - 1);
  openDb(file, { version: '0.1.13', backup: false }).close();
  assert.equal(Math.max(...appliedIn(file)), NEWEST);
});

test('a database a newer Host-Caster used is refused, with no backup and no change', (t) => {
  const dir = tempDir(t);
  const file = olderDb(dir, { upTo: NEWEST });
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO migrations (id, name, applied_at) VALUES (?, ?, ?)').run(NEWEST + 1, 'from the future', 1);
  db.close();
  assert.throws(
    () => openDb(file, { version: '0.1.13' }),
    (err) => err instanceof DatabaseStartError && err.code === 'database_newer' && /newer Host-Caster/.test(err.message) && /restore a backup/.test(err.message),
  );
  assert.deepEqual(backupsIn(dir), []);
  // migrate() itself refuses too (any caller)
  const raw = new DatabaseSync(file);
  t.after(() => raw.close());
  assert.throws(() => migrate(raw), /newer Host-Caster/);
});

test('the server: backup on start (self-hosted), none with SKIP_MIGRATION_BACKUP=1', async (t) => {
  for (const skip of [false, true]) {
    const dir = tempDir(t);
    olderDb(dir);
    const app = await createServer(
      loadConfig({ DATA_DIR: dir, APP_DIST: join(dir, 'no-dist'), UPDATE_CHECK: 'off', ...(skip ? { SKIP_MIGRATION_BACKUP: '1' } : {}) }),
      { logger: false },
    );
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);
    await app.close();
    assert.equal(backupsIn(dir).length, skip ? 0 : 1);
  }
});
