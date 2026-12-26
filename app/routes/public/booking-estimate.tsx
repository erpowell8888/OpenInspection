import { useEffect, useMemo, useState } from 'react';
import { useFetcher, useLoaderData } from 'react-router';
import type { Route } from './+types/booking-estimate';
import { createApi } from '~/lib/api-client.server';
import { getCloudflareEnv } from '~/lib/load-context';
import { resolveTenantBrand } from '~/lib/tenant-brand.server';
import { EMPTY_BRAND } from '~/lib/brand';
import { BookingShell, BookingErrorState } from '~/components/booking/BookingShell';
import type { CompanyProfile } from '~/components/booking/booking-constants';
import { getDeploymentProfile } from '../../../server/lib/deployment-profile';
import { calculatePricingPreview, projectPricingPreview, readPricingPreview, type PreviewResponse, type PublicPricingPreview } from '../../../server/lib/booking/booking-pricing-preview';
import { formatCurrency } from '@core/field-ui/shared/format';
import { useDisplayLocale } from '~/hooks/useSessionContext';
import { m } from '~/paraglide/messages';

function configFor(context: Route.LoaderArgs['context'], tenant: string) {
  const env=getCloudflareEnv(context);
  return readPricingPreview(env.BOOKING_PRICING_PREVIEW_JSON,tenant,getDeploymentProfile(env).mode);
}
export async function loader({params,context,request}:Route.LoaderArgs) {
  const tenant=params.tenant??'';
  const config=configFor(context,tenant);
  if(!config) return {profile:null,preview:null,brand:EMPTY_BRAND};
  try {
    const [res,brand]=await Promise.all([createApi(context).bookings.book[':tenant'].$get({param:{tenant}}),resolveTenantBrand(context,tenant,request)]);
    if(!res.ok) return {profile:null,preview:null,brand:EMPTY_BRAND};
    const body=await res.json();
    if(!body.success) return {profile:null,preview:null,brand:EMPTY_BRAND};
    const profile=body.data as CompanyProfile;
    return {profile,preview:projectPricingPreview(config),brand};
  } catch {return {profile:null,preview:null,brand:EMPTY_BRAND};}
}
export async function action({params,context,request}:Route.ActionArgs):Promise<PreviewResponse> {
  // A read-only estimate: no reservation, invoice, payment intent or notification is possible here.
  const tenant=params.tenant??'';
  const config=configFor(context,tenant);
  if(!config) return {ok:false,key:''};
  try {
    if(Number(request.headers.get('content-length')??'0')>16000) return {ok:false,key:''};
    const data=await request.formData();
    const raw=data.get('inputs');
    if(typeof raw!=='string'||raw.length>10000) return {ok:false,key:''};
    const profile=await createApi(context).bookings.book[':tenant'].$get({param:{tenant}});
    if(!profile.ok) return {ok:false,key:raw};
    return calculatePricingPreview(config,raw);
  } catch {return {ok:false,key:''};}
}

const field='w-full min-w-0 rounded-md border border-ih-border bg-ih-bg-card px-3 py-3 text-base text-ih-fg-1';
const card='min-w-0 rounded-ih-card border border-ih-border bg-ih-bg-card p-4 shadow-ih-card sm:p-6';
function Description({text}:{text:string}) {
  return text ? <details className="mt-2 text-sm text-ih-fg-2"><summary className="cursor-pointer font-semibold text-ih-primary-text">{m.booking_pricing_details()}</summary><p className="mt-2 leading-relaxed">{text}</p></details> : null;
}
export function PricingPreviewForm({preview,currency}:{preview:PublicPricingPreview;currency:string}) {
  const fetcher=useFetcher<PreviewResponse>();
  const {submit}=fetcher;
  const locale=useDisplayLocale();
  const [serviceId,setServiceId]=useState(preview.primary[0]?.id??'');
  const [sqft,setSqft]=useState('');
  const [year,setYear]=useState('');
  const [units,setUnits]=useState('2');
  const [quantity,setQuantity]=useState('1');
  const [waiver,setWaiver]=useState(false);
  const [discount,setDiscount]=useState(preview.discount.defaultSelected);
  const [addons,setAddons]=useState<string[]>([]);
  const [retry,setRetry]=useState(0);
  const unitVisible=preview.unitServiceIds.includes(serviceId);
  const quantityVisible=addons.includes(preview.quantityAddonId);
  const waiverVisible=preview.waiverEnabled&&addons.includes(preview.waiverAddonId);
  const discountVisible=preview.discount.eligibleServiceIds.includes(serviceId);
  const valid=(v:string,min:number,max:number)=>/^\d+$/.test(v)&&Number(v)>=min&&Number(v)<=max;
  const ready=!!serviceId&&valid(sqft,1,100000)&&valid(year,1700,preview.currentYear+1)&&(!unitVisible||valid(units,2,4))&&(!quantityVisible||valid(quantity,1,20))&&(serviceId!==preview.standaloneId||addons.length>0);
  const key=useMemo(()=>JSON.stringify({serviceId,sqft:Number(sqft),year:Number(year),units:unitVisible?Number(units):2,quantity:quantityVisible?Number(quantity):1,waiver:waiverVisible&&waiver,discount:discountVisible&&discount,addonIds:[...addons].sort()}),[serviceId,sqft,year,units,quantity,waiver,discount,addons,unitVisible,quantityVisible,waiverVisible,discountVisible]);
  useEffect(()=>{
    if(!ready) return;
    const timer=setTimeout(()=>submit({inputs:key},{method:'post',encType:'application/x-www-form-urlencoded'}),450);
    return ()=>clearTimeout(timer);
  },[ready,key,submit,retry]);
  const current=ready&&fetcher.data?.key===key&&fetcher.state==='idle'?fetcher.data:null;
  const quote=current?.ok?current.quote:null;
  const money=(n:number)=>formatCurrency(n,{locale,currency});
  return <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-3 lg:gap-6">
    <main className={`${card} space-y-6 lg:col-span-2`}>
      <div><h1 className="text-2xl font-bold text-ih-fg-1">{m.booking_pricing_heading()}</h1><p className="mt-2 text-sm text-ih-fg-2">{m.booking_pricing_preview_notice()}</p></div>
      <fieldset className="space-y-3"><legend className="mb-2 text-lg font-semibold">{m.booking_pricing_primary()}</legend>
        {preview.primary.map(s=><div key={s.id} className="rounded-md border border-ih-border p-3"><label className="flex items-start gap-3"><input className="mt-1 h-5 w-5 shrink-0" type="radio" name="primary" checked={serviceId===s.id} onChange={()=>setServiceId(s.id)}/><span className="min-w-0 flex-1 font-semibold">{s.name}</span><span className="shrink-0 text-sm">{s.priceCents===null?m.booking_pricing_custom():s.priceCents===0?m.booking_pricing_select_addons():m.booking_pricing_from({amount:money(s.priceCents)})}</span></label><Description text={s.description}/></div>)}
      </fieldset>
      <fieldset className="space-y-3"><legend className="mb-2 text-lg font-semibold">{m.booking_pricing_property()}</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm font-semibold">{m.booking_pricing_sqft()}<input className={field} type="number" min={1} max={100000} step={1} value={sqft} onChange={e=>setSqft(e.target.value)}/></label>
          <label className="space-y-1 text-sm font-semibold">{m.booking_pricing_year()}<input className={field} type="number" min={1700} max={preview.currentYear+1} step={1} value={year} onChange={e=>setYear(e.target.value)}/></label>
          {unitVisible&&<label className="space-y-1 text-sm font-semibold">{m.booking_pricing_units()}<input className={field} type="number" min={2} max={4} step={1} value={units} onChange={e=>setUnits(e.target.value)}/></label>}
        </div>
      </fieldset>
      <fieldset className="space-y-3"><legend className="mb-2 text-lg font-semibold">{m.booking_pricing_addons()}</legend>
        {preview.addons.map(s=><div key={s.id} className="rounded-md border border-ih-border p-3"><label className="flex items-start gap-3"><input className="mt-1 h-5 w-5 shrink-0" type="checkbox" checked={addons.includes(s.id)} onChange={e=>setAddons(a=>e.target.checked?[...new Set([...a,s.id])]:a.filter(id=>id!==s.id))}/><span className="min-w-0 flex-1 font-semibold">{s.name}</span><span className="shrink-0 text-sm">{s.priceCents===null?m.booking_pricing_custom():money(s.priceCents)}</span></label><Description text={s.description}/></div>)}
        {quantityVisible&&<label className="block space-y-1 text-sm font-semibold">{m.booking_pricing_quantity()}<input className={field} type="number" min={1} max={20} step={1} value={quantity} onChange={e=>setQuantity(e.target.value)}/></label>}
        {waiverVisible&&<label className="flex items-center gap-3 text-sm"><input type="checkbox" checked={waiver} onChange={e=>setWaiver(e.target.checked)}/>{m.booking_pricing_waiver()}</label>}
        {discountVisible&&<label className="flex items-center gap-3 rounded-md border border-ih-border bg-ih-bg-muted p-3 text-sm font-semibold"><input type="checkbox" checked={discount} onChange={e=>setDiscount(e.target.checked)}/>{preview.discount.label}</label>}
      </fieldset>
    </main>
    <aside aria-label={m.booking_confirm_row_total()} className={`${card} space-y-4 lg:sticky lg:top-6`}>
      <h2 className="text-lg font-semibold">{m.booking_confirm_row_total()}</h2>
      <div aria-live="polite" role="status" className="text-2xl font-bold tabular-nums" data-testid="pricing-preview-total">{quote?(quote.custom?m.booking_pricing_custom():money(quote.totalCents??0)):'—'}</div>
      {quote?<><ul className="space-y-2">{quote.lines.map((line,i)=><li key={i} className="flex justify-between gap-3 text-sm"><span className="min-w-0 break-words">{line.label}</span><span className="shrink-0 tabular-nums">{line.feeCents===null?m.booking_pricing_custom():money(line.feeCents)}</span></li>)}</ul><p className="text-sm text-ih-fg-2">{m.booking_step_services_duration({duration:quote.durationMinutes})}</p></>:<p className="text-sm text-ih-fg-2">{!ready?m.booking_pricing_incomplete():current?.ok===false?m.booking_pricing_failed():m.booking_pricing_updating()}</p>}
      {ready&&!quote&&fetcher.state==='idle'&&<button type="button" className="rounded-md border border-ih-border px-3 py-2 text-sm font-semibold text-ih-primary-text" onClick={()=>setRetry(n=>n+1)}>{m.booking_pricing_retry()}</button>}
    </aside>
  </div>;
}
export default function BookingEstimatePage(){
  const {profile,preview,brand}=useLoaderData<typeof loader>();
  if(!profile||!preview) return <BookingErrorState error={m.booking_pricing_unavailable()}/>;
  return <BookingShell profile={profile} brand={brand} privacyUrl={brand.privacyUrl} termsUrl={brand.termsUrl}><PricingPreviewForm preview={preview} currency={profile.currency??'USD'}/></BookingShell>;
}
