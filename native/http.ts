// Native single-workspace HTTP transport. The Worker routes are not mounted here.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { openNativeEngine } from './engine';
import { readFileSync } from 'node:fs';
import { loginPage, dashboardPage, formErrorPage } from './workspace.mjs';
import { editorLink, editorPage, editorErrorPage } from './editor-view.mjs';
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
function inspectInput(data: Record<string, unknown>) {
    // Allow only the fields exposed by this limited owner workflow; do not let
    // callers supply tenant, status, payment data, or arbitrary assignment.
    const allowed = ['id','propertyAddress','clientName','clientEmail','templateId','date'];
    if (Object.keys(data).some(key => !allowed.includes(key))) throw new RequestError(400);
    return Object.fromEntries(Object.entries(data).filter(([key,value]) => key !== 'clientEmail' || value !== ''));
}
const summary = (row: { id: string; propertyAddress: string; date: string; status: string }) =>
    ({ id: row.id, propertyAddress: row.propertyAddress, date: row.date, status: row.status });

export function createNativeServer(engine: Engine, origin: string, options: { now?: () => number; brand?: string } = {}) {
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
        res.setHeader('Referrer-Policy','no-referrer');
        res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
        if (secure) res.setHeader('Strict-Transport-Security','max-age=31536000');
        try {
            const raw = req.url ?? '';
            // Only the dashboard supports query parameters. Other paths remain exact.
            const dashboard = raw === '/' || raw.startsWith('/?');
            const editorRoute = /^\/inspections\/([A-Za-z0-9_-]{1,64})\/edit(?:\?([^#]*))?$/.exec(raw);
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
            const current = await session(req);
            if (!current) {
                if (req.method === 'GET' && (path === '/'||editorRoute)) return redirect(res,'/login');
                return json(res,401,{error:'Sign in required'});
            }
            if (req.method === 'POST' && path === '/logout') {
                sessions.delete(cookie(req)); setCookie(res,'',0); return redirect(res,'/login');
            }
            const owner = current.owner;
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
                    return send(res,200,editorPage(brand,editor,{sectionId,itemId,saved:query.get('saved')==='1'}));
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
                return send(res,200,dashboardPage(brand,inspections,templates,{q,status,id:randomUUID(),notice}));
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
