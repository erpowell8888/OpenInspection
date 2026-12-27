import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {escape as e} from './workspace.mjs';

function dateOK(s){
    return /^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
}
function parse(row){
    const d=JSON.parse(row.details), q=JSON.parse(row.quote);
    if(!/^[a-f0-9]{20}$/.test(row.id)||!dateOK(row.date)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(row.time)
       ||!['IA','IL'].includes(d.state)||!/^\d{5}$/.test(d.zip)||!['address','city','name','phone','email','service'].every(k=>typeof d[k]==='string'&&d[k].trim())
       ||!['Realtor','Buyer / homeowner'].includes(d.role)||!Number.isInteger(d.sqft)||d.sqft<1||!Number.isInteger(d.year)
       ||!Array.isArray(q.lines)||!q.lines.every(l=>typeof l.label==='string'&&(l.fee===null||Number.isFinite(l.fee)))
       ||!(q.total===null||Number.isFinite(q.total)))throw Error('Invalid booking');
    const address=d.address+', '+d.city+', '+d.state+' '+d.zip;
    return {date:row.date,time:row.time,address,details:d,quote:q};
}

export function schedulerBridge(sql,tenant,create,portal){
    let running,summary='';
    function stmt(q,...args){
        const s=sql.prepare(q);
        try{return s.columns().length?s.get(...args):s.run(...args);}finally{s.close();}
    }
    sql.exec('CREATE TABLE IF NOT EXISTS native_booking_links(tenant TEXT NOT NULL, booking TEXT NOT NULL, job TEXT NOT NULL UNIQUE, state TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(tenant,booking))');
    const lookup=id=>stmt('SELECT * FROM native_booking_links WHERE tenant=? AND booking=?',tenant,id);
    async function scan({path,from,templates}){
        if(!isAbsolute(path)||!dateOK(from)||!templates||typeof templates!=='object'||Array.isArray(templates))throw Error('Invalid scheduler configuration');
        const source=new DatabaseSync(path,{readOnly:true});
        let failed=0,created=0,cancelled=0;
        try{
            source.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF;');
            const rows=source.prepare("SELECT id,date,time,status FROM bookings WHERE status IN ('Confirmed','Cancelled') ORDER BY date,id").all();
            const read=source.prepare('SELECT * FROM bookings WHERE id=?');
            for(const row of rows){
                try{
                    const link=lookup(row.id);
                    if(row.status==='Cancelled'){
                        if(!link||link.state==='cancelled')continue;
                        sql.exec('BEGIN IMMEDIATE');
                        try{
                            stmt("UPDATE inspections SET status='cancelled' WHERE tenant_id=? AND id=? AND status IN ('requested','confirmed','scheduled')",tenant,link.job);
                            portal.revoke(link.job);
                            stmt("UPDATE native_booking_links SET state='cancelled' WHERE tenant=? AND booking=?",tenant,row.id);
                            sql.exec('COMMIT');cancelled++;
                        }catch(err){sql.exec('ROLLBACK');throw err;}
                        continue;
                    }
                    if(link&&link.state!=='pending'||!link&&row.date<from)continue;
                    const current=read.get(row.id);
                    if(current?.status!=='Confirmed')continue;
                    const data=link?JSON.parse(link.data):parse(current);
                    const d=data.details;
                    if(!link){
                        data.templateId=Object.hasOwn(templates,d.service)?templates[d.service]:templates['*'];
                        if(typeof data.templateId!=='string'||!stmt('SELECT id FROM templates WHERE tenant_id=? AND id=?',tenant,data.templateId))throw Error('Checklist unavailable');
                        stmt("INSERT INTO native_booking_links VALUES(?,?,?,'pending',?)",tenant,row.id,randomUUID(),JSON.stringify(data));
                    }
                    const job=lookup(row.id).job;
                    await create(job,data);
                    sql.exec('BEGIN IMMEDIATE');
                    try{
                        const changed=stmt("UPDATE inspections SET status='confirmed',sqft=?,year_built=? WHERE tenant_id=? AND id=? AND status='requested' AND deleted_at IS NULL",d.sqft,d.year,tenant,job);
                        if(changed.changes!==1)throw Error('Inspection needs review');
                        stmt("UPDATE native_booking_links SET state='confirmed' WHERE tenant=? AND booking=?",tenant,row.id);
                        sql.exec('COMMIT');created++;
                    }catch(err){sql.exec('ROLLBACK');throw err;}
                }catch{failed++;}
            }
            summary=failed?failed+' scheduler booking(s) need attention. Check service mappings and booking details. Automatic retry enabled.':'';
            return {created,cancelled,failed};
        }finally{source.close();}
    }
    function sync(config){
        if(!running)running=scan(config).catch(err=>{summary='Scheduler connection unavailable. Check the database path and configuration.';throw err;}).finally(()=>{running=undefined;});
        return running;
    }
    function card(id){
        const row=stmt('SELECT data,state FROM native_booking_links WHERE tenant=? AND job=?',tenant,id);
        if(!row)return '';
        const {date,time,details:d,quote:q}=JSON.parse(row.data);
        const money=n=>n===null?'Custom quote':new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(n);
        const field=(name,value)=>value?'<p><strong>'+e(name)+'</strong> '+e(value)+'</p>':'';
        return '<details class="panel booking"><summary>Appointment · '+e(date)+' at '+e(time)+' CT · '+e(row.state)+'</summary>'+
          field(d.role,d.name)+field('Phone',d.phone)+field('Email',d.email)+field('Agent',d.agentName)+field('Agent email',d.agentEmail)+field('Property',d.sqft+' sq ft · Built '+d.year)+field('Booking notes',d.notes)+
          '<ul>'+q.lines.map(l=>'<li>'+e(l.label)+' · '+e(money(l.fee))+'</li>').join('')+'</ul>'+field('Quoted total',money(q.total))+'</details>';
    }
    return {sync,card,notice:()=>summary,wait:()=>running};
}
