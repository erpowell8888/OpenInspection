// Internal native service composition. Not an HTTP API or session boundary.
import { portalStore } from './portal.mjs';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and } from 'drizzle-orm';
import * as schema from '../server/lib/db/schema';
import { createScopedDb } from '../server/lib/db/scoped';
import { AuthService } from '../server/services/auth.service';
import { TemplateService } from '../server/services/template.service';
import { ROLE, isAdminRole } from '../server/lib/auth/roles';
import { CreateTemplateSchema } from '../server/lib/validations/template.schema';
import { CreateInspectionSchema } from '../server/lib/validations/inspection.schema';
import { openNativeDatabase } from './sqlite.mjs';

export function openNativeEngine(file: string, migrationDir: string, tenantId: string) {
    if (!tenantId) throw new Error('Trusted workspace configuration is required');
    const native = openNativeDatabase(file, migrationDir);
    // Only the adapter implements this narrow wire contract. Drizzle and the
    // existing services are unchanged and do not use the cloud runtime.
    const binding = native.binding as unknown as D1Database;
    const db = drizzle(binding, { schema });
    const auth = new AuthService(binding);
    const templates = new TemplateService(binding);
    const sdb = createScopedDb(db, tenantId);
    let findingEditor: Promise<ReturnType<typeof import('./findings')['createFindingEditor']>> | undefined;
    const findings = () => findingEditor ??= import('./findings').then(m=>m.createFindingEditor(db,binding,tenantId));
    const publisher=async()=>{
        const {InspectionService}=await import('../server/services/inspection.service');
        return new InspectionService(binding,undefined,sdb);
    };
    const portal=portalStore(native.db,tenantId,async(id:string)=>(await publisher()).resolveReleaseGate(id,tenantId),async(id:string)=>(await publisher()).computePublishReadiness(id,tenantId));
    return {
        portal,
        // Internal setup/testing access; never return this object to a client.
        db,
        close: native.close,
        async authenticateOwner(email: string, password: string) {
            const authenticatedAt = Math.floor(Date.now() / 1000);
            const user = await auth.validateCredentials(email, password, tenantId);
            const workspace = await db.select({ status: schema.tenants.status }).from(schema.tenants)
                .where(eq(schema.tenants.id, tenantId)).get();
            if (!workspace || workspace.status !== 'active' || user.tenantId !== tenantId || !isAdminRole(user.role)) {
                throw new Error('Active owner or manager account required');
            }
            // The existing core service is loaded only for authenticated
            // inspection work, not on database or login initialization.
            const core = async () => {
                const { InspectionCoreService } = await import('../server/services/inspection/inspection-core.service');
                return new InspectionCoreService(binding, undefined, sdb);
            };
            return {
                userId: user.id,
                // Browser sessions are deliberately owner-only until manager capabilities
                // and the upstream TOTP challenge flow are ported. Recheck all state
                // on every request, including the durable session invalidation marker.
                async isBrowserSessionCurrent() {
                    const current = await db.select({ role: schema.users.role, deletedAt: schema.users.deletedAt,
                        totpEnabled: schema.users.totpEnabled, passwordHash: schema.users.passwordHash,
                        status: schema.tenants.status }).from(schema.users)
                        .innerJoin(schema.tenants, eq(schema.users.tenantId, schema.tenants.id))
                        .where(and(eq(schema.users.id, user.id), eq(schema.users.tenantId, tenantId))).get();
                    const marker = await db.select({ invalidatedAt: schema.sessionInvalidations.invalidatedAt })
                        .from(schema.sessionInvalidations).where(eq(schema.sessionInvalidations.subject, user.id)).get();
                    return !!current && current.role === ROLE.OWNER && !current.deletedAt && !current.totpEnabled
                        && current.status === 'active' && current.passwordHash === user.passwordHash
                        && (!marker || authenticatedAt > marker.invalidatedAt);
                },
                loadReport: async (id:string) => (await findings()).loadReport(id),
                loadFindings: async (id:string) => (await findings()).load(id),
                async saveFinding(id:string,input:Record<string,unknown>,authorize:()=>Promise<boolean>) {return (await findings()).save(id,input,user.id,authorize);},
                async changePhoto(id:string,input:Record<string,unknown>,authorize:()=>Promise<boolean>,write?:()=>Promise<string>){return (await findings()).changePhoto(id,input,user.id,authorize,write);},
                async findPhoto(id:string,photoId:string){return (await findings()).findPhoto(id,photoId);},
                listTemplates: () => sdb.list(schema.templates),
                createTemplate: async (input: unknown) => {
                    const parsed = CreateTemplateSchema.parse(input);
                    return templates.createTemplate(tenantId, parsed.name, parsed.schema);
                },
                createInspection: async (input: unknown) => {
                    const parsed = CreateInspectionSchema.parse(input);
                    // This internal slice deliberately supports only the owner
                    // assigning an inspection to themself, not arbitrary roster
                    // selection before the full HTTP capability guards are ported.
                    if (parsed.inspectorId && parsed.inspectorId !== user.id) throw new Error('Unsupported inspector assignment');
                    return (await core()).createInspection(tenantId, { ...parsed, inspectorId: user.id });
                },
                findInspection: async (id: string) => (await core()).findInspectionById(tenantId, id),
                listStoredInspections: () => sdb.list(schema.inspections),
            };
        },
    };
}
