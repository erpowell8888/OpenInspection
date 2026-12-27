import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {reportData,dateLabel} from './report-view.mjs';
const require=createRequire(import.meta.url);
const {PDFDocument,StandardFonts,rgb}=require('pdf-lib');
export class ExportError extends Error {}
const navy=rgb(.06,.11,.19), orange=rgb(.76,.24,.04), muted=rgb(.28,.35,.43), pale=rgb(.88,.91,.94);
export async function renderDraft(brand,model,readPhoto,client=false){
    const data=reportData(model,{photosEnabled:!!readPhoto});
    const {inspection,clients,entries,items,supported,rated,concerns,categoryTitle,tone,missingScope}=data;
    if(missingScope)throw new ExportError('This draft includes unsupported items or media. Review the full inspection before export.');
    const pdf=await PDFDocument.create();
    const regular=await pdf.embedFont(StandardFonts.Helvetica), bold=await pdf.embedFont(StandardFonts.HelveticaBold);
    pdf.setTitle(client?'Inspection report':'Inspection report | Owner draft');pdf.setAuthor(brand);
    let page,y,total=0;
    function text(value){
        const s=String(value??'').normalize('NFC').replace(/\r\n?/g,'\n').replace(/\t/g,'    ').replace(/\u00a0/g,' ');
        try{regular.encodeText(s.replace(/\n/g,''));}catch{throw new ExportError('A character is unavailable in the PDF fonts. Review the online draft.');}
        return s;
    }
    function lines(value,font,size,width){
        const out=[];
        for(const paragraph of text(value).split('\n')){
            let line='',w=0;
            for(const word of paragraph.split(/\s+/)){
                if(!word)continue;
                const ww=font.widthOfTextAtSize(word,size),sp=font.widthOfTextAtSize(' ',size);
                if(line&&w+sp+ww>width){out.push(line);line='';w=0;}
                if(line){line+=' ';w+=sp;}
                if(ww<=width){line+=word;w+=ww;continue;}
                for(const ch of word){
                    const cw=font.widthOfTextAtSize(ch,size);
                    if(w+cw>width){out.push(line);line='';w=0;}
                    line+=ch;w+=cw;
                }
            }
            out.push(line);
        }
        return out;
    }
    function draw(s,x,at,size,font=regular,color=navy){
        if(s)page.drawText(s,{x,y:at,size,font,color});
    }
    function rule(at,color=pale){page.drawLine({start:{x:48,y:at},end:{x:564,y:at},thickness:1,color});}
    const mark=await pdf.embedPng(await require('sharp')(fileURLToPath(new URL('./brand.svg',import.meta.url))).resize(100,100).png().toBuffer());
    function next(){
        if(pdf.getPageCount()>=250)throw new ExportError('Draft exceeds the 250-page export limit.');
        page=pdf.addPage([612,792]);
        page.drawRectangle({x:0,y:784,width:612,height:8,color:orange});
        page.drawImage(mark,{x:48,y:720,width:34,height:34});
        const names=lines(brand,bold,13,340);
        if(names.length>2)throw new ExportError('Company name is too long for the PDF header.');
        names.forEach((s,i)=>draw(s,92,735-i*15,13,bold));
        draw(client?'CLIENT COPY':'OWNER DRAFT',485,735,10,bold,orange);
        rule(706);rule(50);
        draw(client?'Confidential inspection report':'Private review copy  /  Not approved for distribution',48,31,9,regular,muted);
        y=676;
    }
    function room(h){if(y-h<58)next();}
    function block(value,size=11,font=regular,color=navy,indent=0,after=6){
        const step=size*1.38;
        for(const line of lines(value,font,size,514-indent)){room(step);draw(line,48+indent,y,size,font,color);y-=step;}
        y-=after;
    }
    next();
    block('PROPERTY INSPECTION REPORT',11,bold,orange,0,19);
    block(inspection.propertyAddress,25,bold);
    block(dateLabel(inspection.date),13,regular,muted);
    if(clients.length)block('Prepared for '+clients.join(', '),12,bold);
    const facts=[inspection.yearBuilt?'Built in '+inspection.yearBuilt:'',inspection.sqft?Number(inspection.sqft).toLocaleString('en-US')+' sq ft':''].filter(Boolean);
    if(facts.length)block(facts.join('     /     '),11,regular,muted);
    if(!client&&model.locked)block('Locked inspection. This preview is not a published snapshot.',11,bold,orange);
    block(rated+' of '+supported.length+' checklist items rated. '+entries.length+' recorded concerns.',11,bold);
    room(65);rule(y);y-=30;block('Recorded concerns',19,bold);
    if(!entries.length)block('No concerns are currently included. Review the full checklist and any unrated items.');
    const rank=['safety','recommendation','maintenance','other'];
    for(const x of [...entries].sort((a,b)=>rank.indexOf(tone(a.defect.category))-rank.indexOf(tone(b.defect.category)))){
        room(56);block(categoryTitle(x.defect.category)+'   /   '+x.section.title+'   /   '+x.item.label,10,bold,orange,0,2);
        block(x.defect.title||'Recorded concern',12,bold,navy,0,10);
    }
    if(items.length)next();
    let section=-1;
    for(const x of items){
        const i=x.item;
        if(section!==x.si){section=x.si;room(125);if(y<676)y-=16;block(x.section.title,21,bold,navy,0,2);}
        room(78);rule(y);y-=22;
        block(i.label,15,bold,navy,0,2);
        block(i.levels.find(l=>l.id===i.rating)?.label||i.rating||'Not rated',11,bold,orange);
        if(i.description)block(i.description,10,regular,muted);
        if(i.notes)block(i.notes);
        for(const c of [...i.comments.filter(c=>c.included&&c.tab!=='defects'),...concerns(x)]){
            room(55);
            const kind=c.tab==='information'?'Observation':c.tab==='limitations'?'Limitation':categoryTitle(c.category);
            block(kind+'  /  '+(c.title||'Observation'),11,bold,navy,10,2);
            if(c.location)block('Location: '+c.location,10,regular,muted,10,2);
            if(c.comment)block(c.comment,11,regular,navy,10);
        }
        for(const photo of i.photos){
            let jpg;
            try{
                if(!/^[a-f0-9-]{36}$/.test(photo.id))throw new Error();
                const source=await readPhoto(photo.id);
                jpg=await require('sharp')(source,{limitInputPixels:4000000}).resize(1350,1000,{fit:'inside',withoutEnlargement:true}).jpeg({quality:84}).toBuffer();
            }catch{throw new ExportError('A referenced photo could not be opened. Check the gallery before exporting again.');}
            total+=jpg.length;
            if(total>32*1024*1024)throw new ExportError('Combined report photos exceed 32 MiB. Review photo sizes before exporting.');
            const img=await pdf.embedJpg(jpg),dim=img.scaleToFit(514,275);
            const caption=i.label+(photo.caption?'  /  '+photo.caption:'');
            room(dim.height+lines(caption,regular,10,514).length*14+32);
            page.drawImage(img,{x:(612-dim.width)/2,y:y-dim.height,...dim});
            y-=dim.height+16;block(caption,10,regular,muted);
        }
        y-=12;
    }
    pdf.getPages().forEach((p,index)=>{page=p;draw((index+1)+' / '+pdf.getPageCount(),505,31,9,bold,muted);});
    return pdf.save();
}
