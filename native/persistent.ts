import {existsSync,lstatSync,mkdirSync,realpathSync,writeFileSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openNativeEngine} from './engine';
import * as schema from '../server/lib/db/schema';
import {ROLE} from '../server/lib/auth/roles';

export async function persistentWorkspace(root:string,tenant:string,email:string,password:string,
    provision:typeof import('./start').bootstrapOwner) {
    const base=resolve(root);
    if(!root || realpathSync(base)!==base || !lstatSync(base).isDirectory())throw Error('Storage unavailable');
    const dir=join(base,'home-guard-inspections');
    const db=join(dir,'inspections.sqlite'), photos=join(dir,'photos'), marker=join(dir,'.initialized');
    if(!existsSync(dir))mkdirSync(dir,{mode:0o700});
    function privateDir(p:string){
        const st=lstatSync(p);
        if(!st.isDirectory() || (st.mode&0o077))throw Error('Private directory required');
    }
    privateDir(dir);
    const ready=existsSync(marker);
    if(ready && (readFileSync(marker,'utf8')!==tenant || !existsSync(db) || !existsSync(photos)))throw Error('Workspace incomplete');
    if(!existsSync(photos))mkdirSync(photos,{mode:0o700});
    privateDir(photos);
    if(existsSync(db)){
        const st=lstatSync(db);
        if(!st.isFile() || st.nlink!==1 || (ready && !st.size))throw Error('Invalid database');
    }else if(!email||!password)throw Error('Initial owner required');
    const engine=openNativeEngine(db,fileURLToPath(new URL('../migrations/',import.meta.url)),tenant);
    try {
        const owners=()=>engine.db.select({tenant:schema.users.tenantId,role:schema.users.role}).from(schema.users);
        let users=await owners();
        if(!ready && !users.length){
            await provision(engine,tenant,email,password);
            users=await owners();
        }
        if(!users.some(u=>u.tenant===tenant && u.role===ROLE.OWNER))throw Error('Owner missing');
        if(!ready)writeFileSync(marker,tenant,{flag:'wx',mode:0o600});
        return {engine,photos};
    }catch(error){engine.close();throw error;}
}
