'use strict';
const el=id=>document.getElementById(id);
const tell=s=>el('message').textContent=s;
const id=location.hash.slice(1),api='/api/native/field/'+id;
const encoder=new TextEncoder(),decoder=new TextDecoder();
const random=n=>crypto.getRandomValues(new Uint8Array(n));
let db,key,salt,job,revision=0,index=0,busy=false,dirty=false,remote=null;
const fields=['rating','notes','defectTitle','defectComment','defectCategory','defectLocation'];
const current=()=>job.items[index];
const pending=i=>!!i.draft||!!i.queue?.length;
function transaction(write,fn){
    return new Promise((resolve,reject)=>{
        const tx=db.transaction('jobs',write?'readwrite':'readonly'),table=tx.objectStore('jobs');
        const request=fn(table,tx);
        tx.oncomplete=()=>resolve(request?.result);
        tx.onabort=()=>reject(Error('Local save failed. Storage may be full or the checklist changed in another tab. Keep this page open.'));
    });
}
const read=k=>transaction(false,t=>t.get(k));
async function seal(bytes,name){
    const iv=random(12);
    return {iv,bytes:await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(name)},key,bytes)};
}
async function unseal(value,name){
    return crypto.subtle.decrypt({name:'AES-GCM',iv:value.iv,additionalData:encoder.encode(name)},key,value.bytes);
}
async function commit(next,add,remove){
    const value=next?{salt,revision:revision+1,...await seal(encoder.encode(JSON.stringify(next)),id)}:null;
    await transaction(true,(t,tx)=>{
        const r=t.get(id);
        r.onsuccess=()=>{
            if((r.result?.revision??0)!==revision){tx.abort();return;}
            if(value)t.put(value,id);else t.delete(id);
            if(add)t.put(add.data,add.name);
            for(const name of remove||[])t.delete(name);
        };
    });
    job=next;revision++;
}
async function request(options={}){
    const res=await fetch(api,{cache:'no-store',...options,signal:AbortSignal.timeout(45000)});
    if(!res.ok){
        const data=await res.json().catch(()=>({}));
        const message=res.status===401?'Sign in again in the owner tab, then sync.':data.error||'Unable to sync.';
        throw Object.assign(Error(message),{status:res.status});
    }
    return res.json();
}
async function prepare(){
    if(!/^[A-Za-z0-9_-]{1,64}$/.test(id))throw Error('Open Offline checklist from a saved inspection first.');
    if(!navigator.serviceWorker||!crypto.subtle||!window.indexedDB)throw Error('Use a secure browser with offline storage enabled.');
    if(!navigator.serviceWorker.controller)await navigator.serviceWorker.register('/field/worker.js',{scope:'/field/'});
    await navigator.serviceWorker.ready;
    db=await new Promise((resolve,reject)=>{
        const r=indexedDB.open('homeguard-field-v1',1);
        r.onupgradeneeded=()=>r.result.createObjectStore('jobs');
        r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
    });
    const stored=await read(id);
    el('setup').hidden=false;
    el('open').textContent=stored?'Unlock':'Prepare offline copy';
    tell(stored?'Saved checklist found on this device.':'Prepare this device while online.');
    el('help').textContent=stored?'Enter the passphrase you used when saving this checklist.':'Choose a separate passphrase of at least 12 characters. Bookmark this exact page. Losing the passphrase or clearing browser data loses unsynced work.';
}
function display(){
    const i=current(),draft=i.draft||i;
    el('address').textContent=job.address;
    el('item').replaceChildren(...job.items.map((v,n)=>new Option((pending(v)?'• ':'')+v.group+' / '+v.label,String(n))));
    el('item').value=String(index);
    el('rating').replaceChildren(new Option('Not rated',''),...i.levels.map(l=>new Option(l.label,l.id)));
    if(draft.rating&&!i.levels.some(l=>l.id===draft.rating))el('rating').add(new Option(draft.rating,draft.rating));
    for(const name of fields)el(name).value=draft[name]??(name==='defectCategory'?'recommendation':'');
    el('comments').replaceChildren();
    i.comments.forEach((c,n)=>{
        const label=document.createElement('label'),select=document.createElement('select');
        label.textContent=c.title+' — '+c.comment;
        select.id='c_'+n;
        select.add(new Option(c.included?'Keep included':'Keep excluded','keep'));
        select.add(new Option('Include','include'));select.add(new Option('Exclude','exclude'));
        select.value=draft[select.id]||'keep';label.append(select);el('comments').append(label);
    });
    el('camera').hidden=!job.photosEnabled;
    el('photo').value='';el('caption').value='';
    el('attachments').textContent=[...i.custom,...i.photos.map(p=>p.caption||'Saved photo'),...(i.queue||[]).map(p=>'Queued photo — '+(p.caption||'No caption'))].join(' · ');
    for(const p of i.queue||[]){
        const button=document.createElement('button');
        button.textContent='Remove queued photo '+(p.caption||String(i.queue.indexOf(p)+1));
        button.onclick=()=>run(async()=>{
            if(dirty)throw Error('Save unfinished notes before removing a photo.');
            if(!confirm('Remove this unsynced photo from the device?'))return;
            const next=structuredClone(job);
            next.items[index].queue=next.items[index].queue.filter(v=>v.name!==p.name);
            await commit(next,null,[p.name]);display();tell('Queued photo removed.');
        });
        el('attachments').append(button);
    }
    el('count').textContent=job.items.filter(pending).length+' items waiting to sync · '+job.items.length+' editable items';
    el('conflict').hidden=!remote;
    if(remote)el('remote').textContent=[remote.rating,remote.notes,...remote.custom,...remote.comments.filter(c=>c.included).map(c=>c.title),...remote.photos.map(p=>p.caption)].join('\n');
    dirty=false;
}
async function run(fn){
    if(busy)return;
    busy=true;el('edit').disabled=true;
    for(const b of document.querySelectorAll('button'))b.disabled=true;
    try{await fn();}catch(e){tell(e.name==='OperationError'?'Could not unlock this device copy. Check the passphrase.':e.name==='TypeError'||e.name==='TimeoutError'?'Connection interrupted. Keep your device copy and retry sync.':e.message);}
    finally{busy=false;el('edit').disabled=false;for(const b of document.querySelectorAll('button'))b.disabled=false;}
}
el('open').onclick=()=>run(async()=>{
    const pass=el('pass').value;el('pass').value='';
    if(pass.length<12)throw Error('Use at least 12 characters.');
    const stored=await read(id);
    salt=stored?.salt||random(16);
    const material=await crypto.subtle.importKey('raw',encoder.encode(pass),'PBKDF2',false,['deriveKey']);
    key=await crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',iterations:600000,salt},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    if(stored){job=JSON.parse(decoder.decode(await unseal(stored,id)));revision=stored.revision;}
    else{
        const data=await request();
        if(!data.items.length)throw Error('No editable checklist items.');
        await commit(data);
    }
    el('setup').hidden=true;el('work').hidden=false;display();
    tell('Ready offline. Use Save on device before switching items. Bookmark this page.');
    if(navigator.onLine&&job.items.some(pending))await sync();
});
el('edit').oninput=e=>{if(e.target!==el('item')){dirty=true;tell('Unsaved changes. Tap Save on device.');}};
el('item').onchange=()=>{
    if(dirty){el('item').value=String(index);tell('Save on device before switching.');return;}
    index=Number(el('item').value);remote=null;display();tell('Showing your saved device copy.');
};
el('save').onclick=()=>run(async()=>{
    const next=structuredClone(job),i=next.items[index];
    const draft=Object.fromEntries(fields.map(k=>[k,el(k).value]));
    i.comments.forEach((c,n)=>draft['c_'+n]=el('c_'+n).value);
    if((draft.defectTitle.trim()||draft.defectComment.trim()||draft.defectLocation.trim())&&(!draft.defectTitle.trim()||!draft.defectComment.trim()))throw Error('Enter a defect title and description.');
    i.draft=draft;
    const file=el('photo').files[0];let add;
    if(!file&&el('caption').value)throw Error('Choose a photo for this caption.');
    if(file){
        if(!file.size||file.size>10485760)throw Error('Choose a photo of up to 10 MB.');
        i.queue??=[];
        if(i.queue.length+i.photos.length>=30)throw Error('Maximum 30 photos per item.');
        const name=id+':'+crypto.randomUUID();
        add={name,data:await seal(await file.arrayBuffer(),name)};
        i.queue.push({name,caption:el('caption').value});
    }
    await commit(next,add);display();tell('Saved on this device. Sync before preparing the report.');
    if(navigator.onLine&&!remote)await sync();
});
async function sync(){
    if(dirty)throw Error('Save your changes before syncing.');
    if(!navigator.onLine)throw Error('Offline. Saved items will sync when this page reconnects.');
    tell('Syncing saved items…');
    for(let n=0;n<job.items.length;n++){
        while(pending(job.items[n])){
            const i=job.items[n],base={section:i.section,item:i.id,version:i.version};
            const headers={'X-Field-Owner':job.owner};
            let body,remove=[];
            if(i.draft){headers['Content-Type']='application/json';body=JSON.stringify({...base,...i.draft});}
            else{
                const photo=i.queue[0];
                const bytes=await unseal(await read(photo.name),photo.name);
                body=new FormData();
                for(const [k,v] of Object.entries({...base,caption:photo.caption}))body.set(k,v);
                body.set('photo',new Blob([bytes]),'photo');remove=[photo.name];
            }
            let saved;
            try{saved=await request({method:'POST',headers,body});}
            catch(e){
                if(e.status===409){
                    const live=await request();
                    if(live.owner!==job.owner)throw Error('Sign in with the original owner account.');
                    remote=live.items.find(v=>v.section===i.section&&v.id===i.id);
                    index=n;display();
                    throw Error('Conflict. Device copy retained. Compare with the server below and copy any notes you want to keep before discarding.');
                }
                throw e;
            }
            const next=structuredClone(job);
            next.items[n]={...saved,group:i.group,section:i.section,queue:(i.queue||[]).slice(remove.length)};
            await commit(next,null,remove);remote=null;display();
        }
    }
    tell('All saved changes synced. Check the online report before release.');
}
el('sync').onclick=()=>run(sync);
window.addEventListener('online',()=>{if(job&&!dirty&&!remote&&job.items.some(pending))run(sync);});
window.addEventListener('beforeunload',e=>{if(dirty||busy){e.preventDefault();e.returnValue='';}});
el('discard').onclick=()=>run(async()=>{
    if(!remote||dirty||!confirm('Discard this item’s local edits and queued photos?'))return;
    const next=structuredClone(job);next.items[index]=remote;
    await commit(next,null,(current().queue||[]).map(p=>p.name));remote=null;display();tell('Server copy restored.');
});
el('lock').onclick=()=>{if(!dirty)location.reload();else tell('Save before locking.');};
el('clear').onclick=()=>run(async()=>{
    if(dirty||job.items.some(pending))throw Error('Sync all changes before removing the copy.');
    if(confirm('Remove the encrypted checklist from this device?')){await commit(null);busy=false;location.replace('/');}
});
window.addEventListener('hashchange',()=>location.reload());
prepare().catch(e=>tell('Offline setup failed. Open this page online in a secure browser and retry. '+e.message));
