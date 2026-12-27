// Native single-owner field editing, reusing the canonical snapshot and result writer.
import { createHash } from 'node:crypto';
import { photoKeyPattern } from './photos';
import type { MediaEntry } from '@core/field-ui/shared/inspection-item-state';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { DrizzleDB } from '../server/lib/db/scoped';
import * as schema from '../server/lib/db/schema';
import { resolveAddressedResultsRow } from '../server/lib/inspection/addressed-report';
import { isReportContentLocked } from '../server/lib/inspection/report-lock';
import { parseResultData } from '../server/lib/inspection/results-data';
import { TemplateSchemaV2Schema } from '../server/lib/validations/template.schema';
import { DEFAULT_FIVE_RATING_LEVELS } from '../server/lib/report-utils';
import { REPORT_STATUS } from '../server/lib/status/report-status';
import { resolveItemLevels, type EditorRatingLevel } from '@core/field-ui/shared/rating-levels';
import { ratingIsGood, resolveCannedIncluded } from '@core/field-ui/shared/default-inclusion';
import { findingKey, DEFAULT_UNIT } from '@core/field-ui/shared/finding-key';
import { makeCustomDefect, appendCustomDefect, BUILT_IN_DEFECT_CATEGORIES } from '@core/field-ui/shared/custom-defects';
import { InspectionResultsService } from '../server/services/inspection/inspection-results.service';

const tabs=['information','limitations','defects'] as const;
type Entry=Record<string,unknown>;
type TabState={cannedId:string;included?:boolean;comment?:string;[key:string]:unknown};
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function object(value:unknown):Entry {
    return value && typeof value==='object' && !Array.isArray(value)?value as Entry:{};
}
export class EditorError extends Error {
    constructor(readonly status:number, message:string){super(message);}
}
export function createFindingEditor(db:DrizzleDB,binding:D1Database,tenantId:string) {
    const writer=new InspectionResultsService(binding);
    // This single-process preview serializes all read/modify/write operations.
    // A stale form also has an item-specific version check, so tabs cannot
    // silently overwrite each other's work. No concurrent Worker or DO writer.
    let queue:Promise<unknown>=Promise.resolve();
    async function load(id:string) {
        const inspection=await db.select({id:schema.inspections.id,propertyAddress:schema.inspections.propertyAddress,date:schema.inspections.date,
            status:schema.inspections.status,reportStatus:schema.inspections.reportStatus,yearBuilt:schema.inspections.yearBuilt,sqft:schema.inspections.sqft,templateSnapshot:schema.inspections.templateSnapshot})
            .from(schema.inspections).where(and(eq(schema.inspections.id,id),eq(schema.inspections.tenantId,tenantId))).get();
        if(!inspection) throw new EditorError(404,'Inspection not found');
        const {report,row}=await resolveAddressedResultsRow(db,tenantId,id);
        if(!report||!row||row.reportId!==report.id) throw new EditorError(409,'The primary report is not ready for editing');
        const reportState=await db.select({status:schema.reports.status,publishedAt:schema.reports.publishedAt}).from(schema.reports)
            .where(and(eq(schema.reports.id,report.id),eq(schema.reports.tenantId,tenantId))).get();
        const collab=await db.select({id:schema.inspectionResults.id}).from(schema.inspectionResults)
            .where(and(eq(schema.inspectionResults.id,row.id),eq(schema.inspectionResults.tenantId,tenantId),isNotNull(schema.inspectionResults.ydocState))).get();
        const locked=inspection.status==='cancelled'||!!collab||!reportState||!!reportState.publishedAt||inspection.reportStatus!==REPORT_STATUS.IN_PROGRESS
            ||reportState.status!==REPORT_STATUS.IN_PROGRESS||await isReportContentLocked(db,tenantId,id,report.id);
        const raw=typeof inspection.templateSnapshot==='string'?JSON.parse(inspection.templateSnapshot):inspection.templateSnapshot;
        const parsed=TemplateSchemaV2Schema.safeParse(raw);
        if(!parsed.success) throw new EditorError(409,'This template format requires the full inspection editor');
        const snapshot=parsed.data;
        const data=parseResultData<Record<string,unknown>>(row.data);
        const frozen=object(row.ratingSystemSnapshot).levels;
        const standard=(Array.isArray(frozen)&&frozen.length?frozen:snapshot.ratingSystem?.levels?.length?snapshot.ratingSystem.levels:DEFAULT_FIVE_RATING_LEVELS) as EditorRatingLevel[];
        const seen=new Set<string>();
        const sections=snapshot.sections.map(section=>({id:section.id,title:section.title,items:section.items.map(item=>{
            const key=findingKey(DEFAULT_UNIT,section.id,item.id);
            if(seen.has(key)||section.id.includes(':')||item.id.includes(':')) throw new EditorError(409,'Template contains ambiguous item identifiers');
            seen.add(key);
            const current=object(data[key]);
            const legacy=Object.hasOwn(data,item.id);
            const levels=resolveItemLevels(standard,item);
            const rating=typeof current.rating==='string'?current.rating:'';
            const good=ratingIsGood(levels,rating);
            const held=object(current.tabs);
            const comments=tabs.flatMap(tab=>{
                const states=Array.isArray(held[tab])?held[tab] as TabState[]:[];
                return (item.tabs?.[tab]??[]).map(c=>{
                    const state=states.find(s=>s.cannedId===c.id);
                    return {tab,id:c.id,title:c.title,comment:typeof state?.comment==='string'?state.comment:c.comment,included:resolveCannedIncluded(c,state?.included,good),
                        category:tab==='defects'?(typeof state?.category==='string'?state.category:'category' in c?c.category:''):'',
                        location:tab==='defects'?(typeof state?.location==='string'?state.location:'location' in c?c.location:''):'',
                        extraMedia:tab==='defects'&&((Array.isArray(state?.photos)&&state.photos.length>0)||('photos' in c&&Array.isArray(c.photos)&&c.photos.length>0))};
                });
            });
            const custom=object(current.customComments).defects;
            const photoEntries=Array.isArray(current.photos)?current.photos as MediaEntry[]:[];
            const photos=photoEntries.flatMap(p=>{const match=typeof p?.key==='string'?photoKeyPattern.exec(p.key):null;return match&&p.mediaType!=='video'?[{id:match[1]!,caption:typeof p.caption==='string'?p.caption:''}]:[];});
            return {id:item.id,key,label:item.label,type:item.type,description:item.description,rating,notes:typeof current.notes==='string'?current.notes:'',
                levels:levels.map(l=>({id:l.id,label:l.label??l.id})),comments,
                custom:Array.isArray(custom)?custom:[],photos,legacy,unsupportedMedia:photoEntries.length!==photos.length||photoEntries.some(p=>p?.annotatedKey||p?.croppedKey),editable:!locked&&!legacy&&item.type==='rich',
                version:hash([report.id,snapshot,item.id,current]),current};
        })}));
        return {inspection,report,locked,sections,unmappedResults:Object.keys(data).filter(k=>!seen.has(k)&&(!k.startsWith('_')||k.includes(':'))).length,collaborative:!!collab};
    }
    function save(id:string,input:Entry,userId:string,authorize:()=>Promise<boolean>) {
        const pending=queue.then(async()=>{
            if(!await authorize()) throw new EditorError(401,'Sign in required');
            const editor=await load(id);
            const section=editor.sections.find(s=>s.id===input.section);
            const item=section?.items.find(i=>i.id===input.item);
            if(!item) throw new EditorError(404,'Checklist item not found');
            if(!item.editable) throw new EditorError(409,'This item is read-only in the native editor');
            if(input.version!==item.version) throw new EditorError(409,'This item changed after you opened it. Copy any unsaved notes, reload, and try again.');
            if(typeof input.rating!=='string'||(input.rating!==''&&!item.levels.some(l=>l.id===input.rating)&&input.rating!==item.rating)
                ||typeof input.notes!=='string'||input.notes.length>16000) throw new EditorError(400,'Check the rating and notes');
            const allowed=new Set(['section','item','version','rating','notes','defectTitle','defectComment','defectCategory','defectLocation']);
            const states=object(item.current.tabs);
            item.comments.forEach((comment,index)=>{
                const name='c_'+index;
                allowed.add(name);
                const choice=input[name]??'keep';
                if(!['keep','include','exclude'].includes(String(choice))) throw new EditorError(400,'Invalid reusable comment choice');
                if(choice==='keep') return;
                const old=Array.isArray(states[comment.tab])?states[comment.tab] as TabState[]:[];
                const held=old.find(s=>s.cannedId===comment.id);
                states[comment.tab]=[...old.filter(s=>s.cannedId!==comment.id),{...held,cannedId:comment.id,included:choice==='include'}];
            });
            if(Object.keys(input).some(key=>!allowed.has(key))) throw new EditorError(400,'Unsupported finding field');
            let next:Entry={...item.current,rating:input.rating||null,notes:input.notes,tabs:states,_lastWriter:userId,_lastWriteAt:Math.floor(Date.now()/1000)};
            const title=input.defectTitle??'', comment=input.defectComment??'', location=input.defectLocation??'', category=input.defectCategory??'recommendation';
            if(typeof title!=='string'||typeof comment!=='string'||typeof location!=='string'||title.length>200||comment.length>8000||location.length>300
                ||!BUILT_IN_DEFECT_CATEGORIES.includes(category as typeof BUILT_IN_DEFECT_CATEGORIES[number])) throw new EditorError(400,'Check the custom defect fields');
            if(title.trim()||comment.trim()||location.trim()) {
                if(!title.trim()||!comment.trim()) throw new EditorError(400,'A custom defect requires a title and description');
                const defect=makeCustomDefect({title,comment,location,category:String(category)});
                if(defect) next=appendCustomDefect(next,defect);
            }
            // Original OpenInspection result writer merges into the primary report,
            // sanitizes defect state and preserves other item entries.
            await writer.updateResults(id,tenantId,{[item.key]:next});
            return (await load(id)).sections.find(s=>s.id===section!.id)?.items.find(i=>i.id===item.id);
        });
        queue=pending.catch(()=>{});
        return pending;
    }
    function changePhoto(id:string,input:Entry,userId:string,authorize:()=>Promise<boolean>,write?:()=>Promise<string>) {
        const pending=queue.then(async()=>{
            if(!await authorize())throw new EditorError(401,'Sign in required');
            const editor=await load(id);
            const section=editor.sections.find(s=>s.id===input.section);
            const item=section?.items.find(i=>i.id===input.item);
            if(!item)throw new EditorError(404,'Checklist item not found');
            if(!item.editable)throw new EditorError(409,'This item is read-only');
            if(item.version!==input.version)throw new EditorError(409,'This finding changed. Reload it before changing photos.');
            const caption=input.caption??'';
            if(typeof caption!=='string'||caption.length>200)throw new EditorError(400,'Caption must be at most 200 characters');
            const photos=Array.isArray(item.current.photos)?[...item.current.photos] as MediaEntry[]:[];
            if(write) {
                if(photos.length>=30)throw new EditorError(409,'This finding already has 30 photos');
                const key=await write();
                if(!photoKeyPattern.test(key))throw new EditorError(500,'Invalid storage response');
                photos.push({key,mediaType:'photo',caption:caption.trim()});
            } else {
                if(typeof input.photoId!=='string'||!['caption','remove'].includes(String(input.operation)))throw new EditorError(400,'Invalid photo action');
                const key='native-photo/'+input.photoId+'.jpg';
                const index=photos.findIndex(p=>p.key===key&&p.mediaType!=='video'&&photoKeyPattern.test(key));
                if(index<0)throw new EditorError(404,'Photo not found');
                if(input.operation==='remove')photos.splice(index,1);
                else photos[index]={...photos[index],caption:caption.trim()};
            }
            // Keep all other finding fields and original media keys. If the
            // database write fails, the new unreferenced file is private; do
            // not delete it on an ambiguous write outcome.
            await writer.updateResults(id,tenantId,{[item.key]:{...item.current,photos,_lastWriter:userId,_lastWriteAt:Math.floor(Date.now()/1000)}});
            return (await load(id)).sections.find(s=>s.id===section!.id)?.items.find(i=>i.id===item.id);
        });
        queue=pending.catch(()=>{});
        return pending;
    }
    async function findPhoto(id:string,photoId:string) {
        const editor=await load(id);
        if(!editor.sections.some(s=>s.items.some(i=>i.photos.some(p=>p.id===photoId))))throw new EditorError(404,'Photo not found');
        return 'native-photo/'+photoId+'.jpg';
    }
    function loadReport(id:string) {
        const pending=queue.then(async()=>{
            const editor=await load(id);
            // Tenant predicates apply to every joined record, not just the inspection.
            const clients=await db.select({name:schema.contacts.name}).from(schema.inspectionPeople)
                .innerJoin(schema.contacts,and(eq(schema.contacts.id,schema.inspectionPeople.contactId),eq(schema.contacts.tenantId,tenantId)))
                .innerJoin(schema.contactRoleProfiles,and(eq(schema.contactRoleProfiles.id,schema.inspectionPeople.roleProfileId),eq(schema.contactRoleProfiles.tenantId,tenantId)))
                .where(and(eq(schema.inspectionPeople.tenantId,tenantId),eq(schema.inspectionPeople.inspectionId,id),eq(schema.contactRoleProfiles.kind,'client')));
            const categories=await db.select({id:schema.defectCategories.id,name:schema.defectCategories.name}).from(schema.defectCategories)
                .where(eq(schema.defectCategories.tenantId,tenantId));
            return {...editor,clients:[...new Set(clients.map(c=>c.name))],categories};
        });
        queue=pending.catch(()=>{});
        return pending;
    }
    return {load,save,changePhoto,findPhoto,loadReport};
}
