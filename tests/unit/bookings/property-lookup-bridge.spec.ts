import { describe, expect, it, vi } from 'vitest';
import { lookupPropertyFacts, propertyLookupUrl, readPropertyAddress } from '../../../server/lib/booking/property-lookup-bridge';
const url=propertyLookupUrl('https://example.invalid/api/scheduler/public/property-lookup')!;
const address={line1:'100 Test Avenue',city:'Example',state:'IA',zip:'50000'};
describe('existing property data service',()=>{
  it('accepts only configured HTTPS lookup endpoint and complete supported postal address',()=>{
    expect(url).toBeInstanceOf(URL);
    for(const bad of ['http://example.invalid/api/scheduler/public/property-lookup','https://example.invalid/other','https://user:pass@example.invalid/api/scheduler/public/property-lookup','https://example.invalid/api/scheduler/public/property-lookup?url=x']) expect(propertyLookupUrl(bad)).toBeNull();
    expect(readPropertyAddress(address)).toEqual(address);
    expect(readPropertyAddress({...address,zip:'500'})).toBeNull();
    expect(readPropertyAddress({...address,state:'NY'})).toBeNull();
  });
  it('forwards the postal address without secrets and exposes only bounded facts',async()=>{
    const call=vi.fn(async()=>Response.json({status:'found',property:{sqft:2001,year:1990,bedrooms:3},photoId:'unverified'}));
    expect(await lookupPropertyFacts(url,address,call as typeof fetch,2026)).toEqual({status:'found',sqft:2001,year:1990});
    expect(call).toHaveBeenCalledWith(url,expect.objectContaining({method:'POST',redirect:'error',body:JSON.stringify({address:address.line1,city:address.city,state:address.state,zip:address.zip})}));
  });
  it('fails soft on no match, quota, errors and bad values',async()=>{
    const mock=(body:unknown,status=200)=>vi.fn(async()=>Response.json(body,{status})) as unknown as typeof fetch;
    expect(await lookupPropertyFacts(url,address,mock({status:'not_found'}))).toEqual({status:'not_found'});
    expect(await lookupPropertyFacts(url,address,mock({status:'limit'},429))).toEqual({status:'unavailable'});
    expect(await lookupPropertyFacts(url,address,mock({status:'found',property:{sqft:-1,year:3026}},200),2026)).toEqual({status:'not_found'});
    expect(await lookupPropertyFacts(url,address,mock({status:'found',property:{sqft:2001,year:'1990'}}))).toEqual({status:'found',sqft:2001});
    expect(await lookupPropertyFacts(url,address,vi.fn(async()=>{throw Error('offline');}) as typeof fetch)).toEqual({status:'unavailable'});
  });
});
