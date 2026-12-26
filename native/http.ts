// Native single-workspace HTTP transport. The Worker routes are not mounted here.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { openNativeEngine } from './engine';

type Engine = ReturnType<typeof openNativeEngine>;
type Owner = Awaited<ReturnType<Engine['authenticateOwner']>>;
type Session = { owner: Owner; expires: number };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const lifespan = 8 * 60 * 60 * 1000;
const bodyLimit = 128 * 1024;
const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;', "'":'&#39;'}[ch]!));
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
function page(title: string, body: string) {
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+escape(title)+'</title><link rel="stylesheet" href="/native.css"></head><body><main>'+body+'</main></body></html>';
}
const css = 'body{font:16px system-ui,sans-serif;background:#f4f6f8;color:#182638;margin:0}main{max-width:760px;margin:48px auto;padding:24px;background:white;border:1px solid #d9e0e7;border-radius:12px}label{display:block;margin:16px 0}input,select,button{font:inherit;padding:10px;box-sizing:border-box}input,select{display:block;width:100%;border:1px solid #8494a6;border-radius:5px}button{background:#17445a;color:white;border:0;border-radius:5px;cursor:pointer}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:10px;border-bottom:1px solid #d9e0e7}header{display:flex;align-items:center;justify-content:space-between;gap:16px}section{margin-top:30px}@media(max-width:800px){main{margin:12px}}';
const loginPage = (failed = false) => page('Owner sign in','<h1>Inspection workspace</h1>'+(failed?'<p role="alert">Sign-in failed. Check your credentials or try again later.</p>':'')+'<form method="post" action="/login"><label>Email<input name="email" type="email" autocomplete="username" required maxlength="254"></label><label>Password<input name="password" type="password" autocomplete="current-password" required maxlength="1024"></label><button>Sign in</button></form>');
function inspectInput(data: Record<string, unknown>) {
    // Allow only the fields exposed by this limited owner workflow; do not let
    // callers supply tenant, status, payment data, or arbitrary assignment.
    const allowed = ['id','propertyAddress','clientName','clientEmail','templateId','date'];
    if (Object.keys(data).some(key => !allowed.includes(key))) throw new RequestError(400);
    return Object.fromEntries(Object.entries(data).filter(([key,value]) => key !== 'clientEmail' || value !== ''));
}
const summary = (row: { id: string; propertyAddress: string; date: string; status: string }) =>
    ({ id: row.id, propertyAddress: row.propertyAddress, date: row.date, status: row.status });

export function createNativeServer(engine: Engine, origin: string, options: { now?: () => number } = {}) {
    const url = new URL(origin);
    if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) {
        throw new Error('Set an exact HTTPS origin or an HTTP loopback origin');
    }
    const secure = url.protocol === 'https:';
    const cookieName = secure ? '__Host-oi_native' : 'oi_native_local';
    const now = options.now ?? Date.now;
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
        res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
        if (secure) res.setHeader('Strict-Transport-Security','max-age=31536000');
        try {
            const path = req.url;
            if (req.headers.host !== url.host) throw new RequestError(400);
            if (req.method !== 'GET' && req.method !== 'POST') throw new RequestError(405);
            if (req.method === 'POST' && req.headers.origin !== origin) throw new RequestError(403);
            if (req.method === 'GET' && path === '/healthz') return json(res,200,{status:'ok'});
            if (req.method === 'GET' && path === '/native.css') return send(res,200,css,'text/css; charset=utf-8');
            if (req.method === 'GET' && path === '/login') return send(res,200,loginPage());
            if (req.method === 'POST' && path === '/login') {
                // Bounded global throttle is intentional for this single-owner
                // process; does not trust spoofable proxy identity headers.
                const time = now();
                if (time-loginWindow >= 60000) {loginWindow=time; attempts=0;}
                if (++attempts > 8) {res.setHeader('Retry-After','60'); return send(res,429,loginPage(true));}
                const data = await input(req);
                if (typeof data.email !== 'string' || typeof data.password !== 'string' || data.email.length > 254 || data.password.length > 1024) throw new RequestError(400);
                let owner: Owner;
                try {
                    owner = await engine.authenticateOwner(data.email.trim().toLowerCase(),data.password);
                    if (!(await owner.isBrowserSessionCurrent())) throw new Error();
                } catch { return send(res,401,loginPage(true)); }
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
                if (req.method === 'GET' && path === '/') return redirect(res,'/login');
                return json(res,401,{error:'Sign in required'});
            }
            if (req.method === 'POST' && path === '/logout') {
                sessions.delete(cookie(req)); setCookie(res,'',0); return redirect(res,'/login');
            }
            const owner = current.owner;
            if (req.method === 'GET' && path === '/') {
                const [inspections,templates] = await Promise.all([owner.listStoredInspections(),owner.listTemplates()]);
                const rows=inspections.map(row=>'<tr><td>'+escape(row.propertyAddress)+'</td><td>'+escape(row.date)+'</td><td>'+escape(row.status)+'</td></tr>').join('');
                const choices=templates.map(row=>'<option value="'+escape(row.id)+'">'+escape(row.name)+'</option>').join('');
                const form=choices?'<form action="/inspections" method="post"><input type="hidden" name="id" value="'+randomUUID()+'"><label>Property address<input name="propertyAddress" minlength="5" required></label><label>Client name<input name="clientName" required></label><label>Client email (optional)<input name="clientEmail" type="email"></label><label>Inspection date (no time slot reserved)<input name="date" type="date" required></label><label>Template<select name="templateId" required>'+choices+'</select></label><button>Create inspection</button></form>':'<p>No inspection templates yet. Import or configure a template before creating an inspection.</p>';
                return send(res,200,page('Inspection workspace','<header><h1>Inspections</h1><form method="post" action="/logout"><button>Sign out</button></form></header><section><h2>New inspection</h2>'+form+'</section><section><h2>Saved inspections</h2>'+(rows?'<table><thead><tr><th>Property</th><th>Date</th><th>Status</th></tr></thead><tbody>'+rows+'</tbody></table>':'<p>No inspections yet.</p>')+'</section>'));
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
                    return path === '/inspections' ? redirect(res,'/') : json(res,201,summary(result));
                } catch {throw new RequestError(400);}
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
