import type { Route } from './+types/booking-property';
import { getCloudflareEnv } from '~/lib/load-context';
import { getDeploymentProfile } from '../../../server/lib/deployment-profile';
import { readPricingPreview } from '../../../server/lib/booking/booking-pricing-preview';
import { lookupPropertyFacts, propertyLookupUrl, readPropertyAddress } from '../../../server/lib/booking/property-lookup-bridge';

function reply(data: unknown, status=200) {
  return Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
}
export async function action({params,request,context}:Route.ActionArgs) {
  const env=getCloudflareEnv(context);
  const mode=getDeploymentProfile(env).mode;
  const url=propertyLookupUrl(env.BOOKING_PROPERTY_LOOKUP_URL);
  if(env.BOOKING_PRICING_BOOKING_ENABLED!=='1'||!url||!readPricingPreview(env.BOOKING_PRICING_PREVIEW_JSON,params.tenant??'',mode)) return reply({status:'unavailable'},404);
  if(request.method!=='POST') return reply({status:'unavailable'},405);
  // The old provider service owns persistent request budgeting; direct input
  // is limited to its existing two-state exact-address lookup contract.
  if(!request.headers.get('Content-Type')?.startsWith('application/json')||Number(request.headers.get('Content-Length')??'0')>4096) return reply({status:'unavailable'},400);
  try {
    const raw=await request.text();
    if(raw.length>4096) return reply({status:'unavailable'},400);
    const address=readPropertyAddress(JSON.parse(raw));
    if(!address) return reply({status:'not_found'},400);
    return reply(await lookupPropertyFacts(url,address));
  } catch {return reply({status:'unavailable'},400);}
}
