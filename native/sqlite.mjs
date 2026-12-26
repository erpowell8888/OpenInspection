// Native Node.js SQLite portability layer. No Worker runtime or cloud service.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ledger = '__oi_native_migrations';
const digest = text => createHash('sha256').update(text).digest('hex');

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Only open a fresh or previously migrated native OI database. Never adopt an
// unrecognized database (including the legacy scheduling database).
export function migrateNative(db, migrationDir) {
  const entries = JSON.parse(readFileSync(join(migrationDir, 'meta/_journal.json'), 'utf8')).entries;
  if (!Array.isArray(entries) || !entries.length ||
      entries.some((e, i) => e.idx !== i || !/^\d{4}_[a-z0-9_]+$/.test(e.tag))) {
    throw new Error('Invalid migration journal');
  }
  const files = entries.map(({tag}) => {
    const sql = readFileSync(join(migrationDir, tag + '.sql'), 'utf8');
    return { tag, sql, hash: digest(sql) };
  });
  transaction(db, () => {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
    if (tables.length && !tables.some(row => row.name === ledger)) {
      throw new Error('Refusing to migrate an unrecognized existing database');
    }
    db.exec('CREATE TABLE IF NOT EXISTS ' + ledger + ' (position INTEGER PRIMARY KEY, tag TEXT NOT NULL UNIQUE, hash TEXT NOT NULL)');
    const applied = db.prepare('SELECT position, tag, hash FROM ' + ledger + ' ORDER BY position').all();
    if (applied.length > files.length || applied.some((row, i) =>
      row.position !== i || row.tag !== files[i].tag || row.hash !== files[i].hash)) {
      throw new Error('Native migration history does not match the source journal');
    }
    for (let i = applied.length; i < files.length; i++) {
      const f = files[i];
      db.exec(f.sql);
      db.prepare('INSERT INTO ' + ledger + ' VALUES (?, ?, ?)').run(i, f.tag, f.hash);
    }
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Foreign key integrity check failed');
  });
  return files.length;
}

function value(v) {
  if (typeof v === 'boolean') return Number(v);
  if (v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v) && v.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return Uint8Array.from(v);
  throw new TypeError('Unsupported SQL parameter');
}
const responseValue = v => v instanceof Uint8Array ? Array.from(v) : v;

// A narrow D1-style prepared-statement contract for the existing Drizzle
// database layer. This is not a complete implementation of the D1 API.
export function createNativeBinding(db) {
  const handles = new WeakMap();
  function make(sql, args = []) {
    const execute = (arrayMode = false, columnNames = false) => {
      const start = performance.now();
      const stmt = db.prepare(sql);
      try {
      const columns = stmt.columns();
      let rows = [], changes = 0, lastRowId = 0;
      if (columns.length) {
        const before = db.prepare('SELECT total_changes() AS n').get().n;
        if (arrayMode) {
          stmt.setReturnArrays(true);
          rows = stmt.all(...args).map(row => row.map(responseValue));
          if (columnNames) rows.unshift(columns.map(c => c.name));
        } else {
          rows = stmt.all(...args).map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k,responseValue(v)])));
        }
        const after = db.prepare('SELECT total_changes() AS n, changes() AS changed, last_insert_rowid() AS row_id').get();
        if (after.n !== before) {
          changes = Number(after.changed);
          lastRowId = Number(after.row_id);
        }
      } else {
        const info = stmt.run(...args);
        changes = Number(info.changes);
        lastRowId = Number(info.lastInsertRowid);
      }
      return { success: true, results: rows, meta: { duration: performance.now()-start, changes, last_row_id: lastRowId } };
      } finally { stmt.close(); }
    };
    const handle = {
      bind: (...params) => make(sql, params.map(value)),
      all: async () => execute(),
      run: async () => execute(),
      first: async (column) => {
        const row = execute().results[0];
        if (!row) return null;
        if (column === undefined) return row;
        if (!Object.hasOwn(row, column)) throw new Error('Unknown result column');
        return row[column];
      },
      raw: async (options) => execute(true, options?.columnNames === true).results,
    };
    handles.set(handle, execute);
    return handle;
  }
  return {
    prepare: sql => make(sql),
    batch: async statements => transaction(db, () => statements.map(handle => {
      const execute = handles.get(handle);
      if (!execute) throw new TypeError('Batch statements must belong to the same binding');
      return execute();
    })),
  };
}

export function openNativeDatabase(path, migrationDir) {
  if (!path || path === ':memory:') throw new Error('Provide an explicit native database file path');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    const migrationCount = migrateNative(db, migrationDir);
    db.exec('PRAGMA journal_mode=WAL;');
    return { db, binding: createNativeBinding(db), migrationCount, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
