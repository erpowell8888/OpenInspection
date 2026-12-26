import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTurnstileWidget } from '~/lib/turnstile';
import { useDisplayLocale } from '~/hooks/useSessionContext';
import { m } from '~/paraglide/messages';
import { formatCurrency } from '@core/field-ui/shared/format';
import { addDaysCivil, BOOKING_HORIZON_DAYS, formatBookingDate, todayCivil, validateBookingDate } from './booking-date-rules';
import type { CompanyProfile } from './booking-constants';
import type { PublicAddressSuggestion } from './PublicAddressAutocomplete';
import type { PricingQuote } from '../../../server/lib/booking/booking-pricing';
import type { PreviewInput } from '../../../server/lib/booking/booking-pricing-preview';
import { resolveDeposit } from '../../../server/lib/billing/deposit-policy';

type NativeService = CompanyProfile['services'][number];
type Slots = { key: string; times: string[]; error?: boolean; outside?: boolean; advisory?: string };
type Confirmation = { inspectionId: string; date: string; time: string; amount: number; address: string; email: string };
const field = 'w-full min-w-0 rounded-md border border-ih-border bg-ih-bg-card px-3 py-3 text-base text-ih-fg-1';
const button = 'min-h-11 rounded-ih-button border border-ih-border px-3 py-2 text-sm font-semibold';

function timeLabel(time: string, locale: string) {
  const [hour, minute] = time.split(':').map(Number);
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(new Date(Date.UTC(2000, 0, 1, hour, minute)));
}

export function PricedBookingPanel({profile, tenant, timezone, service, address, addressPick, quote, inputKey, referral, preselected, onPending, onComplete, onRecalculate}: {
  profile: CompanyProfile; tenant: string; timezone: string; service: NativeService | null;
  address: string; addressPick: PublicAddressSuggestion | null;
  quote: PricingQuote | null; inputKey: string; referral: string | null;
  preselected: {id: string; name: string} | null;
  onPending: (v:boolean)=>void; onComplete: ()=>void; onRecalculate: ()=>void;
}) {
  const locale = useDisplayLocale();
  const [date, setDate] = useState('');
  const [inspectorId, setInspectorId] = useState(preselected?.id ?? '');
  const [clientName, setClientName] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [slots, setSlots] = useState<Slots | null>(null);
  const [pick, setPick] = useState<{key:string;time:string} | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ambiguous, setAmbiguous] = useState(false);
  const [confirmed, setConfirmed] = useState<Confirmation | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [challengeError, setChallengeError] = useState(false);
  const widget = useRef<HTMLDivElement>(null);
  // Same-frame guard for the direct native API write, including keyboard submit.
  const inFlight = useRef(false);


  const amount = quote?.totalCents ?? null;
  const compatible = !!(profile.bookingOpen && profile.currency === 'USD' && quote && !quote.custom && amount !== null &&
    service && service.duration >= quote.durationMinutes && service.duration > 0 &&
    [amount, service.price].every(priceCents => resolveDeposit({tenant:profile.depositPolicy ?? null, service:service.depositPolicy ?? null, priceCents}) === 0));
  const validDate = !!date && !validateBookingDate(date);
  const slotKey = compatible && validDate && address.trim().length >= 5 && service
    ? JSON.stringify([tenant, date, service.id, inspectorId, addressPick?.zip ?? '',refresh]) : '';
  const serviceId = service?.id;
  const zip = addressPick?.zip;
  useEffect(() => {
    if (!slotKey || !serviceId) return;
    const ctrl = new AbortController();
    const query=new URLSearchParams({tenant,date,serviceIds:serviceId,timeSlot:'custom'});
    if (inspectorId) query.set('inspectorId',inspectorId);
    if (zip) query.set('propertyZip',zip);
    void (async()=>{
      try {
        const response=await fetch('/api/public/slots?'+query.toString(),{signal:ctrl.signal,cache:'no-store'});
        if (!response.ok) throw new Error('Slots unavailable');
        const body=await response.json() as {data?:{slots?:{time:string;available:boolean}[];outsideServiceArea?:boolean;holidayAdvisory?:{name:string}}};
        if (!Array.isArray(body.data?.slots)) throw new Error('Slots unavailable');
        const times=[...new Set(body.data.slots.filter(s=>s.available&&/^\d{2}:\d{2}$/.test(s.time)).map(s=>s.time))];
        if (!ctrl.signal.aborted) setSlots({key:slotKey,times,outside:body.data.outsideServiceArea,advisory:body.data.holidayAdvisory?.name});
      } catch { if (!ctrl.signal.aborted) setSlots({key:slotKey,times:[],error:true}); }
    })();
    return ()=>ctrl.abort();
  },[slotKey,serviceId,tenant,date,inspectorId,zip]);

  const answer=slotKey&&slots?.key===slotKey?slots:null;
  const selected=pick?.key===slotKey&&answer?.times.includes(pick.time)?pick.time:'';
  // Load the third-party challenge only at the review point, not on page entry.
  const showChallenge=!!profile.turnstileSiteKey&&!!selected&&!!clientName.trim()&&!!clientEmail.trim()&&!confirmed&&!ambiguous;
  useEffect(()=>{if(!showChallenge)setToken(null);},[showChallenge]);
  useTurnstileWidget(showChallenge ? profile.turnstileSiteKey : null, widget, round, value => {
    setToken(value); setChallengeError(false);
  }, { onLoadFailed:()=>setChallengeError(true), onError:()=>{setToken(null);setChallengeError(true);}, onExpired:()=>setToken(null) });
  const format=(value:number)=>formatCurrency(value,{locale,currency:'USD'});
  const canSubmit=compatible&&!!selected&&!!clientName.trim()&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail.trim())&&!pending&&!ambiguous;

  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(inFlight.current || confirmed || !canSubmit || !service || amount===null) return;
    if(profile.turnstileSiteKey&&!token){setError(challengeError?m.booking_verify_unavailable():m.booking_verify_required());return;}
    inFlight.current=true;
    setPending(true);onPending(true);setError(null);
    let uncertain=false;
    let succeeded=false;
    try {
      const response=await fetch('/api/public/book',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({tenant,address:address.trim(),...(zip?{addressZip:zip}:{}),...(addressPick?.placeId?{addressPlaceId:addressPick.placeId}:{}),
          date,timeSlot:'custom',customTime:selected,clientName:clientName.trim(),clientEmail:clientEmail.trim(),
          ...(inspectorId?{inspectorId}:{}),...(token?{turnstileToken:token}:{}),...(referral?{agentRefSlug:referral}:{}),
          services:[{serviceId:service.id}],pricingPreview:{inputs:JSON.parse(inputKey) as PreviewInput,expectedTotalCents:amount}}),
      });
      const result=await response.json().catch(()=>null) as {success?:boolean;data?:{inspectionId?:string};error?:{message?:string}}|null;
      if(response.ok&&result?.success&&result.data?.inspectionId){
        succeeded=true;
        setConfirmed({inspectionId:result.data.inspectionId,date,time:selected,amount,address:address.trim(),email:clientEmail.trim()});
        onComplete();
      }else if(response.status>=500||response.ok||!result){
        uncertain=true;setAmbiguous(true);setError(m.booking_pricing_booking_uncertain());
      }else{
        setError(result.error?.message??m.booking_pricing_booking_refused());
        setPick(null);setRefresh(n=>n+1);onRecalculate();
      }
    }catch{
      uncertain=true;setAmbiguous(true);setError(m.booking_pricing_booking_uncertain());
    }finally{
      if(!succeeded&&!uncertain) inFlight.current=false;
      setPending(false);onPending(uncertain);
      setToken(null);setRound(n=>n+1);
    }
  }

  if(confirmed) return <section className="space-y-4 rounded-ih-card border border-ih-border bg-ih-ok-bg p-5" aria-live="polite">
    <h2 className="text-xl font-bold text-ih-fg-1">{m.booking_confirm_submitted_heading()}</h2>
    <p className="text-sm text-ih-fg-2">{m.booking_pricing_booking_received()}</p>
    <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
      <div><dt className="text-ih-fg-3">{m.booking_field_address_label()}</dt><dd className="font-semibold break-words">{confirmed.address}</dd></div>
      <div><dt className="text-ih-fg-3">{m.booking_field_inspection_date_label()}</dt><dd className="font-semibold">{formatBookingDate(confirmed.date,locale)} · {timeLabel(confirmed.time,locale)}</dd><dd className="text-ih-fg-3">{timezone}</dd></div>
      <div><dt className="text-ih-fg-3">{m.booking_field_email_label()}</dt><dd className="break-all font-semibold">{confirmed.email}</dd></div>
      <div><dt className="text-ih-fg-3">{m.booking_confirm_row_total()}</dt><dd className="font-semibold tabular-nums">{format(confirmed.amount)}</dd></div>
    </dl>
    <p className="break-all text-xs text-ih-fg-3">{m.booking_pricing_booking_reference({id:confirmed.inspectionId})}</p>
  </section>;

  return <form className="space-y-5 border-t border-ih-border pt-6" onSubmit={submit}>
    <div><h2 className="text-lg font-semibold">{m.booking_pricing_booking_heading()}</h2><p className="mt-1 text-sm text-ih-fg-2">{m.booking_pricing_booking_timezone({timezone})}</p></div>
    {!compatible&&<p role="status" className="rounded-md bg-ih-bg-muted p-3 text-sm text-ih-fg-2">{quote?m.booking_pricing_booking_unavailable():m.booking_pricing_booking_complete_estimate()}</p>}
    <fieldset disabled={pending||ambiguous} className="space-y-4">
      <label className="block space-y-1 text-sm font-semibold">{m.booking_field_inspection_date_label()}<input type="date" required min={todayCivil()} max={addDaysCivil(todayCivil(),BOOKING_HORIZON_DAYS)} value={date} className={field} onChange={e=>{setDate(e.target.value);setPick(null);}}/></label>
      {profile.inspectors.length>0&&!preselected&&<label className="block space-y-1 text-sm font-semibold">{m.booking_field_inspector_label()}<select value={inspectorId} className={field} onChange={e=>{setInspectorId(e.target.value);setPick(null);}}><option value="">{m.booking_schedule_inspector_no_preference()}</option>{profile.inspectors.map(i=><option key={i.id} value={i.id}>{i.name??m.booking_inspector_default_name()}</option>)}</select></label>}
      {preselected&&<p className="text-sm text-ih-fg-2">{m.booking_field_inspector_label()}: {preselected.name}</p>}
      {slotKey&&<fieldset className="space-y-2"><legend className="text-sm font-semibold">{m.booking_pricing_booking_times()}</legend>
        {!answer?<p role="status" className="text-sm text-ih-fg-2">{m.booking_pricing_booking_loading()}</p>:answer.error?<div className="space-y-2"><p role="alert" className="text-sm text-ih-bad-fg">{m.booking_pricing_booking_slots_error()}</p><button type="button" className={button} onClick={()=>setRefresh(n=>n+1)}>{m.booking_pricing_retry()}</button></div>:answer.outside?<p role="alert" className="text-sm text-ih-bad-fg">{m.booking_pricing_booking_outside()}</p>:answer.times.length===0?<p role="status" className="text-sm text-ih-fg-2">{m.booking_date_none_available({company:profile.company,date:formatBookingDate(date,locale)})}</p>:<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{answer.times.map(time=><button key={time} type="button" aria-pressed={selected===time} onClick={()=>setPick({key:slotKey,time})} className={button+(selected===time?' border-ih-primary bg-ih-primary-tint text-ih-primary-text':' bg-ih-bg-card text-ih-fg-1')}>{timeLabel(time,locale)}</button>)}</div>}
        {answer?.advisory&&<p className="text-sm text-ih-fg-2">{answer.advisory}</p>}
      </fieldset>}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm font-semibold">{m.booking_field_fullname_label()}<input className={field} autoComplete="name" required maxLength={200} value={clientName} onChange={e=>setClientName(e.target.value)}/></label>
        <label className="space-y-1 text-sm font-semibold">{m.booking_field_email_label()}<input className={field} autoComplete="email" type="email" required maxLength={254} value={clientEmail} onChange={e=>setClientEmail(e.target.value)}/></label>
      </div>
      {showChallenge&&<div ref={widget}/>}
      {challengeError&&<p role="alert" className="text-sm text-ih-bad-fg">{m.booking_verify_unavailable()}</p>}
      {selected&&amount!==null&&<div className="rounded-md border border-ih-border bg-ih-bg-muted p-3 text-sm"><p className="font-semibold">{formatBookingDate(date,locale)} · {timeLabel(selected,locale)}</p><p className="mt-1">{m.booking_confirm_row_total()}: {format(amount)}</p><p className="mt-1 text-ih-fg-2">{m.booking_pricing_booking_no_charge()}</p></div>}
      {error&&<p role="alert" className="rounded-md bg-ih-bad-bg p-3 text-sm font-semibold text-ih-bad-fg">{error}</p>}
      <p className="text-xs text-ih-fg-3">{m.booking_privacy_shared_notice({name:profile.company})}</p>
      <button type="submit" disabled={!canSubmit} className="min-h-11 w-full rounded-ih-button bg-ih-primary px-5 py-3 text-sm font-bold text-ih-primary-fg disabled:opacity-40">{pending?m.booking_submitting():m.booking_wizard_submit()}</button>
      {!canSubmit&&!pending&&!ambiguous&&<p className="text-xs text-ih-fg-3">{m.booking_pricing_booking_required()}</p>}
    </fieldset>
  </form>;
}
