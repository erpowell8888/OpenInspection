// Explicit local bootstrap and start. No remote account setup or implicit seed.
import { persistentWorkspace } from './persistent';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { openNativeEngine } from './engine';
import {reportMailer} from './report-email.mjs';
import { createNativeServer } from './http';
import { hashPassword } from '../server/lib/password';
import { ROLE } from '../server/lib/auth/roles';
import * as schema from '../server/lib/db/schema';

export async function bootstrapOwner(engine: ReturnType<typeof openNativeEngine>, tenantId: string, email: string, password: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenantId) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length>254 || password.length<16 || password.length>1024) throw new Error('Invalid owner setup configuration');
    if ((await engine.db.select({id:schema.tenants.id}).from(schema.tenants).limit(1)).length ||
        (await engine.db.select({id:schema.users.id}).from(schema.users).limit(1)).length) throw new Error('Refusing to bootstrap a populated database');
    const passwordHash = await hashPassword(password);
    const createdAt = new Date();
    // Both inserts succeed together or are rolled back by the native binding.
    await engine.db.batch([
        engine.db.insert(schema.tenants).values({id:tenantId,slug:tenantId,status:'active',createdAt}),
        engine.db.insert(schema.users).values({id:randomUUID(),tenantId,email:email.trim().toLowerCase(),passwordHash,role:ROLE.OWNER,createdAt}),
    ]);
}

async function main() {
    const { OI_NATIVE_DB, OI_NATIVE_TENANT, OI_NATIVE_ORIGIN, OI_NATIVE_OWNER_EMAIL, OI_NATIVE_OWNER_PASSWORD } = process.env;
    const root=process.env.OI_STORAGE_ROOT;
    if ((root && (OI_NATIVE_DB || process.env.OI_NATIVE_PHOTO_DIR || process.argv[2]!=='serve')) || (!root && !OI_NATIVE_DB) || !OI_NATIVE_TENANT) throw new Error('Set native database and workspace configuration');
    process.umask(0o077);
    const migrations=fileURLToPath(new URL('../migrations/',import.meta.url));
    if(root && process.env.RENDER==='true'){
        const {readFileSync}=await import('node:fs');
        if(root!=='/var/data' || !readFileSync('/proc/self/mountinfo','utf8').split('\n').some(line=>line.split(' ')[4]===root))throw Error('Missing persistent mount');
    }
    const workspace=root?await persistentWorkspace(root,OI_NATIVE_TENANT,OI_NATIVE_OWNER_EMAIL??'',OI_NATIVE_OWNER_PASSWORD??'',bootstrapOwner):null;
    delete process.env.OI_NATIVE_OWNER_PASSWORD;
    const engine=workspace?.engine??openNativeEngine(OI_NATIVE_DB!,migrations,OI_NATIVE_TENANT);
    if (process.argv[2]==='bootstrap') {
        try { await bootstrapOwner(engine,OI_NATIVE_TENANT,OI_NATIVE_OWNER_EMAIL??'',OI_NATIVE_OWNER_PASSWORD??''); console.log('Owner created. Remove the bootstrap password from the environment.'); }
        finally {engine.close();}
        return;
    }
    try {
        if (process.argv[2] !== 'serve' || !OI_NATIVE_ORIGIN) throw new Error('Specify serve and the exact browser origin');
        const origin=new URL(OI_NATIVE_ORIGIN);
        const host=process.env.HOST??'127.0.0.1';
        const port=Number(process.env.PORT??(origin.port||3000));
        if (origin.protocol==='http:' && (!['127.0.0.1','::1'].includes(host) || Number(origin.port||80)!==port)) throw new Error('HTTP preview must bind to the matching loopback port');
        if (!Number.isInteger(port)||port<1||port>65535) throw new Error('Invalid port');
        const server=createNativeServer(engine,OI_NATIVE_ORIGIN,{mailer:reportMailer(process.env,OI_NATIVE_ORIGIN),brand:process.env.OI_NATIVE_BRAND_NAME,photoDir:workspace?.photos??resolve(process.env.OI_NATIVE_PHOTO_DIR??OI_NATIVE_DB+'.photos')});
        server.on('error',()=>{console.error('Native HTTP listener failed');engine.close();process.exitCode=1;});
        server.listen(port,host,()=>console.log('Native inspection HTTP server listening'));
        const path=process.env.HG_SCHEDULER_READ_PATH;
        let timer:ReturnType<typeof setInterval>|undefined;
        if(path){
            const tick=async()=>{
                try{
                    const result=await engine.scheduler.sync({path,from:process.env.HG_IMPORT_FROM,templates:JSON.parse(process.env.HG_SERVICE_TEMPLATES||'{}')});
                    if(result.failed||result.created||result.cancelled)console.log('Scheduler sync counts',result);
                }catch{console.error('Scheduler import unavailable. Verify read path, cutoff and service mapping.');}
            };
            void tick();
            timer=setInterval(tick,60000);
        }
        const stop=()=>{
            if(timer)clearInterval(timer);
            server.close(async()=>{try{await engine.scheduler.wait();}catch{}finally{engine.close();}});
        };
        process.once('SIGINT',stop);process.once('SIGTERM',stop);
    } catch(error) {engine.close();throw error;}
}
if (process.argv[1] && fileURLToPath(import.meta.url)===process.argv[1]) {
    main().catch(()=>{console.error('Native setup or startup failed; check configuration.');process.exitCode=1;});
}
