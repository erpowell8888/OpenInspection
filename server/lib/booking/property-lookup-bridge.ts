/**
 * Transitional property-data adapter. The existing HTTPS scheduler endpoint owns
 * its provider credentials, exact address matching and persistent request budget.
 * Neither arbitrary upstream URLs nor provider keys are accepted from visitors.
 */
export type PropertyLookupResult = { status: 'found'; sqft?: number; year?: number } | { status: 'not_found' | 'unavailable' };
type Address = { line1: string; city: string; state: string; zip: string };

export function propertyLookupUrl(value: string | undefined): URL | null {
  try {
    const url = new URL(value ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        url.pathname !== '/api/scheduler/public/property-lookup') return null;
    return url;
  } catch { return null; }
}
export function readPropertyAddress(input: unknown): Address | null {
  if (!input || typeof input !== 'object') return null;
  const {line1, city, state, zip} = input as Record<string,unknown>;
  if (typeof line1 !== 'string' || line1.trim().length < 4 || line1.length > 250 ||
      typeof city !== 'string' || !city.trim() || city.length > 120 ||
      typeof state !== 'string' || !['IA','IL'].includes(state) ||
      typeof zip !== 'string' || !/^\d{5}$/.test(zip)) return null;
  return {line1:line1.trim(),city:city.trim(),state,zip};
}
export async function lookupPropertyFacts(url: URL, address: Address, request: typeof fetch = fetch, currentYear = new Date().getUTCFullYear()): Promise<PropertyLookupResult> {
  try {
    const response = await request(url, {method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},
      body:JSON.stringify({address:address.line1,city:address.city,state:address.state,zip:address.zip}),
      signal:AbortSignal.timeout(6500),redirect:'error'});
    if (!response.ok) return {status:'unavailable'};
    const body = await response.json() as {status?:string;property?:{sqft?:unknown;year?:unknown}};
    if (body.status === 'not_found') return {status:'not_found'};
    if (body.status !== 'found' || !body.property) return {status:'unavailable'};
    const {sqft,year}=body.property;
    const valid=(value:unknown,min:number,max:number): value is number=>typeof value==='number'&&Number.isInteger(value)&&value>=min&&value<=max;
    const result: PropertyLookupResult={status:'found',...(valid(sqft,1,100000)?{sqft}:{}),...(valid(year,1700,currentYear+1)?{year}:{})};
    return result.sqft!==undefined||result.year!==undefined?result:{status:'not_found'};
  } catch {return {status:'unavailable'};}
}
