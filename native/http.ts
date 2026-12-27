import {recipient} from './report-email.mjs';
// Native single-workspace HTTP transport. The Worker routes are not mounted here.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { openNativeEngine } from './engine';
import { readFileSync } from 'node:fs';
import { loginPage, dashboardPage, formErrorPage } from './workspace.mjs';
import { editorLink, editorPage, editorErrorPage } from './editor-view.mjs';
import {portalPage,releasePage} from './portal.mjs';
import { reportPage } from './report-view.mjs';
import { createPhotoStore, MAX_UPLOAD_BYTES, PhotoError } from './photos';
const fieldAssets=new Map(['index.html','field.js','worker.js','field.css'].map(name=>[name,readFileSync(new URL('./field/'+name,import.meta.url),'utf8')]));
function fieldItem(i:any){
    if(!i)throw new Error('Missing saved item');
    const {id,label,rating,notes,levels,comments,version,editable,photos,custom}=i;
    return {id,label,rating,notes,levels,comments,version,editable,photos,custom:custom.filter((d:any)=>d?.included===true).map((d:any)=>d.title)};
}
const css = readFileSync(new URL('./workspace.css', import.meta.url), 'utf8');
const brandMark = readFileSync(new URL('./brand.svg', import.meta.url), 'utf8');

type Engine = ReturnType<typeof openNativeEngine>;
type Owner = Awaited<ReturnType<Engine['authenticateOwner']>>;
type Session = { owner: Owner; expires: number };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const lifespan = 8 * 60 * 60 * 1000;
const bodyLimit = 128 * 1024;
class RequestError extends Error {
    constructor(readonly status: number) { super('Invalid request'); }
}
async function input(req: IncomingMessage) {
    const type = req.headers['content-type']?.split(';')[0];
    if (type !== 'application/json' && type !== 'application/x-www-form-urlencoded') throw new RequestError(415);
    if (Number(req.headers['content-length']) > bodyLimit) throw new RequestError(413);
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > bodyLimit) throw new RequestError(413);
        chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
        const result = type === 'application/json' ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
        return result as Record<string, unknown>;
    } catch { throw new RequestError(400); }
}
async function photoInput(req:IncomingMessage) {
    const type=req.headers['content-type']??'';
    if(!/^multipart\/form-data\s*;/i.test(type))throw new PhotoError(415,'Select an image file');
    const limit=MAX_UPLOAD_BYTES+65536;
    if(Number(req.headers['content-length'])>limit)throw new PhotoError(413,'Choose a photo smaller than 10 MB');
    let size=0;const chunks:Buffer[]=[];
    for await(const chunk of req.iterator({destroyOnReturn:false})){
        size+=chunk.length;if(size>limit)throw new PhotoError(413,'Choose a photo smaller than 10 MB');
        chunks.push(chunk);
    }
    let form:FormData;
    try {form=await new Request('http://localhost/upload',{method:'POST',headers:{'Content-Type':type},body:Buffer.concat(chunks)}).formData();}
    catch {throw new PhotoError(400,'Invalid photo upload');}
    const allowed=['section','item','version','caption','photo'];
    if([...form.keys()].some(k=>!allowed.includes(k))||allowed.some(k=>form.getAll(k).length>1))throw new PhotoError(400,'Invalid photo form');
    const file=form.get('photo');
    if(!(file instanceof File)||file.size===0)throw new PhotoError(400,'Select an image file');
    if(file.size>MAX_UPLOAD_BYTES)throw new PhotoError(413,'Choose a photo smaller than 10 MB');
    const fields:Record<string,unknown>={};
    for(const k of ['section','item','version','caption']){
        const value=form.get(k);if(typeof value!=='string')throw new PhotoError(400,'Invalid photo form');
        fields[k]=value;
    }
    return {fields,bytes:Buffer.from(await file.arrayBuffer())};
}
function inspectInput(data: Record<string, unknown>) {
    // Allow only the fields exposed by this limited owner workflow; do not let
    // callers supply tenant, status, payment data, or arbitrary assignment.
    const allowed = ['id','propertyAddress','clientName','clientEmail','templateId','date'];
    if (Object.keys(data).some(key => !allowed.includes(key))) throw new RequestError(400);
    return Object.fromEntries(Object.entries(data).filter(([key,value]) => key !== 'clientEmail' || value !== ''));
}
const summary = (row: { id: string; propertyAddress: string; date: string; status: string }) =>
    ({ id: row.id, propertyAddress: row.propertyAddress, date: row.date, status: row.status });

export function createNativeServer(engine: Engine, origin: string, options: { now?: () => number; brand?: string; photoDir?: string; mailer?: null | ((to:string,code:string,active:()=>Promise<boolean>)=>Promise<boolean>) } = {}) {
    const url = new URL(origin);
    if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) {
        throw new Error('Set an exact HTTPS origin or an HTTP loopback origin');
    }
    const secure = url.protocol === 'https:';
    const cookieName = secure ? '__Host-oi_native' : 'oi_native_local';
    const now = options.now ?? Date.now;
    const brand = options.brand?.trim() || 'Inspection workspace';
    if (brand.length > 100) throw new Error('Brand name too long');
    const sessions = new Map<string, Session>();
    const photoStore=options.photoDir?createPhotoStore(options.photoDir):null;
    let uploadBusy=false, pdfBusy=false;
    let loginWindow = 0, attempts = 0;
    function cookie(req: IncomingMessage) {
        const values = (req.headers.cookie ?? '').split(';').map(s=>s.trim()).filter(s=>s.startsWith(cookieName+'='));
        const value = values.length === 1 ? values[0]!.slice(cookieName.length+1) : '';
        return /^[a-f0-9]{64}$/.test(value) ? digest(value) : '';
    }
    function setCookie(res: ServerResponse, value: string, age: number) {
        res.setHeader('Set-Cookie', cookieName+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(secure?'; Secure':''));
    }
    function send(res: ServerResponse, status: number, data: string, type = 'text/html; charset=utf-8') {
        res.writeHead(status, {'Content-Type':type}); res.end(data);
    }
    function json(res: ServerResponse, status: number, data: unknown) {
        send(res,status,JSON.stringify(data),'application/json; charset=utf-8');
    }
    function redirect(res: ServerResponse, location: string) {
        res.writeHead(303, { Location: location }); res.end();
    }
    async function session(req: IncomingMessage) {
        const key = cookie(req);
        const current = sessions.get(key);
        if (!current) return null;
        if (current.expires <= now() || !(await current.owner.isBrowserSessionCurrent())) {
            sessions.delete(key); return null;
        }
        return current;
    }
    const server = createServer(async (req,res) => {
        res.setHeader('Cache-Control','no-store');
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('X-Frame-Options','DENY');
        res.setHeader('Referrer-Policy','same-origin');
        res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
        if (secure) res.setHeader('Strict-Transport-Security','max-age=31536000');
        try {
            const raw = req.url ?? '';
            // Only the dashboard supports query parameters. Other paths remain exact.
            if(req.method==='GET'&&req.headers.host===url.host&&raw.startsWith('/field/')){
                const name=raw.slice(7)||'index.html';
                if(!fieldAssets.has(name))return json(res,404,{error:'Missing field asset'});
                res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; worker-src 'self'; img-src 'self' blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
                return send(res,200,fieldAssets.get(name)!,name.endsWith('.js')?'text/javascript; charset=utf-8':name.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8');
            }
            const dashboard = raw === '/' || raw.startsWith('/?');
            const editorRoute = /^\/inspections\/([A-Za-z0-9_-]{1,64})\/edit(?:\?([^#]*))?$/.exec(raw);
            const reportRoute=/^\/inspections\/([A-Za-z0-9_-]{1,64})\/report(\.pdf)?$/.exec(raw);
            const photoRoute=/^\/inspections\/([A-Za-z0-9_-]{1,64})\/photos(?:\/(edit|[a-f0-9-]{36}))?$/.exec(raw);
            const path = dashboard ? '/' : raw;
            const query = new URLSearchParams(dashboard ? raw.slice(2) : editorRoute?.[2]??'');
            if (req.headers.host !== url.host) throw new RequestError(400);
            if (req.method !== 'GET' && req.method !== 'POST') throw new RequestError(405);
            if (req.method === 'POST' && req.headers.origin !== origin) throw new RequestError(403);
            if (req.method === 'GET' && path === '/healthz') return json(res,200,{status:'ok'});
            if (req.method === 'GET' && path === '/native.css') return send(res,200,css,'text/css; charset=utf-8');
            if (req.method === 'GET' && path === '/brand.svg') return send(res,200,brandMark,'image/svg+xml');
            if (req.method === 'GET' && path === '/login') return send(res,200,loginPage(brand));
            if (req.method === 'POST' && path === '/login') {
                // Bounded global throttle is intentional for this single-owner
                // process; does not trust spoofable proxy identity headers.
                const time = now();
                if (time-loginWindow >= 60000) {loginWindow=time; attempts=0;}
                if (++attempts > 8) {res.setHeader('Retry-After','60'); return send(res,429,loginPage(brand,true));}
                const data = await input(req);
                if (typeof data.email !== 'string' || typeof data.password !== 'string' || data.email.length > 254 || data.password.length > 1024) throw new RequestError(400);
                let owner: Owner;
                try {
                    owner = await engine.authenticateOwner(data.email.trim().toLowerCase(),data.password);
                    if (!(await owner.isBrowserSessionCurrent())) throw new Error();
                } catch { return send(res,401,loginPage(brand,true)); }
                sessions.delete(cookie(req));
                for (const [key,item] of sessions) if (item.expires <= time) sessions.delete(key);
                if (sessions.size >= 32) sessions.delete(sessions.keys().next().value!);
                const token = randomBytes(32).toString('hex');
                sessions.set(digest(token),{owner,expires:time+lifespan});
                setCookie(res,token,lifespan/1000);
                return redirect(res,'/');
            }
            if(path==='/portal'||path.startsWith('/portal/')){
                const name=secure?'__Host-oi_client':'oi_client';
                const set=(code:string)=>res.setHeader('Set-Cookie',name+'='+code+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+(code?3600:0)+(secure?'; Secure':''));
                if(req.method==='POST'&&path==='/portal/exit'){set('');return redirect(res,'/portal');}
                if(req.method==='POST'&&path==='/portal'){
                    const code=String((await input(req)).code??'').trim();
                    if(!await engine.portal.open(code,now()))return send(res,403,portalPage(brand,true));
                    set(code);return redirect(res,'/portal');
                }
                if(req.method!=='GET')return json(res,405,{error:'Read only'});
                const code=(req.headers.cookie??'').split(';').map(v=>v.trim()).find(v=>v.startsWith(name+'='))?.slice(name.length+1)??'';
                const copy=await engine.portal.open(code,now());
                if(!copy){
                    if(code)set('');
                    return path==='/portal'?send(res,200,portalPage(brand,!!code)):json(res,404,{error:'Unavailable'});
                }
                if(path==='/portal')return send(res,200,reportPage(brand,copy,{client:true,photosEnabled:!!photoStore}));
                const photo=/^\/portal\/photos\/([a-f0-9-]{36})$/.exec(path);
                if(photo&&photoStore&&copy.sections.some((s:any)=>s.items.some((i:any)=>i.photos.some((p:any)=>p.id===photo[1])))){
                    const bytes=await photoStore.read('native-photo/'+photo[1]+'.jpg');
                    if(!await engine.portal.open(code,now()))return json(res,404,{error:'Unavailable'});
                    res.writeHead(200,{'Content-Type':'image/jpeg'});res.end(bytes);return;
                }
                if(path==='/portal/report.pdf'){
                    if(pdfBusy)return json(res,429,{error:'Try again shortly'});
                    pdfBusy=true;
                    try{
                        const {renderDraft}=await import('./report-pdf.mjs');
                        const bytes=await renderDraft(brand,copy,photoStore?async(id:string)=>photoStore.read('native-photo/'+id+'.jpg'):null,true);
                        if(!await engine.portal.open(code,now()))return json(res,404,{error:'Unavailable'});
                        res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="inspection-report.pdf"'});
                        res.end(bytes);return;
                    }finally{pdfBusy=false;}
                }
                return json(res,404,{error:'Unavailable'});
            }
            const current = await session(req);
            if (!current) {
                if (req.method === 'GET' && (path === '/'||editorRoute||reportRoute)) return redirect(res,'/login');
                return json(res,401,{error:'Sign in required'});
            }
            if (req.method === 'POST' && path === '/logout') {
                sessions.delete(cookie(req)); setCookie(res,'',0); return redirect(res,'/login');
            }
            const owner = current.owner;
            const release=/^\/inspections\/([A-Za-z0-9_-]{1,64})\/release$/.exec(path);
            if(release&&req.method==='POST'){
                const id=release[1]!, data=await input(req);
                if(data.action==='revoke'){engine.portal.revoke(id);return send(res,200,releasePage(brand,id,origin,{}));}
                if(data.action!=='release')throw new RequestError(400);
                const to=data.notify==='yes'?recipient(data):null;
                if(data.notify && (!to || !options.mailer))return send(res,400,releasePage(brand,id,origin,{error:'Check that email is enabled and both client email addresses match. No new code was issued.'}));
                if(pdfBusy)return json(res,429,{error:'Try again shortly'});
                pdfBusy=true;
                let result;
                try{
                    const model=await owner.loadReport(id);
                    result=await engine.portal.release(model,data,owner.userId,now(),photoStore,async()=>await session(req)===current);
                }finally{pdfBusy=false;}
                if(to && result.code && options.mailer){
                    const code=result.code;
                    const accepted=await options.mailer(to,code,async()=>await session(req)===current && !!await engine.portal.open(code,now())).catch(()=>false);
                    const notice=accepted?'Email accepted for '+to+'. Inbox delivery is not yet confirmed.':
                      'Email unconfirmed. Check delivery and verify access before sharing the code privately.';
                    return send(res,200,releasePage(brand,id,origin,{code,notice}));
                }
                return send(res,result.error?409:200,releasePage(brand,id,origin,result));
            }
            if(reportRoute){
                if(req.method!=='GET')return json(res,405,{error:'Report preview is read-only'});
                const {EditorError}=await import('./findings');
                try{
                    const model=await owner.loadReport(reportRoute[1]!);
                    if(reportRoute[2]){
                        if(pdfBusy)return json(res,429,{error:'Another report is being generated. Please retry shortly.'});
                        pdfBusy=true;
                        try{
                            const {renderDraft,ExportError}=await import('./report-pdf.mjs');
                            try{
                                const bytes=await renderDraft(brand,model,photoStore?async(id:string)=>photoStore.read('native-photo/'+id+'.jpg'):null);
                                if(await session(req)!==current)return json(res,401,{error:'Sign in required'});
                                res.writeHead(200,{'Content-Type':'application/pdf','Content-Length':bytes.length,
                                    'Content-Disposition':'attachment; filename="inspection-'+reportRoute[1]+'-draft.pdf"'});
                                res.end(bytes);return;
                            }catch(error){
                                if(error instanceof ExportError)return json(res,422,{error:error.message});
                                throw error;
                            }
                        }finally{pdfBusy=false;}
                    }
                    return send(res,200,reportPage(brand,model,{photosEnabled:!!photoStore,controls:engine.portal.controls(model,now(),!!options.mailer)}));
                }catch(error){
                    if(error instanceof EditorError)return send(res,error.status,editorErrorPage(brand,reportRoute[1]!,error.message));
                    throw error;
                }
            }
            if(photoRoute) {
                if(!photoStore)return json(res,404,{error:'Photo storage is not configured'});
                const id=photoRoute[1]!, action=photoRoute[2];
                const {EditorError}=await import('./findings');
                let draft:Record<string,unknown>={};
                let held=false;
                try {
                    if(req.method==='GET'&&action&&action!=='edit') {
                        const key=await owner.findPhoto(id,action);
                        const bytes=await photoStore.read(key);
                        res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':bytes.length,'Content-Disposition':'inline'});
                        res.end(bytes);return;
                    }
                    if(req.method==='POST'&&!action) {
                        if(uploadBusy)throw new PhotoError(429,'Another photo is uploading. Try again shortly.');
                        uploadBusy=true;held=true;
                        const upload=await photoInput(req);draft=upload.fields;
                        // Check session again before any disk write, and serialize
                        // with the same finding writer used by notes and ratings.
                        await owner.changePhoto(id,draft,async()=>(await session(req))===current,
                            async()=>photoStore.save(await photoStore.normalize(upload.bytes)));
                    } else if(req.method==='POST'&&action==='edit') {
                        draft=await input(req);
                        if(Object.keys(draft).some(k=>!['section','item','version','caption','photoId','operation'].includes(k)))throw new PhotoError(400,'Invalid photo form');
                        await owner.changePhoto(id,draft,async()=>(await session(req))===current);
                    } else return json(res,404,{error:'Photo not found'});
                    return redirect(res,editorLink(id,String(draft.section),String(draft.item))+'&photoSaved=1');
                } catch(error) {
                    req.resume();
                    const status=error instanceof EditorError||error instanceof PhotoError?error.status:500;
                    const message=error instanceof EditorError||error instanceof PhotoError?error.message:'Photo could not be saved or opened';
                    if(req.method==='GET')return json(res,status,{error:message});
                    return send(res,status,editorErrorPage(brand,id,message,draft));
                } finally {if(held)uploadBusy=false;}
            }
            const field=/^\/api\/native\/field\/([A-Za-z0-9_-]{1,64})$/.exec(path);
            if(field){
                const id=field[1]!;
                const {EditorError}=await import('./findings');
                let held=false;
                try{
                    if(req.method==='GET'){
                        const m=await owner.loadFindings(id);
                        if(m.locked)return json(res,409,{error:'Inspection locked'});
                        return json(res,200,{id,owner:owner.userId,address:m.inspection.propertyAddress,photosEnabled:!!photoStore,
                            items:m.sections.flatMap(s=>s.items.filter(i=>i.editable).map(i=>({...fieldItem(i),section:s.id,group:s.title})))});
                    }
                    if(req.headers['x-field-owner']!==owner.userId)return json(res,403,{error:'Sign in with the original account'});
                    const allowed=async()=>await session(req)===current;
                    if(req.headers['content-type']?.startsWith('multipart/form-data')){
                        if(!photoStore||uploadBusy)return json(res,429,{error:'Photo storage busy or unavailable'});
                        held=true;uploadBusy=true;
                        const upload=await photoInput(req);
                        const saved=await owner.changePhoto(id,upload.fields,allowed,async()=>photoStore.save(await photoStore.normalize(upload.bytes)));
                        return json(res,200,fieldItem(saved));
                    }
                    const saved=await owner.saveFinding(id,await input(req),allowed);
                    return json(res,200,fieldItem(saved));
                }catch(error){
                    req.resume();
                    if(error instanceof EditorError||error instanceof PhotoError)return json(res,error.status,{error:error.message});
                    throw error;
                }finally{if(held)uploadBusy=false;}
            }
            if(editorRoute) {
                const id=editorRoute[1]!;
                const {EditorError}=await import('./findings');
                let draft:Record<string,unknown>={};
                try {
                    if(req.method==='POST'){
                        draft=await input(req);
                        await owner.saveFinding(id,draft,async ()=> (await session(req))===current);
                        return redirect(res,editorLink(id,String(draft.section),String(draft.item))+'&saved=1');
                    }
                    const editor=await owner.loadFindings(id);
                    const sectionId=query.get('section')??'', itemId=query.get('item')??'';
                    if((sectionId||itemId)&&!editor.sections.some(s=>s.id===sectionId&&s.items.some(i=>i.id===itemId))) throw new EditorError(404,'Checklist item not found');
                    return send(res,200,editorPage(brand,editor,{booking:engine.scheduler.card(id),sectionId,itemId,saved:query.get('saved')==='1',photoSaved:query.get('photoSaved')==='1',photosEnabled:!!photoStore}));
                } catch(error) {
                    if(error instanceof EditorError) return send(res,error.status,editorErrorPage(brand,id,error.message,draft));
                    throw error;
                }
            }
            if (req.method === 'GET' && path === '/') {
                const [inspections,templates] = await Promise.all([owner.listStoredInspections(),owner.listTemplates()]);
                const q=(query.get('q')??'').trim().slice(0,200);
                const status=(query.get('status')??'').slice(0,100);
                const notice=query.get('saved')==='template'?'Checklist saved.':query.get('saved')==='inspection'?'Inspection record saved.':'';
                return send(res,200,dashboardPage(brand,inspections,templates,{q,status,id:randomUUID(),notice,warning:engine.scheduler.notice()}));
            }
            if (req.method === 'POST' && path === '/templates') {
                const data=await input(req);
                if (Object.keys(data).some(key=>!['name','section','items'].includes(key))) throw new RequestError(400);
                try {
                    if (typeof data.name!=='string'||typeof data.section!=='string'||typeof data.items!=='string') throw new Error();
                    const name=data.name.trim(), title=data.section.trim();
                    const items=data.items.split(/\r?\n/).map(value=>value.trim()).filter(Boolean);
                    if (!name||!title||name.length>100||title.length>100||!items.length||items.length>40||items.some(value=>value.length>200)) throw new Error();
                    // A starter checklist uses the actual upstream template schema.
                    await owner.createTemplate({name,schema:{schemaVersion:2,sections:[{id:randomUUID(),title,items:items.map(label=>({id:randomUUID(),label,type:'rich',ratingOptions:['Inspected','Repair'],tabs:{information:[],limitations:[],defects:[]}}))}]}});
                    return redirect(res,'/?saved=template#templates');
                } catch {return send(res,400,formErrorPage(brand));}
            }
            if (req.method === 'GET' && path === '/api/native/inspections') return json(res,200,(await owner.listStoredInspections()).map(summary));
            if (req.method === 'POST' && path === '/api/native/templates') {
                const data=await input(req);
                if (Object.keys(data).some(key=>!['name','schema'].includes(key))) throw new RequestError(400);
                try { const template=await owner.createTemplate(data); return json(res,201,{id:template.id,name:template.name}); }
                catch {throw new RequestError(400);}
            }
            if (req.method === 'POST' && (path === '/inspections' || path === '/api/native/inspections')) {
                const data=inspectInput(await input(req));
                // Calendar date only in the preview form; no appointment time is reserved.
                if (path === '/inspections' && typeof data.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.date)) data.date += 'T12:00:00Z';
                try {
                    const result=await owner.createInspection(data);
                    return path === '/inspections' ? redirect(res,'/?saved=inspection') : json(res,201,summary(result));
                } catch {if(path==='/inspections') return send(res,400,formErrorPage(brand)); throw new RequestError(400);}
            }
            return json(res,404,{error:'Not found'});
        } catch(error) {
            if (res.headersSent) {res.destroy(); return;}
            req.resume();
            const status=error instanceof RequestError?error.status:500;
            return json(res,status,{error:status===500?'Request failed':'Invalid request'});
        }
    });
    server.requestTimeout=15000;
    server.headersTimeout=10000;
    server.keepAliveTimeout=5000;
    return server;
}
