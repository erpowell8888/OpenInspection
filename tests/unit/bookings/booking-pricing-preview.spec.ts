import { describe, expect, it } from 'vitest';
import { readPricingPreview, calculatePricingPreview, projectPricingPreview } from '../../../server/lib/booking/booking-pricing-preview';
import fixture from '../../fixtures/booking-pricing-preview.json';
const config=()=>readPricingPreview(JSON.stringify(fixture),fixture.tenantSlug,'standalone')!;
const input={serviceId:'base',sqft:2001,year:1990,units:2,quantity:1,waiver:false,discount:true,addonIds:[]};
describe('Standalone booking estimate preview',()=>{
 it('requires configured standalone tenant and rejects malformed or cross-tenant policies',()=>{
   expect(config()).not.toBeNull();
   expect(readPricingPreview(JSON.stringify(fixture),'other','standalone')).toBeNull();
   expect(readPricingPreview(JSON.stringify(fixture),fixture.tenantSlug,'saas')).toBeNull();
   expect(readPricingPreview('{',fixture.tenantSlug,'standalone')).toBeNull();
   expect(readPricingPreview(JSON.stringify({...fixture,timezone:'not a zone'}),fixture.tenantSlug,'standalone')).toBeNull();
 });
 it('projects only UI fields and calculates from server policy',()=>{
   const p=projectPricingPreview(config());
   expect(p).not.toHaveProperty('rules');expect(p).not.toHaveProperty('timezone');
   expect(p.primary[0].description).toContain('visual inspection');
   const raw=JSON.stringify(input);expect(calculatePricingPreview(config(),raw)).toMatchObject({ok:true,key:raw,quote:{totalCents:31500,durationMinutes:190}});
   expect(calculatePricingPreview(config(),JSON.stringify({...input,discount:false}))).toMatchObject({ok:true,quote:{totalCents:34000}});
 });
 it('rejects forged price, missing details and unknown services',()=>{
   for(const changes of [{totalCents:1},{sqft:0},{serviceId:'unknown'},{addonIds:['unknown']}]) expect(calculatePricingPreview(config(),JSON.stringify({...input,...changes})).ok).toBe(false);
 });
 it('keeps custom quotes distinct and suppresses irrelevant discounts',()=>{
   expect(calculatePricingPreview(config(),JSON.stringify({...input,serviceId:'custom'}))).toMatchObject({ok:true,quote:{custom:true,totalCents:null}});
   expect(calculatePricingPreview(config(),JSON.stringify({...input,serviceId:'standalone',addonIds:['sample']}))).toMatchObject({ok:true,quote:{totalCents:9000}});
 });
});
