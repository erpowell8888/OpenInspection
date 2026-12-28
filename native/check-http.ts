import {persistentWorkspace} from './persistent';
import {writeFileSync,readFileSync,unlinkSync} from 'node:fs';
import {reportMailer} from './report-email.mjs';
// Acceptance tests hit a real HTTP socket and the existing engine, with synthetic data.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import sharp from 'sharp';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { request } from 'node:http';
import { eq } from 'drizzle-orm';
import { REPORT_STATUS } from '../server/lib/status/report-status';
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

async function fixture(run: (ctx: { call: ReturnType<typeof client>; engine: ReturnType<typeof openNativeEngine>; advance: (ms:number)=>void; file:string; sent:any[] })=>Promise<void>) {
    const dir=mkdtempSync(join(tmpdir(),'oi-http-'));
    const engine=openNativeEngine(join(dir,'native.sqlite'),migrations,'preview');
    let time=Date.now();
    const sent:any[]=[];
    const mailer=reportMailer({HG_REPORT_EMAIL_ENABLED:'1',HG_EMAIL_FROM:'team@example.invalid',HG_OWNER_EMAIL:'owner@example.invalid',RESEND_API_KEY:'fake'},origin,async (_url:string,req:any)=>{
        sent.push(JSON.parse(req.body));return Response.json({id:'fake'});
    });
    const server=createNativeServer(engine,origin,{mailer,now:()=>time,brand:'Example Inspection Company',photoDir:join(dir,'native.sqlite.photos')});
    try {
        await bootstrapOwner(engine,'preview',email,password);
        await assert.rejects(bootstrapOwner(engine,'preview',email,password));
        server.listen(0,'127.0.0.1'); await once(server,'listening');
        await run({sent,call:client((server.address() as {port:number}).port),engine,advance:ms=>{time+=ms;},file:join(dir,'native.sqlite')});
    } finally {
        await new Promise<void>(resolve=>server.close(()=>resolve()));
        engine.close();rmSync(dir,{recursive:true,force:true});
    }
}
function client(port: number) {
    return (path: string, opts: { body?: unknown; multipart?:{fields:Record<string,string>;bytes:Buffer}; form?: Record<string,string>; cookie?: string; origin?: string; method?: string; host?: string } = {})=>new Promise<{status:number;body:string;bytes:Buffer;cookie:string;location:string;headers:import('node:http').IncomingHttpHeaders}>((resolve,reject)=>{
        const boundary='oi-test-'+crypto.randomUUID();
        const multipart=opts.multipart?Buffer.concat([...Object.entries(opts.multipart.fields).map(([k,v])=>Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="'+k+'"\r\n\r\n'+v+'\r\n')),Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="photo"; filename="test.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'),opts.multipart.bytes,Buffer.from('\r\n--'+boundary+'--\r\n')]):undefined;
        const body=multipart??(opts.form?new URLSearchParams(opts.form).toString():opts.body===undefined?undefined:JSON.stringify(opts.body));
        const method=opts.method??(body===undefined?'GET':'POST');
        const req=request({hostname:'127.0.0.1',port,path,method,headers:{Host:opts.host??'inspection.example.invalid',...(method==='POST'?{Origin:opts.origin??origin}:{}),...(opts.cookie?{Cookie:opts.cookie}:{}),...(body!==undefined?{'Content-Type':multipart?'multipart/form-data; boundary='+boundary:opts.form?'application/x-www-form-urlencoded':'application/json','Content-Length':Buffer.byteLength(body)}:{})}},res=>{
            const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode!,bytes:Buffer.concat(chunks),body:Buffer.concat(chunks).toString('utf8'),cookie:res.headers['set-cookie']?.[0]??'',location:res.headers.location??'',headers:res.headers}));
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

test('native field editor saves canonical ratings, reusable and custom defects, protects stale forms and locked reports',()=>fixture(async({call,engine,file})=>{
    const cookie=pair((await call('/login',{form:{email,password}})).cookie);
    const draft={name:'Field checklist',schema:{schemaVersion:2,sections:[{id:'exterior',title:'Exterior',items:[
        {id:'roof',label:'Roof covering',type:'rich',ratingOptions:['Inspected','Repair'],ratingCustom:{defectOptions:['Repair']},tabs:{information:[],limitations:[],defects:[{id:'flashing',title:'Flashing concern',category:'recommendation',location:'',comment:'Flashing requires further evaluation.',photos:[],default:false}]}},
        {id:'gutters',label:'Gutters',type:'rich',ratingOptions:['Inspected','Repair'],ratingCustom:{defectOptions:['Repair']},tabs:{information:[],limitations:[],defects:[]}}
    ]}]}};
    const t=await call('/api/native/templates',{cookie,body:draft});
    assert.equal(t.status,201,t.body);const templateId=JSON.parse(t.body).id;
    const created=await call('/api/native/inspections',{cookie,body:{id:'field-job',propertyAddress:'100 Synthetic Avenue',clientName:'Synthetic Client',templateId,date:'2027-01-05T12:00:00Z'}});
    assert.equal(created.status,201,created.body);
    const path='/inspections/field-job/edit';
    assert.equal((await call(path)).location,'/login');
    assert.equal((await call('/inspections/not-here/edit',{cookie})).status,404);
    const dashboard=await call('/',{cookie});assert.match(dashboard.body,/href="\/inspections\/field-job\/edit"/);
    const first=await call(path,{cookie});assert.equal(first.status,200,first.body);
    assert.match(first.body,/Roof covering/);assert.match(first.body,/Flashing concern/);assert.match(first.body,/value="Repair"/);
    const version=(html:string)=>{const v=html.match(/name="version" value="([a-f0-9]{64})"/)?.[1];assert.ok(v);return v;};
    const form={section:'exterior',item:'roof',version:version(first.body),rating:'Repair',notes:'Observed <script>synthetic</script> damage',c_0:'include',defectTitle:'Damaged flashing',defectComment:'Synthetic defect narrative',defectCategory:'recommendation',defectLocation:'North roof'};
    assert.equal((await call(path,{cookie,form,origin:'https://untrusted.example.invalid'})).status,403);
    assert.equal((await call(path,{cookie,form:{...form,rating:'Invented'}})).status,400);
    assert.equal((await call(path,{cookie,form:{...form,item:'not-here'}})).status,404);
    const saved=await call(path,{cookie,form});assert.equal(saved.status,303,saved.body);
    const after=await call(saved.location,{cookie});assert.equal(after.status,200,after.body);
    assert.match(after.body,/Finding saved/);assert.match(after.body,/Damaged flashing/);assert.match(after.body,/&lt;script&gt;synthetic/);assert.doesNotMatch(after.body,/<script>/);
    assert.equal((await call(path,{cookie,form})).status,409);
    const other=await call(path+'?section=exterior&item=gutters',{cookie});assert.equal(other.status,200,other.body);
    assert.equal((await call(path,{cookie,form:{section:'exterior',item:'gutters',version:version(other.body),rating:'Inspected',notes:'Clear gutters'}})).status,303);
    const row=(await engine.db.select().from(schema.inspectionResults))[0]!;
    const data=row.data as Record<string,any>;
    assert.equal(data['_default:exterior:roof'].rating,'Repair');
    assert.equal(data['_default:exterior:roof'].tabs.defects[0].cannedId,'flashing');
    assert.equal(data['_default:exterior:roof'].tabs.defects[0].included,true);
    assert.equal(data['_default:exterior:roof'].customComments.defects.length,1);
    assert.equal(data['_default:exterior:roof'].customComments.defects[0].comment,'Synthetic defect narrative');
    assert.equal(data['_default:exterior:gutters'].notes,'Clear gutters');
    const reopened=openNativeEngine(file,migrations,'preview');
    try {const owner=await reopened.authenticateOwner(email,password);const editor=await owner.loadFindings('field-job');assert.equal(editor.sections[0]!.items[0]!.rating,'Repair');assert.equal(editor.sections[0]!.items[1]!.notes,'Clear gutters');} finally {reopened.close();}
    // A different tenant cannot read this inspection, even knowing the id.
    await engine.db.insert(schema.tenants).values({id:'other',slug:'other',status:'active',createdAt:new Date()});
    await engine.db.insert(schema.users).values({id:'other-owner',tenantId:'other',email:'other@example.invalid',role:ROLE.OWNER,passwordHash:await hashPassword(password),createdAt:new Date()});
    const foreign=openNativeEngine(file,migrations,'other');
    try {const owner=await foreign.authenticateOwner('other@example.invalid',password);await assert.rejects(owner.loadFindings('field-job'));await assert.rejects(owner.loadReport('field-job'));await assert.rejects(owner.saveFinding('field-job',form,async()=>true));}finally{foreign.close();}
    await engine.db.update(schema.inspections).set({reportStatus:REPORT_STATUS.PUBLISHED}).where(eq(schema.inspections.id,'field-job'));
    await engine.db.update(schema.reports).set({status:REPORT_STATUS.PUBLISHED,publishedAt:new Date()}).where(eq(schema.reports.inspectionId,'field-job'));
    const locked=await call(path,{cookie});assert.equal(locked.status,200,locked.body);assert.match(locked.body,/read-only/);
    assert.equal((await call(path,{cookie,form:{...form,version:version(after.body)}})).status,409);
    const untouched=(await engine.db.select().from(schema.inspectionResults))[0]!;
    assert.deepEqual(untouched.data,row.data);
}));

test('private photo upload, captions, resizing, metadata removal, scope, stale edits and detachment',()=>fixture(async({call,engine,file})=>{
    const cookie=pair((await call('/login',{form:{email,password}})).cookie);
    const t=await call('/api/native/templates',{cookie,body:template});
    assert.equal(t.status,201,t.body);
    for(const id of ['photo-job','other-job']){
        const r=await call('/api/native/inspections',{cookie,body:{id,propertyAddress:'100 Synthetic Avenue',clientName:'Synthetic Client',templateId:JSON.parse(t.body).id,date:'2027-01-05T12:00:00Z'}});
        assert.equal(r.status,201,r.body);
    }
    const base='/inspections/photo-job/photos', edit='/inspections/photo-job/edit';
    const version=(html:string)=>{const v=html.match(/name="version" value="([a-f0-9]{64})"/)?.[1];assert.ok(v);return v;};
    const first=await call(edit,{cookie});assert.match(first.body,/capture="environment"/);
    const fields={section:'s_general',item:'roof',version:version(first.body),caption:'Roof <test>'};
    const bytes=await sharp({create:{width:2200,height:100,channels:3,background:'#aabbcc'}}).withMetadata().jpeg().toBuffer();
    assert.ok((await sharp(bytes).metadata()).exif);
    const multipart={fields,bytes};
    assert.equal((await call(base,{multipart})).status,401);
    assert.equal((await call(base,{cookie,multipart,origin:'https://untrusted.example.invalid'})).status,403);
    assert.ok([400,415].includes((await call(base,{cookie,multipart:{fields,bytes:Buffer.from('not a photo')}})).status));
    const saved=await call(base,{cookie,multipart});assert.equal(saved.status,303,saved.body);
    const after=await call(saved.location,{cookie});assert.match(after.body,/Photo updated/);assert.match(after.body,/Roof &lt;test&gt;/);
    const photoId=after.body.match(/name="photoId" value="([a-f0-9-]{36})"/)?.[1];assert.ok(photoId);
    assert.ok(existsSync(join(file+'.photos',photoId+'.jpg')));
    const url=base+'/'+photoId;
    assert.equal((await call(url)).status,401);
    assert.equal((await call('/inspections/other-job/photos/'+photoId,{cookie})).status,404);
    const image=await call(url,{cookie});assert.equal(image.status,200);assert.equal(image.headers['content-type'],'image/jpeg');assert.equal(image.headers['cache-control'],'no-store');
    const meta=await sharp(image.bytes).metadata();assert.equal(meta.width,1920);assert.equal(meta.exif,undefined);
    assert.equal((await call(base+'/edit',{cookie,form:{...fields,photoId,operation:'caption'}})).status,409);
    const caption=await call(base+'/edit',{cookie,form:{...fields,version:version(after.body),caption:'Updated caption',photoId,operation:'caption'}});assert.equal(caption.status,303,caption.body);
    const updated=await call(caption.location,{cookie});assert.match(updated.body,/Updated caption/);
    const note=await call(edit,{cookie,form:{section:fields.section,item:fields.item,version:version(updated.body),rating:'',notes:'Saved after photo'}});assert.equal(note.status,303,note.body);
    const current=await call(edit,{cookie});assert.match(current.body,/Saved after photo/);assert.match(current.body,/Updated caption/);
    const reopened=openNativeEngine(file,migrations,'preview');
    try{const owner=await reopened.authenticateOwner(email,password);assert.equal(await owner.findPhoto('photo-job',photoId),'native-photo/'+photoId+'.jpg');}finally{reopened.close();}
    const photoReport=await call('/inspections/photo-job/report',{cookie});
    assert.equal(photoReport.status,200,photoReport.body);
    assert.match(photoReport.body,/Updated caption/);
    assert.ok(photoReport.body.includes('src="'+url+'"'));
    assert.match(photoReport.body,/Saved after photo/);
    const pdf=await call('/inspections/photo-job/report.pdf',{cookie});
    assert.equal(pdf.status,200);assert.equal(pdf.headers['content-type'],'application/pdf');
    const {PDFDocument,PDFName,PDFRawStream}=await import('pdf-lib');
    const doc=await PDFDocument.load(pdf.bytes);
    assert.ok(doc.context.enumerateIndirectObjects().filter(([,o])=>o instanceof PDFRawStream&&String(o.dict.get(PDFName.of('Subtype')))==='/Image').length>=2);
    const removed=await call(base+'/edit',{cookie,form:{...fields,version:version(current.body),photoId,operation:'remove'}});assert.equal(removed.status,303,removed.body);
    assert.equal((await call(url,{cookie})).status,404);
    assert.doesNotMatch((await call('/inspections/photo-job/report',{cookie})).body,/Updated caption/);
    assert.ok(existsSync(join(file+'.photos',photoId+'.jpg')));
    await engine.db.update(schema.inspections).set({reportStatus:REPORT_STATUS.PUBLISHED}).where(eq(schema.inspections.id,'photo-job'));
    await engine.db.update(schema.reports).set({status:REPORT_STATUS.PUBLISHED,publishedAt:new Date()}).where(eq(schema.reports.inspectionId,'photo-job'));
    const locked=await call(edit,{cookie});assert.doesNotMatch(locked.body,/capture="environment"/);
    assert.equal((await call(base,{cookie,multipart:{fields:{...fields,version:version(current.body)},bytes}})).status,409);
}));

test('owner report preview uses canonical included findings, client metadata, and stays read-only',()=>fixture(async({call,engine})=>{
    const cookie=pair((await call('/login',{form:{email,password}})).cookie);
    const t=await call('/api/native/templates',{cookie,body:{name:'Report sample',schema:{schemaVersion:2,sections:[
        {id:'roofing',title:'Roofing',items:[
            {id:'cover',label:'Roof covering',type:'rich',ratingOptions:['Inspected','Repair'],ratingCustom:{defectOptions:['Repair']},tabs:{
                information:[{id:'info',title:'Visible roof',comment:'Viewed from eaves',default:false}],
                limitations:[{id:'limit',title:'Access limitation',comment:'No attic access',default:false}],
                defects:[{id:'d1',title:'Loose flashing',category:'recommendation',location:'West side',comment:'Secure loose flashing',photos:[],default:false},{id:'d2',title:'Excluded item',category:'maintenance',location:'',comment:'Hidden excluded narrative',photos:[],default:false}]}},
            {id:'drainage',label:'Drainage',type:'rich',ratingOptions:['Inspected','Repair'],tabs:{information:[],limitations:[],defects:[]}}
        ]}
    ]}}});
    assert.equal(t.status,201,t.body);
    const result=await call('/api/native/inspections',{cookie,body:{id:'report-job',propertyAddress:'123 <script>test</script> Avenue',clientName:'Synthetic Client',templateId:JSON.parse(t.body).id,date:'2027-01-05T12:00:00Z'}});
    assert.equal(result.status,201,result.body);
    const now=new Date();
    await engine.db.insert(schema.contactRoleProfiles).values({id:'preview-client-role',tenantId:'preview',key:'preview-report-client',kind:'client',label:'Report Client',createdAt:now,updatedAt:now});
    await engine.db.insert(schema.contacts).values({id:'preview-client',tenantId:'preview',name:'Report Test Buyer',createdAt:now});
    await engine.db.insert(schema.inspectionPeople).values({id:'preview-client-join',tenantId:'preview',inspectionId:'report-job',contactId:'preview-client',roleProfileId:'preview-client-role',createdAt:now});
    await engine.db.insert(schema.tenants).values({id:'foreign-report',slug:'foreign-report',status:'active',createdAt:now});
    await engine.db.insert(schema.contacts).values({id:'foreign-client',tenantId:'foreign-report',name:'Foreign Client Secret',createdAt:now});
    await engine.db.insert(schema.inspectionPeople).values({id:'foreign-client-join',tenantId:'preview',inspectionId:'report-job',contactId:'foreign-client',roleProfileId:'preview-client-role',createdAt:now});
    await engine.db.update(schema.inspections).set({yearBuilt:1998,sqft:2450}).where(eq(schema.inspections.id,'report-job'));
    const path='/inspections/report-job/report', edit='/inspections/report-job/edit';
    assert.equal((await call(path)).location,'/login');
    assert.equal((await call('/inspections/absent/report',{cookie})).status,404);
    assert.equal((await call(path,{cookie,method:'POST'})).status,405);
    const dashboard=await call('/',{cookie});assert.match(dashboard.body,/href="\/inspections\/report-job\/report"/);
    const first=await call(edit,{cookie});assert.match(first.body,/Preview report/);
    const version=first.body.match(/name="version" value="([a-f0-9]{64})"/)?.[1];assert.ok(version);
    const form={section:'roofing',item:'cover',version,rating:'Repair',notes:'Recorded <script>note</script>',c_0:'include',c_1:'include',c_2:'include',c_3:'exclude',defectTitle:'Exposed wiring',defectComment:'Consult a qualified electrician',defectCategory:'safety',defectLocation:'Utility area'};
    const saved=await call(edit,{cookie,form});assert.equal(saved.status,303,saved.body);
    const before=await engine.db.select().from(schema.inspectionResults);
    assert.equal((await call(path+'.pdf')).location,'/login');
    assert.equal((await call(path+'.pdf',{cookie,method:'POST'})).status,405);
    assert.equal((await call('/inspections/absent/report.pdf',{cookie})).status,404);
    const download=await call(path+'.pdf',{cookie});
    assert.equal(download.status,200,download.body.slice(0,100));assert.equal(download.headers['cache-control'],'no-store');
    assert.match(String(download.headers['content-disposition']),/report-job-draft.pdf/);
    const {PDFDocument}=await import('pdf-lib');
    assert.ok((await PDFDocument.load(download.bytes)).getPageCount()>=2);
    const report=await call(path,{cookie});
    assert.equal(report.status,200,report.body);assert.equal(report.headers['cache-control'],'no-store');
    for(const value of ['Owner preview','Roofing','Report Test Buyer','1998','2,450','January 5, 2027','1 of 2 supported items rated','Loose flashing','West side','Exposed wiring','Utility area','Consult a qualified electrician','Visible roof','Access limitation','Not rated','Recorded &lt;script&gt;note&lt;/script&gt;','href="#finding-0-0"'])assert.ok(report.body.includes(value),value);
    assert.doesNotMatch(report.body,/Foreign Client Secret|Hidden excluded narrative|Excluded item|<script>/);
    assert.deepEqual(await engine.db.select().from(schema.inspectionResults),before);
    const reports=await engine.db.select().from(schema.reports);
    assert.equal(reports[0]!.status,REPORT_STATUS.IN_PROGRESS);
    await engine.db.update(schema.inspections).set({reportStatus:REPORT_STATUS.PUBLISHED}).where(eq(schema.inspections.id,'report-job'));
    await engine.db.update(schema.reports).set({status:REPORT_STATUS.PUBLISHED,publishedAt:now}).where(eq(schema.reports.inspectionId,'report-job'));
    assert.match((await call(path,{cookie})).body,/not the frozen published document/);
}));

test('PDF pagination and incomplete draft safeguards',async()=>{
    const {renderDraft,ExportError}=await import('./report-pdf.mjs');
    const {PDFDocument}=await import('pdf-lib');
    const item={label:'Test finding',type:'rich',rating:'',levels:[],comments:[],custom:[],photos:[],notes:'Long narrative '.repeat(1000)};
    const model={inspection:{propertyAddress:'Synthetic address',date:'2027-01-05'},sections:[{title:'Exterior',items:[item]}]};
    const bytes=await renderDraft('Test Company',model,null);
    assert.ok((await PDFDocument.load(bytes)).getPageCount()>3);
    await assert.rejects(renderDraft('Test Company',{...model,collaborative:true},null),ExportError);
    await assert.rejects(renderDraft('Test Company',{...model,sections:[{title:'Exterior',items:[{...item,notes:'',photos:[{id:crypto.randomUUID()}]}]}]},async()=>{throw new Error('missing');}),ExportError);
});

test('client release is frozen, scoped, gated, replaceable, expiring and revocable',()=>fixture(async({call,engine,advance,file,sent})=>{
    const cookie=pair((await call('/login',{form:{email,password}})).cookie);
    const t=await call('/api/native/templates',{cookie,body:{...template,schema:{schemaVersion:2,sections:[{id:'ext',title:'Exterior',items:[{...template.schema.sections[0].items[0],ratingCustom:{defectOptions:['Repair']}}]}]}}});
    const made=await call('/api/native/inspections',{cookie,body:{id:'client-job',propertyAddress:'123 Portal Street',clientName:'Test Client',templateId:JSON.parse(t.body).id,date:'2027-01-05T12:00:00Z'}});
    assert.equal(made.status,201,made.body);
    const base='/inspections/client-job', report=base+'/report', action=base+'/release';
    const version=async(path:string)=>(await call(path,{cookie})).body.match(/name="version" value="([a-f0-9]{64})"/)![1];
    const release=async()=>call(action,{cookie,form:{action:'release',approved:'yes',version:await version(report)}});
    assert.equal((await release()).status,409);
    const save=async(notes:string)=>call(base+'/edit',{cookie,form:{section:'ext',item:'roof',version:await version(base+'/edit'),rating:'Repair',notes}});
    assert.equal((await save('Approved narrative')).status,303);
    const bytes=await sharp({create:{width:200,height:150,channels:3,background:'#654321'}}).jpeg().toBuffer();
    assert.equal((await call(base+'/photos',{cookie,multipart:{fields:{section:'ext',item:'roof',version:await version(base+'/edit'),caption:'Approved photo'},bytes}})).status,303);
    assert.equal((await call(action,{form:{action:'release'}})).status,401);
    assert.equal((await call(action,{cookie,form:{action:'release',approved:'yes',version:'bad'}})).status,409);
    const getCode=async()=>{const r=await release();assert.equal(r.status,200,r.body);return r.body.match(/readonly value="([A-Za-z0-9_-]{24})"/)![1];};
    const sendCopy=async(confirmRecipient:string,v:string)=>call(action,{cookie,form:{action:'release',approved:'yes',version:v,notify:'yes',recipient:'buyer@example.invalid',confirmRecipient}});
    const v=await version(report);
    assert.equal((await sendCopy('wrong@example.invalid',v)).status,400);
    assert.equal((await sendCopy('buyer@example.invalid','bad')).status,409);
    assert.equal(sent.length,0);
    const receipt=await sendCopy('buyer@example.invalid',v);
    assert.match(receipt.body,/Email accepted for buyer/);
    const code=receipt.body.match(/readonly value="([A-Za-z0-9_-]{24})"/)![1];
    assert.equal(sent.length,1);
    assert.deepEqual(sent[0].to,['buyer@example.invalid']);
    for(const body of [sent[0].html,sent[0].text]){
        assert.ok(body.includes(code) && body.includes(origin+'/portal') && body.includes('Loyal to the Buyer'));
        assert.doesNotMatch(body,/Approved narrative|Portal Street/);
    }
    const login=async(code:string)=>call('/portal',{form:{code}});
    assert.equal((await login('bad')).status,403);
    const opened=await login(code);assert.equal(opened.status,303);
    const client={cookie:pair(opened.cookie)};
    assert.equal((await call(report,client)).location,'/login');
    const view=await call('/portal',client);
    assert.match(view.body,/Approved narrative/);assert.doesNotMatch(view.body,/Owner preview|Back to checklist|\/inspections\/|Release client copy/);
    const photo=view.body.match(/src="(\/portal\/photos\/[a-f0-9-]+)"/)![1];
    assert.equal((await call(photo,client)).status,200);
    assert.equal((await call('/portal/photos/'+crypto.randomUUID(),client)).status,404);
    assert.equal((await call(photo)).status,404);
    const pdf=await call('/portal/report.pdf',client);
    assert.equal(pdf.status,200);assert.equal(pdf.headers['content-type'],'application/pdf');
    assert.equal((await save('Private revision')).status,303);
    assert.doesNotMatch((await call('/portal',client)).body,/Private revision/);
    const reopened=openNativeEngine(file,migrations,'preview');
    try{assert.ok(await reopened.portal.open(code,Date.now()));}finally{reopened.close();}
    await engine.db.update(schema.inspections).set({paymentRequired:true,paymentStatus:'unpaid'});
    assert.equal((await call(photo,client)).status,404);assert.equal((await release()).status,409);
    await engine.db.update(schema.inspections).set({paymentStatus:'paid',agreementRequired:true});
    assert.equal((await call('/portal/report.pdf',client)).status,404);
    await engine.db.update(schema.inspections).set({agreementRequired:false});
    const replacement=await getCode();assert.equal((await login(code)).status,403);
    assert.equal((await login(replacement)).status,303);
    assert.equal((await call(action,{cookie,form:{action:'revoke'}})).status,200);
    assert.equal((await login(replacement)).status,403);
    const last=await getCode();advance(8*86400000);
    assert.equal((await login(last)).status,403);
}));

test('confirmed scheduler bookings import once, retry after a missing template, survive restart and follow cancellation',()=>fixture(async({engine,call,file})=>{
    const {DatabaseSync}=await import('node:sqlite');
    const path=file+'.scheduler';
    const source=new DatabaseSync(path);
    try{
        source.exec('CREATE TABLE bookings(id TEXT PRIMARY KEY,date TEXT,time TEXT,status TEXT,details TEXT,quote TEXT,created TEXT)');
        const cookie=pair((await call('/login',{form:{email,password}})).cookie);
        const t=await call('/api/native/templates',{cookie,body:template});
        const templateId=JSON.parse(t.body).id;
        const details={address:'101 Sample St',city:'Bettendorf',state:'IA',zip:'52722',service:'single',sqft:2450,year:1998,role:'Buyer / homeowner',name:'Example Buyer',email:'buyer@example.invalid',phone:'555-0100',notes:'Private <script>note</script>'};
        const quote={lines:[{label:'Home inspection',fee:450},{label:'Photo discount',fee:-50}],total:400};
        const add=(id:string,date:string,status:string)=>source.prepare('INSERT INTO bookings VALUES(?,?,?,?,?,?,?)').run(id,date,'10:00',status,JSON.stringify(details),JSON.stringify(quote),'2026-12-25');
        add('aaaaaaaaaaaaaaaaaaaa','2027-01-05','Pending');
        add('bbbbbbbbbbbbbbbbbbbb','2026-12-20','Confirmed');
        add('cccccccccccccccccccc','2027-01-06','Cancelled');
        const config={path,from:'2027-01-01',templates:{single:templateId}};
        assert.equal((await engine.scheduler.sync(config)).created,0);
        source.exec("UPDATE bookings SET status='Confirmed' WHERE status='Pending'");
        assert.equal((await engine.scheduler.sync({...config,templates:{}})).failed,1);
        const [a,b]=await Promise.all([engine.scheduler.sync(config),engine.scheduler.sync(config)]);
        assert.equal(a.created,1,JSON.stringify(a));assert.equal(b.created,1);
        const rows=await engine.db.select().from(schema.inspections);
        assert.equal(rows.length,1);const row=rows[0]!;
        assert.equal(row.status,'confirmed');assert.equal(row.date,'2027-01-05');assert.equal(row.sqft,2450);assert.equal(row.yearBuilt,1998);
        assert.equal(row.propertyAddress,'101 Sample St, Bettendorf, IA 52722');
        assert.equal((await engine.db.select().from(schema.reports)).length,1);
        const editor=await call('/inspections/'+row.id+'/edit',{cookie});
        for(const value of ['10:00 CT','Photo discount','$400.00','Private &lt;script&gt;note','Example Buyer'])assert.ok(editor.body.includes(value),value);
        assert.doesNotMatch((await call('/inspections/'+row.id+'/report',{cookie})).body,/Private &lt;script&gt;note|555-0100/);
        const reopened=openNativeEngine(file,migrations,'preview');
        try{assert.equal((await reopened.scheduler.sync(config)).created,0);}finally{reopened.close();}
        assert.equal((await engine.db.select().from(schema.inspections)).length,1);
        assert.equal(source.prepare("SELECT count(*) AS n FROM bookings WHERE status='Confirmed'").get()!.n,2);
        source.exec("UPDATE bookings SET status='Cancelled' WHERE id='aaaaaaaaaaaaaaaaaaaa'");
        assert.equal((await engine.scheduler.sync(config)).cancelled,1);
        assert.equal((await engine.db.select().from(schema.inspections))[0]!.status,'cancelled');
        assert.equal((await engine.db.select().from(schema.reports)).length,1);
        assert.equal((await engine.scheduler.sync(config)).cancelled,0);
    }finally{source.close();}
}));

test('report mail is opt-in, checks access on retry and uses one idempotency key',async()=>{
    assert.equal(reportMailer({},origin),null);
    const calls:any[]=[];
    const mail=reportMailer({HG_REPORT_EMAIL_ENABLED:'1',HG_EMAIL_FROM:'team@example.invalid',HG_OWNER_EMAIL:'owner@example.invalid',RESEND_API_KEY:'fake'},origin,async (_:string,req:any)=>{
        calls.push(req);return calls.length===1?new Response(null,{status:503}):Response.json({id:'ok'});
    })!;
    const send=(active:()=>Promise<boolean>)=>mail('test@example.invalid','a'.repeat(24),active);
    assert.equal(await send(async()=>false),false);
    assert.equal(calls.length,0);
    let checks=0;
    assert.equal(await send(async()=>++checks>0),true);
    assert.equal(checks,2);
    assert.equal(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);
});

test('owner and photos survive a restart without bootstrap secrets and missing data stops startup',async()=>{
    const root=mkdtempSync(join(tmpdir(),'oi-storage-'));
    const open=(pw='')=>persistentWorkspace(root,'preview',pw?email:'',pw,bootstrapOwner);
    try {
        await assert.rejects(open());
        const first=await open(password);
        const photo=join(first.photos,'fixture.jpg');
        writeFileSync(photo,'fixture');
        first.engine.close();
        for(const pw of ['','Changed-'+crypto.randomUUID()]){
            const next=await open(pw);
            try{
                assert.ok(await next.engine.authenticateOwner(email,password));
                if(pw)await assert.rejects(next.engine.authenticateOwner(email,pw));
                assert.equal(readFileSync(photo,'utf8'),'fixture');
            }finally{next.engine.close();}
        }
        unlinkSync(join(root,'home-guard-inspections','inspections.sqlite'));
        await assert.rejects(open(password),/incomplete/);
    }finally{rmSync(root,{recursive:true,force:true});}
});
