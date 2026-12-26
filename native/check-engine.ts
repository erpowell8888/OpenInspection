// Native service acceptance test, without mocks, Wrangler or workerd.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { generateKeyPairSync } from 'node:crypto';
import * as schema from '../server/lib/db/schema';
import { hashPassword } from '../server/lib/password';
import { ROLE } from '../server/lib/auth/roles';
import { buildKeyring, signJwt, verifyJwt } from '../server/lib/jwt-keyring';
import { openNativeEngine } from './engine';

const migrations = fileURLToPath(new URL('../migrations/', import.meta.url));
const fixturePassword = 'Synthetic-' + crypto.randomUUID();
const email = 'same@example.invalid';
async function seed(engine: ReturnType<typeof openNativeEngine>) {
    const date = new Date();
    await engine.db.insert(schema.tenants).values([
        { id: 'tenant-a', slug: 'test-a', status: 'active', createdAt: date },
        { id: 'tenant-b', slug: 'test-b', status: 'active', createdAt: date },
    ]);
    const good = await hashPassword(fixturePassword);
    await engine.db.insert(schema.users).values([
        { id: 'owner-a', tenantId: 'tenant-a', email, role: ROLE.OWNER, passwordHash: good, createdAt: date },
        { id: 'owner-b', tenantId: 'tenant-b', email, role: ROLE.OWNER, passwordHash: await hashPassword(fixturePassword + '-b'), createdAt: date },
        { id: 'staff-a', tenantId: 'tenant-a', email: 'staff@example.invalid', role: ROLE.STAFF, passwordHash: good, createdAt: date },
        { id: 'removed-a', tenantId: 'tenant-a', email: 'removed@example.invalid', role: ROLE.OWNER, deletedAt: date, passwordHash: good, createdAt: date },
    ]);
}
function fixture(run: (file: string) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), 'oi-native-engine-'));
    return run(join(dir, 'native.sqlite')).finally(() => rmSync(dir, { recursive: true, force: true }));
}
const templateInput = {
    name: 'Synthetic checklist',
    schema: { schemaVersion: 2, sections: [{ id: 's_general', title: 'General', items: [{ id: 'roof', label: 'Roof', type: 'rich', ratingOptions: ['Inspected', 'Repair'], tabs: { information: [], limitations: [], defects: [] } }] }] },
};
test('existing password service and real template validation on native SQLite', () => fixture(async file => {
    const engine = openNativeEngine(file, migrations, 'tenant-a');
    try {
        await seed(engine);
        await assert.rejects(engine.authenticateOwner(email, fixturePassword + '-b'));
        await assert.rejects(engine.authenticateOwner('staff@example.invalid', fixturePassword));
        await assert.rejects(engine.authenticateOwner('removed@example.invalid', fixturePassword));
        const owner = await engine.authenticateOwner(email, fixturePassword);
        assert.equal(owner.userId, 'owner-a');
        await assert.rejects(owner.createTemplate({ name: 'Invalid', schema: { schemaVersion: 1 } }));
        const template = await owner.createTemplate(templateInput);
        assert.equal(template.tenantId, 'tenant-a');
        assert.equal((await engine.db.select().from(schema.templates)).length, 1);
    } finally { engine.close(); }
}));
test('existing ES256 keyring works on native Node; tampered and expired tokens rejected', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const keys = await buildKeyring({ JWT_CURRENT_KID: 'v1', JWT_PRIVATE_KEY_V1: privateKey, JWT_PUBLIC_KEY_V1: publicKey });
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({ sub: 'owner-a', exp: now + 60 }, keys);
    assert.equal((await verifyJwt(token, keys)).sub, 'owner-a');
    const parts = token.split('.');
    parts[1] = Buffer.from(JSON.stringify({ sub: 'owner-b', exp: now + 60 })).toString('base64url');
    await assert.rejects(verifyJwt(parts.join('.'), keys));
    await assert.rejects(verifyJwt(await signJwt({ sub: 'owner-a', exp: now - 60 }, keys), keys));
});
test('existing inspection core creates its report and results, validates input and isolates tenants across restart', () => fixture(async file => {
    let engine = openNativeEngine(file, migrations, 'tenant-a');
    let other: ReturnType<typeof openNativeEngine> | undefined;
    try {
        await seed(engine);
        const owner = await engine.authenticateOwner(email, fixturePassword);
        const template = await owner.createTemplate(templateInput);
        const input = { id: 'native-inspection-1', propertyAddress: '100 Synthetic Avenue', templateId: template.id, clientName: 'Synthetic Client', clientEmail: 'client@example.invalid', date: '2027-01-05T15:00:00Z' };
        await assert.rejects(owner.createInspection({ ...input, propertyAddress: 'x' }));
        await assert.rejects(owner.createInspection({ ...input, inspectorId: 'owner-b' }));
        const inspection = await owner.createInspection(input);
        assert.equal(inspection.id, input.id);
        assert.equal(inspection.tenantId, 'tenant-a');
        // Positive checks prove the real downstream creation pipeline ran.
        const report = await engine.db.select().from(schema.reports).where(and(eq(schema.reports.tenantId,'tenant-a'),eq(schema.reports.inspectionId,input.id))).get();
        assert.equal(report?.kind, 'primary');
        const results = await engine.db.select().from(schema.inspectionResults).where(eq(schema.inspectionResults.reportId,report!.id)).get();
        assert.ok(results);
        other = openNativeEngine(file,migrations,'tenant-b');
        const secondOwner = await other.authenticateOwner(email,fixturePassword+'-b');
        assert.equal(secondOwner.userId,'owner-b');
        assert.equal(await secondOwner.findInspection(input.id),null);
        assert.deepEqual(await secondOwner.listStoredInspections(),[]);
        await assert.rejects(secondOwner.createInspection({...input,id:'native-other-invalid'}));
        const own = await secondOwner.createTemplate(templateInput);
        await secondOwner.createInspection({...input,id:'native-other',templateId:own.id});
        assert.deepEqual((await owner.listStoredInspections()).map(row=>row.id),[input.id]);
        other.close(); other=undefined;
        engine.close();
        engine = openNativeEngine(file,migrations,'tenant-a');
        const reopened = await engine.authenticateOwner(email,fixturePassword);
        assert.equal((await reopened.findInspection(input.id))?.id,input.id);
        assert.equal(await reopened.findInspection('native-other'),null);
    } finally { other?.close(); engine.close(); }
}));
