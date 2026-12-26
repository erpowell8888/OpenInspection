// Standalone native runtime check; intentionally needs no installed packages.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, cpSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openNativeDatabase } from './sqlite.mjs';

const migrations = fileURLToPath(new URL('../migrations/', import.meta.url));
function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'oi-native-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}
test('real migration chain, native inspection lifecycle and durable restart', () => fixture(async dir => {
  const file = join(dir, 'inspection.sqlite');
  let app = openNativeDatabase(file, migrations);
  try {
    const b = app.binding;
    const count = app.migrationCount;
    assert.ok(count >= 6);
    assert.deepEqual(app.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const seed = [
      b.prepare('INSERT INTO tenants(id,slug,created_at) VALUES(?,?,?)').bind('t1','test-tenant',1),
      b.prepare('INSERT INTO tenants(id,slug,created_at) VALUES(?,?,?)').bind('t2','other-tenant',1),
      b.prepare('INSERT INTO templates(id,tenant_id,name,schema,created_at) VALUES(?,?,?,?,?)').bind('tp1','t1','Synthetic template',JSON.stringify({schemaVersion:2,sections:[]}),1),
      b.prepare('INSERT INTO inspections(id,tenant_id,property_address,template_id,date,created_at,sqft,year_built) VALUES(?,?,?,?,?,?,?,?)').bind('i1','t1','Synthetic property','tp1','2027-01-01',1,1800,1990),
      b.prepare('INSERT INTO inspections(id,tenant_id,property_address,date,created_at) VALUES(?,?,?,?,?)').bind('i2','t2','Other property','2027-01-02',1),
      b.prepare('INSERT INTO reports(id,tenant_id,inspection_id,kind,title,created_at) VALUES(?,?,?,?,?,?)').bind('r1','t1','i1','primary','Synthetic report',1),
    ];
    assert.equal((await b.batch(seed)).length, 6);
    const scope = b.prepare('SELECT id,sqft,year_built FROM inspections WHERE tenant_id=?');
    assert.deepEqual(await scope.bind('t1').raw({columnNames:true}), [['id','sqft','year_built'],['i1',1800,1990]]);
    assert.equal(await scope.bind('t2').first('id'),'i2');
    assert.equal(await scope.bind('absent').first(),null);
    assert.equal((await b.prepare('UPDATE inspections SET report_status=? WHERE tenant_id=? AND id=?').bind('completed','t1','i1').run()).meta.changes,1);
    const returned = await b.prepare('UPDATE inspections SET sqft=? WHERE tenant_id=? AND id=? RETURNING sqft').bind(1820,'t1','i1').all();
    assert.equal(returned.meta.changes,1);
    assert.deepEqual(returned.results,[{sqft:1820}]);
    assert.equal((await b.prepare('SELECT title FROM reports WHERE tenant_id=? AND inspection_id=?').bind('t1','i1').first()).title,'Synthetic report');
    // Transaction rollback: first insert must not persist when second violates a PK.
    await assert.rejects(b.batch([
      b.prepare('INSERT INTO tenants(id,slug,created_at) VALUES(?,?,?)').bind('rollback','rollback',1),
      b.prepare('INSERT INTO tenants(id,slug,created_at) VALUES(?,?,?)').bind('t1','duplicate',1),
    ]));
    assert.equal(await b.prepare('SELECT id FROM tenants WHERE id=?').bind('rollback').first(),null);
    app.close();
    app = openNativeDatabase(file,migrations);
    assert.equal(app.migrationCount,count);
    assert.equal(await app.binding.prepare('SELECT report_status FROM inspections WHERE tenant_id=? AND id=?').bind('t1','i1').first('report_status'),'completed');
    assert.equal(app.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally { app.close(); }
}));
test('refuses unrecognized legacy database without changing its booking records', () => fixture(async dir => {
  const file=join(dir,'legacy.sqlite');
  let db=new DatabaseSync(file);
  db.exec("CREATE TABLE bookings(id TEXT PRIMARY KEY); INSERT INTO bookings VALUES('booking-1')");
  db.close();
  assert.throws(()=>openNativeDatabase(file,migrations),/unrecognized/);
  db=new DatabaseSync(file);
  try {
    assert.equal(db.prepare('SELECT id FROM bookings').get().id,'booking-1');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table'").get().n,1);
  } finally { db.close(); }
}));
test('refuses changed migration after initial application', () => fixture(async dir => {
  const copy=join(dir,'migrations');
  cpSync(migrations,copy,{recursive:true});
  const file=join(dir,'native.sqlite');
  openNativeDatabase(file,copy).close();
  appendFileSync(join(copy,'0000_baseline.sql'),'\n-- changed');
  assert.throws(()=>openNativeDatabase(file,copy),/history does not match/);
}));
