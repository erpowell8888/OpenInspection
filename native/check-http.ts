// Acceptance tests hit a real HTTP socket and the existing engine, with synthetic data.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { request } from 'node:http';
import { eq } from 'drizzle-orm';
import * as schema from '../server/lib/db/schema';
import { ROLE } from '../server/lib/auth/roles';
import { hashPassword } from '../server/lib/password';
import { openNativeEngine } from './engine';
import { createNativeServer } from './http';
import { bootstrapOwner } from './start';

const origin='https://inspection.example.invalid';
const migrations=fileURLToPath(new URL('../migrations/',import.meta.url));
const email='owner@example.invalid';
const password='Synthetic-'+crypto.randomUUID();
const template={name:'Synthetic checklist',schema:{schemaVersion:2,sections:[{id:'s_general',title:'General',items:[{id:'roof',label:'Roof',type:'rich',ratingOptions:['Inspected','Repair'],tabs:{information:[],limitations:[],defects:[]}}]}]}};

async function fixture(run: (ctx: { call: ReturnType<typeof client>; engine: ReturnType<typeof openNativeEngine>; advance: (ms:number)=>void })=>Promise<void>) {
    const dir=mkdtempSync(join(tmpdir(),'oi-http-'));
    const engine=openNativeEngine(join(dir,'native.sqlite'),migrations,'preview');
    let time=Date.now();
    const server=createNativeServer(engine,origin,{now:()=>time,brand:'Example Inspection Company'});
    try {
        await bootstrapOwner(engine,'preview',email,password);
        await assert.rejects(bootstrapOwner(engine,'preview',email,password));
        server.listen(0,'127.0.0.1'); await once(server,'listening');
        await run({call:client((server.address() as {port:number}).port),engine,advance:ms=>{time+=ms;}});
    } finally {
        await new Promise<void>(resolve=>server.close(()=>resolve()));
        engine.close();rmSync(dir,{recursive:true,force:true});
    }
}
function client(port: number) {
    return (path: string, opts: { body?: unknown; form?: Record<string,string>; cookie?: string; origin?: string; method?: string; host?: string } = {})=>new Promise<{status:number;body:string;cookie:string;location:string;headers:import('node:http').IncomingHttpHeaders}>((resolve,reject)=>{
        const body=opts.form?new URLSearchParams(opts.form).toString():opts.body===undefined?undefined:JSON.stringify(opts.body);
        const method=opts.method??(body===undefined?'GET':'POST');
        const req=request({hostname:'127.0.0.1',port,path,method,headers:{Host:opts.host??'inspection.example.invalid',...(method==='POST'?{Origin:opts.origin??origin}:{}),...(opts.cookie?{Cookie:opts.cookie}:{}),...(body!==undefined?{'Content-Type':opts.form?'application/x-www-form-urlencoded':'application/json','Content-Length':Buffer.byteLength(body)}:{})}},res=>{
            let data='';res.setEncoding('utf8');res.on('data',chunk=>data+=chunk);res.on('end',()=>resolve({status:res.statusCode!,body:data,cookie:res.headers['set-cookie']?.[0]??'',location:res.headers.location??'',headers:res.headers}));
        });
        req.on('error',reject);req.end(body);
    });
}
const pair=(header:string)=>header.split(';')[0]!;
test('real HTTP login, cookie controls, create through original engine, escaped dashboard, logout',()=>fixture(async({call,engine})=>{
    assert.equal((await call('/healthz')).status,200);
    assert.equal((await call('/healthz',{host:'untrusted.example.invalid'})).status,400);
    assert.equal((await call('/')).location,'/login');
    assert.equal((await call('/api/native/inspections')).status,401);
    assert.match((await call('/login')).body,/autocomplete="current-password"/);
    assert.equal((await call('/login',{form:{email,password},origin:'https://untrusted.example.invalid'})).status,403);
    assert.equal((await call('/login',{form:{email,password:'wrong'}})).status,401);
    const signed=await call('/login',{form:{email,password}});
    assert.equal(signed.status,303);assert.equal(signed.location,'/');
    assert.match(signed.cookie,/^__Host-oi_native=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28800; Secure$/);
    const cookie=pair(signed.cookie);
    assert.equal((await call('/api/native/inspections',{cookie:cookie+'bad'})).status,401);
    assert.equal((await call('/api/native/templates',{cookie,body:template,origin:'https://untrusted.example.invalid'})).status,403);
    const created=await call('/api/native/templates',{cookie,body:template});
    assert.equal(created.status,201);
    const templateId=JSON.parse(created.body).id;
    const inspection={id:'synthetic-first',propertyAddress:'100 <script>synthetic</script> Avenue',clientName:'Synthetic Client',clientEmail:'',templateId,date:'2027-01-05'};
    assert.equal((await call('/api/native/inspections',{cookie,body:{...inspection,date:'2027-01-05T12:00:00Z',tenantId:'other'}})).status,400);
    assert.equal((await call('/inspections',{cookie,form:{...inspection,propertyAddress:'x'}})).status,400);
    assert.equal((await call('/inspections',{cookie,form:{...inspection,propertyAddress:'x'.repeat(140000)}})).status,413);
    assert.equal((await call('/inspections',{cookie,form:inspection})).status,303);
    assert.equal((await call('/inspections',{cookie,form:inspection})).status,303);
    const list=await call('/api/native/inspections',{cookie});
    assert.equal(JSON.parse(list.body).length,1);
    const dashboard=await call('/',{cookie});
    assert.match(dashboard.body,/&lt;script&gt;synthetic/);
    assert.doesNotMatch(dashboard.body,/<script>/);
    assert.equal(dashboard.headers['cache-control'],'no-store');
    assert.match(String(dashboard.headers['content-security-policy']),/frame-ancestors 'none'/);
    assert.equal((await engine.db.select().from(schema.reports)).length,1);
    assert.equal((await engine.db.select().from(schema.inspectionResults)).length,1);
    const out=await call('/logout',{cookie,method:'POST'});
    assert.equal(out.status,303);assert.match(out.cookie,/Max-Age=0/);
    assert.equal((await call('/api/native/inspections',{cookie})).status,401);
}));
test('session expiry, owner-only access, password change, durable invalidation and TOTP fail closed',()=>fixture(async({call,engine,advance})=>{
    const login=async(p=password)=>call('/login',{form:{email,password:p}});
    const first=pair((await login()).cookie);
    advance(8*60*60*1000+1);
    assert.equal((await call('/api/native/inspections',{cookie:first})).status,401);
    const second=pair((await login()).cookie);
    assert.equal((await call('/api/native/inspections',{cookie:second})).status,200);
    await engine.db.update(schema.users).set({role:ROLE.MANAGER}).where(eq(schema.users.email,email));
    assert.equal((await call('/api/native/inspections',{cookie:second})).status,401);
    assert.equal((await login()).status,401);
    await engine.db.update(schema.users).set({role:ROLE.OWNER,totpEnabled:true}).where(eq(schema.users.email,email));
    assert.equal((await login()).status,401);
    await engine.db.update(schema.users).set({totpEnabled:false}).where(eq(schema.users.email,email));
    const third=pair((await login()).cookie);
    const changed=password+'-changed';
    await engine.db.update(schema.users).set({passwordHash:await hashPassword(changed)}).where(eq(schema.users.email,email));
    assert.equal((await call('/api/native/inspections',{cookie:third})).status,401);
    const fourth=pair((await login(changed)).cookie);
    assert.equal((await call('/api/native/inspections',{cookie:fourth})).status,200);
    const user=(await engine.db.select().from(schema.users))[0]!;
    const stamp=Math.floor(Date.now()/1000);
    await engine.db.insert(schema.sessionInvalidations).values({subject:user.id,invalidatedAt:stamp,reason:'explicit_logout',createdAt:stamp});
    assert.equal((await call('/api/native/inspections',{cookie:fourth})).status,401);
}));
test('login throttle is bounded and resets',()=>fixture(async({call,advance})=>{
    for(let i=0;i<8;i++) assert.equal((await call('/login',{form:{email,password:'wrong'}})).status,401);
    assert.equal((await call('/login',{form:{email,password}})).status,429);
    advance(60001);
    assert.equal((await call('/login',{form:{email,password}})).status,303);
}));

test('branded workspace renders real template creation and filtered inspection list',()=>fixture(async({call})=>{
    const login=await call('/login');
    assert.match(login.body,/Example Inspection Company/);
    assert.match(login.body,/src="\/brand.svg"/);
    assert.match((await call('/brand.svg')).body,/<svg/);
    assert.match((await call('/native.css')).body,/#c2410c/);
    const cookie=pair((await call('/login',{form:{email,password}})).cookie);
    const empty=await call('/',{cookie});
    assert.match(empty.body,/Create a starter checklist/);
    assert.match(empty.body,/No inspection templates yet/);
    const invalid=await call('/templates',{cookie,form:{name:'Invalid',section:'',items:'Roof'}});
    assert.equal(invalid.status,400);
    const rejected=await call('/templates',{cookie,origin:'https://untrusted.example.invalid',form:{name:'Checklist',section:'Exterior',items:'Roof'}});
    assert.equal(rejected.status,403);
    const saved=await call('/templates',{cookie,form:{name:'Example checklist',section:'Exterior',items:'Roof\nGutters'}});
    assert.equal(saved.status,303);
    const dashboard=await call('/?saved=template',{cookie});
    assert.match(dashboard.body,/Checklist saved/);
    const templateId=dashboard.body.match(/<option value="([^"]+)">Example checklist<\/option>/)?.[1];
    assert.ok(templateId);
    const result=await call('/inspections',{cookie,form:{id:'brand-first',propertyAddress:'102 Sample Avenue',clientName:'Synthetic Client',clientEmail:'',date:'2027-01-05',templateId}});
    assert.equal(result.status,303);
    assert.match((await call('/?saved=inspection',{cookie})).body,/Inspection record saved/);
    assert.match((await call('/?q=Sample',{cookie})).body,/102 Sample Avenue/);
    assert.doesNotMatch((await call('/?q=not-found',{cookie})).body,/102 Sample Avenue/);
    assert.match((await call('/?q=not-found',{cookie})).body,/No inspections match these filters/);
    assert.match((await call('/?q=%3Cscript%3E',{cookie})).body,/&lt;script&gt;/);
    assert.equal((await call('/?q=Sample')).location,'/login');
}));
