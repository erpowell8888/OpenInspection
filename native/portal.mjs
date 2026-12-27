import {randomBytes,createHash} from 'node:crypto';
import {reportData} from './report-view.mjs';
import {escape as e,page} from './workspace.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const version=m=>hash(JSON.stringify(m));
export function portalStore(sql,tenant,gate,ready){
    sql.exec(`CREATE TABLE IF NOT EXISTS native_client_releases(
      tenant TEXT NOT NULL, job TEXT NOT NULL, code_hash TEXT UNIQUE NOT NULL,
      expires INTEGER NOT NULL, snapshot TEXT NOT NULL, approved_by TEXT NOT NULL,
      PRIMARY KEY(tenant,job))`);
    function query(q,...params){
        const stmt=sql.prepare(q);
        try{return stmt.columns().length?stmt.get(...params):stmt.run(...params);}
        finally{stmt.close();}
    }
    function active(id){
        return query("SELECT i.status FROM inspections i JOIN tenants t ON t.id=i.tenant_id WHERE i.tenant_id=? AND i.id=? AND t.status='active' AND i.status!='cancelled' AND i.report_status='in_progress'",tenant,id);
    }
    function revoke(id){query('DELETE FROM native_client_releases WHERE tenant=? AND job=?',tenant,id);}
    function controls(model,now,mail=false){
        const id=model.inspection.id;
        const row=query('SELECT expires FROM native_client_releases WHERE tenant=? AND job=?',tenant,id);
        const action='/inspections/'+encodeURIComponent(id)+'/release';
        return '<details class="panel release"><summary>Customer access</summary>'+
          (row&&row.expires>now?'<p>Code expires '+e(new Date(row.expires).toUTCString())+'.</p><form method="post" action="'+action+'"><button class="secondary" name="action" value="revoke">Revoke access</button></form>':'<p>No active code.</p>')+
          '<p>Release a fixed copy of this report, including client names, notes and photos. Anyone with the code can open it for seven days. A new code replaces the old one.</p><form method="post" action="'+action+'"><input type="hidden" name="version" value="'+version(model)+'"><label><input type="checkbox" name="approved" value="yes" required> I reviewed and approve this copy for the client.</label>'+(mail?'<fieldset><legend>Optional client email</legend><label><input type="checkbox" name="notify" value="yes"> Email the access code when I release this report</label><label>Client email<input type="email" name="recipient" maxlength="254" autocomplete="off"></label><label>Confirm client email<input type="email" name="confirmRecipient" maxlength="254" autocomplete="off"></label></fieldset>':'')+'<button class="primary" name="action" value="release">Release client copy</button></form></details>';
    }
    async function release(model,input,owner,now,photoStore,authorize){
        const id=model.inspection.id;
        if(input.approved!=='yes'||input.version!==version(model))return {error:'Review the latest saved report before releasing it.'};
        const d=reportData(model,{photosEnabled:!!photoStore});
        if(model.locked||!active(id)||d.missingScope||!d.supported.length||d.rated!==d.supported.length)return {error:'Complete all ratings in an editable, supported inspection first.'};
        if(await gate(id))return {error:'A required agreement or payment is outstanding.'};
        if(!(await ready(id)).ready)return {error:'Complete the required defect fields before release.'};
        // Only store client-facing data. Never include editor state, template or excluded comments.
        const {propertyAddress,date,sqft,yearBuilt}=model.inspection;
        const snapshot={inspection:{propertyAddress,date,sqft,yearBuilt},clients:model.clients,categories:model.categories,
          sections:model.sections.map(({title,items})=>({title,items:items.map(i=>({
            type:i.type,label:i.label,description:i.description,notes:i.notes,rating:i.rating,levels:i.levels,
            comments:i.comments.filter(c=>c.included),custom:i.custom.filter(c=>c?.included===true).map(({included,title,category,comment,location})=>({included,title,category,comment,location})),photos:i.photos
          }))}))};
        const json=JSON.stringify(snapshot);
        if(Buffer.byteLength(json)>1048576)return {error:'Report exceeds the release size limit.'};
        try{
            const {renderDraft}=await import('./report-pdf.mjs');
            await renderDraft('Inspection',snapshot,id=>photoStore.read('native-photo/'+id+'.jpg'),true);
        }catch{return {error:'Check the draft PDF and photos before release.'};}
        if(!await authorize()||!active(id)||await gate(id))return {error:'Access changed. Reload the inspection.'};
        const code=randomBytes(18).toString('base64url');
        query('INSERT OR REPLACE INTO native_client_releases VALUES(?,?,?,?,?,?)',tenant,id,hash(code),now+604800000,json,owner);
        return {code};
    }
    async function open(code,now){
        if(!/^[A-Za-z0-9_-]{24}$/.test(code))return null;
        const key=hash(code);
        const row=query('SELECT job FROM native_client_releases WHERE tenant=? AND code_hash=? AND expires>?',tenant,key,now);
        if(!row||!active(row.job)||await gate(row.job))return null;
        const copy=query('SELECT snapshot FROM native_client_releases WHERE tenant=? AND code_hash=? AND expires>?',tenant,key,now);
        return copy?JSON.parse(copy.snapshot):null;
    }
    return {controls,revoke,release,open};
}
export function portalPage(brand,error=false){
    return page(brand,'Client report','<div class="login-wrap"><section class="panel login"><h1>Open your report</h1>'+(error?'<p class="notice error">Report unavailable. Check the code or contact your inspector.</p>':'')+'<form method="post" action="/portal"><label>Access code<input name="code" required maxlength="24" autocomplete="off" autocapitalize="none" spellcheck="false"></label><button class="primary full">View report</button></form></section></div>',{client:true});
}
export function releasePage(brand,id,origin,result){
    return page(brand,'Customer access','<div class="workspace"><section class="panel"><h1>Customer access</h1>'+(result.code?'<p>'+e(result.notice||'Copy this code now. Share it privately with the intended client.')+'</p><label>Portal address<input readonly value="'+e(origin)+'/portal"></label><label>Access code<input readonly value="'+e(result.code)+'"></label>':'<p>'+e(result.error||'Access revoked.')+'</p>')+'<a class="secondary" href="/inspections/'+e(id)+'/report">Return to report</a></section></div>',{signedIn:true});
}
