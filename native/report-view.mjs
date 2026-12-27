// Read-only, owner-only report preview. No browser script, external images,
 // publish action, or share token. Every recorded string is escaped.
import { escape as esc, page } from './workspace.mjs';
import { editorLink } from './editor-view.mjs';
const enc=encodeURIComponent;
export const reportLink=id=>'/inspections/'+enc(id)+'/report';
const words={safety:'Safety concern',recommendation:'Recommendation',maintenance:'Maintenance'};
const label=value=>typeof value==='string'?value:'';
const paragraph=value=>'<p class="report-prose">'+esc(value)+'</p>';
export const dateLabel=value=>{
    const day=String(value??'').slice(0,10);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(day)) return 'Not recorded';
    const d=new Date(day+'T12:00:00Z');
    return Number.isNaN(d.getTime())?'Not recorded':new Intl.DateTimeFormat('en-US',{month:'long',day:'numeric',year:'numeric',timeZone:'UTC'}).format(d);
};
export function reportData(model,{photosEnabled=false}={}){
    const {inspection,sections,clients=[],categories=[]}=model;
    const categoryNames=new Map(categories.map(c=>[c.id,c.name]));
    const categoryTitle=category=>(Object.hasOwn(words,category)?words[category]:undefined)??categoryNames.get(category)??'Other concern';
    const tone=category=>['safety','recommendation','maintenance'].includes(category)?category:'other';
    const items=sections.flatMap((section,si)=>section.items.map((item,ii)=>({section,item,si,ii,anchor:'finding-'+si+'-'+ii})));
    const supported=items.filter(x=>x.item.type==='rich'&&!x.item.legacy);
    const rated=supported.filter(x=>!!x.item.rating).length;
    const concerns=x=>[
        ...x.item.comments.filter(c=>c.tab==='defects'&&c.included),
        ...x.item.custom.filter(c=>c&&c.included===true)
    ];
    const entries=supported.flatMap(x=>concerns(x).map(c=>({...x,defect:c})));
    const counts=Object.fromEntries(['safety','recommendation','maintenance','other'].map(k=>[k,entries.filter(x=>tone(x.defect.category)===k).length]));
    const unavailable=items.length-supported.length;
    const photosCount=supported.reduce((n,x)=>n+x.item.photos.length,0);
    const extraMedia=supported.some(x=>x.item.unsupportedMedia||x.item.comments.some(c=>c.included&&c.extraMedia)||x.item.custom.some(c=>c&&c.included===true&&Array.isArray(c.photos)&&c.photos.length));
    const missingScope=unavailable>0||model.unmappedResults>0||model.collaborative||extraMedia||(!photosEnabled&&photosCount>0);
    return {inspection,sections,clients,categoryTitle,tone,items,supported,rated,concerns,entries,counts,photosCount,missingScope};
}
export function reportPage(brand,model,{photosEnabled=false,client=false,controls=''}={}){
    const {inspection,sections,clients,categoryTitle,tone,items,supported,rated,concerns,entries,counts,photosCount,missingScope}=reportData(model,{photosEnabled});
    const nav='<nav class="report-nav" aria-label="Report contents"><h2>Contents</h2><a href="#overview">Overview</a><a href="#concerns">Recorded concerns <small>'+entries.length+'</small></a>'+sections.map((s,i)=>'<a href="#section-'+i+'">'+esc(s.title)+' <small>'+s.items.length+'</small></a>').join('')+'</nav>';
    const summary=entries.length?'<ul class="report-summary-list">'+entries.slice().sort((a,b)=>{
        const order=['safety','recommendation','maintenance','other'];return order.indexOf(tone(a.defect.category))-order.indexOf(tone(b.defect.category));
    }).map(x=>'<li><a href="#'+x.anchor+'"><span class="report-kind '+tone(x.defect.category)+'">'+esc(categoryTitle(x.defect.category))+'</span><strong>'+esc(label(x.defect.title)||'Recorded concern')+'</strong><small>'+esc(x.section.title)+' / '+esc(x.item.label)+'</small></a></li>').join('')+'</ul>':'<p class="muted">No concerns are included in the supported findings yet. This does not establish that the property is free of defects.</p>';
    const renderComment=(c,kind)=>'<div class="report-comment '+kind+'"><div class="comment-heading"><h4>'+esc(label(c.title)||'Recorded observation')+'</h4>'+(kind==='defect'?'<span class="report-kind '+tone(c.category)+'">'+esc(categoryTitle(c.category))+'</span>':'')+'</div>'+(label(c.location)?'<p class="small muted">Location: '+esc(c.location)+'</p>':'')+(label(c.comment)?paragraph(c.comment):'')+'</div>';
    const detail=x=>{
        const {item,anchor}=x;
        if(item.type!=='rich'||item.legacy)return '<article class="report-item" id="'+anchor+'"><h3>'+esc(item.label)+'</h3><p class="muted">This item requires the full inspection renderer; its result is not shown in this preview.</p></article>';
        const ratingLabel=item.levels.find(l=>l.id===item.rating)?.label||item.rating||'Not rated';
        const gallery=photosEnabled&&item.photos.length?'<div class="report-gallery">'+item.photos.map(p=>{
            const url=esc((client?'/portal':'/inspections/'+enc(inspection.id))+'/photos/'+enc(p.id));
            return '<figure><a href="'+url+'"><img src="'+url+'" loading="lazy" alt="'+esc(p.caption||item.label+' inspection photo')+'"></a>'+(p.caption?'<figcaption>'+esc(p.caption)+'</figcaption>':'')+'</figure>';
        }).join('')+'</div>':'';
        const info=item.comments.filter(c=>c.tab==='information'&&c.included);
        const limits=item.comments.filter(c=>c.tab==='limitations'&&c.included);
        const defects=concerns(x);
        const content=(item.notes?'<h4 class="report-subhead">Inspection notes</h4>'+paragraph(item.notes):'')+
            (info.length?'<h4 class="report-subhead">Observations</h4>'+info.map(c=>renderComment(c,'info')).join(''):'')+
            (limits.length?'<h4 class="report-subhead">Limitations</h4>'+limits.map(c=>renderComment(c,'limit')).join(''):'')+
            (defects.length?'<h4 class="report-subhead">Concerns and recommendations</h4>'+defects.map(c=>renderComment(c,'defect')).join(''):'')+gallery;
        return '<article class="report-item" id="'+anchor+'"><div class="report-item-head"><h3>'+esc(item.label)+'</h3><span class="report-rating'+(!item.rating?' unrated':'')+'">'+esc(ratingLabel)+'</span></div>'+(item.description?'<p class="muted small">'+esc(item.description)+'</p>':'')+(content||'<p class="muted small">No notes, included comments, or viewable photos recorded.</p>')+'</article>';
    };
    const facts=[['Inspection date',dateLabel(inspection.date)],['Prepared for',clients.length?clients.join(', '):'Not recorded']];
    if(Number.isFinite(inspection.yearBuilt))facts.push(['Year built',String(inspection.yearBuilt)]);
    if(Number.isFinite(inspection.sqft))facts.push(['Square footage',new Intl.NumberFormat('en-US').format(inspection.sqft)+' sq ft']);
    const header=(client?'<div class="report-toolbar"><a class="primary" href="/portal/report.pdf">Download PDF</a><form method="post" action="/portal/exit"><button class="secondary">Close report</button></form></div>':'<div class="report-toolbar"><a class="secondary" href="/">All inspections</a><a class="primary" href="'+esc(reportLink(inspection.id))+'.pdf">Download draft PDF</a><a class="secondary" href="'+esc(editorLink(inspection.id))+'">Back to checklist</a></div>')+'<section class="report-cover" id="overview"><div class="report-cover-brand"><img src="/brand.svg" alt="" width="52" height="52"><span>'+esc(brand)+'</span></div><p class="report-kicker">Property inspection report</p><h1>'+esc(inspection.propertyAddress)+'</h1><dl class="report-facts">'+facts.map(([k,v])=>'<div><dt>'+esc(k)+'</dt><dd>'+esc(v)+'</dd></div>').join('')+'</dl>'+(client?'':'<p class="report-draft">Owner preview · Not a published or approved report</p>')+'</section>';
    const warnings=client?'':'<div class="report-review"><strong>'+rated+' of '+supported.length+' supported items rated.</strong> Review all sections, limitations and photos before considering publication.'+(model.locked?' This record is locked; the preview is not the frozen published document.':'')+(missingScope?' <strong>Some content cannot be rendered here.</strong> Non-rich or legacy findings, non-native/edited media, collaborative changes and other units may require the full inspection renderer.':'')+'</div>';
    const stats='<div class="report-stats">'+[['safety','Safety concerns'],['recommendation','Recommendations'],['maintenance','Maintenance'],['other','Other concerns']].map(([k,v])=>'<div class="report-stat '+k+'"><strong>'+counts[k]+'</strong><span>'+v+'</span></div>').join('')+'</div>';
    const sectionsHtml=sections.map((s,i)=>'<section class="report-section" id="section-'+i+'"><div class="report-section-head"><h2>'+esc(s.title)+'</h2><a href="#overview">Back to overview</a></div>'+items.filter(x=>x.si===i).map(detail).join('')+'</section>').join('');
    return page(brand,client?'Inspection report':'Inspection report preview','<div class="workspace report-workspace">'+header+warnings+(client?'':controls)+'<div class="report-layout">'+nav+'<div class="report-main"><section class="report-section" id="concerns"><div class="report-section-head"><h2>Recorded concerns</h2><span class="muted small">'+entries.length+' included entries</span></div>'+stats+summary+'</section>'+sectionsHtml+'<p class="report-end muted small">'+(client?'Inspection report':'Private report preview')+' · '+esc(brand)+'</p></div></div></div>',{signedIn:!client,client});
}
