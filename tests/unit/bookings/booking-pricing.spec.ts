import { describe, expect, it } from 'vitest';
import { calculateBookingPrice, type BookingPricingPolicy, type PricingInput } from '../../../server/lib/booking/booking-pricing';
const item = (id: string, priceCents: number | null, durationMinutes = 60) => ({ id, name: id, priceCents, durationMinutes, enabled: true });
const policy: BookingPricingPolicy = {
  primary: [item('base', 30000), item('group', 40000), item('standalone', 0, 0), item('custom', null)],
  addons: [item('sample', 9000, 20), item('extra', 12000, 30), item('waiver', 5000, 10)],
  rules: [{ serviceId:'base', field:'sqft', min:2000, max:100000, step:500, feeCents:4000, minutes:10 }, { serviceId:'group', field:'units', min:3,max:3,step:0,feeCents:10000,minutes:0 }],
  standaloneId:'standalone', standaloneTripFeeCents:7000, tripFeeExemptAddonIds:['sample'],
  quantityAddonId:'extra', extraQuantityFeeCents:2000, waiverAddonId:'waiver', waiverEnabled:true,
  discount:{label:'Optional discount',amountCents:2500,eligibleServiceIds:['base','group'],defaultSelected:true},
};
const input: PricingInput = { serviceId:'base', sqft:2000,year:2000,units:2,quantity:1,waiver:false,discount:true,addonIds:[] };
const price = (changes: Partial<PricingInput> = {}) => calculateBookingPrice(policy,{...input,...changes},2026);
describe('Configurable booking pricing',()=>{
  it('uses integer cents, rounds size increments upward, and allows discount opt-out',()=>{
    expect(price().totalCents).toBe(27500);
    expect(price({discount:false}).totalCents).toBe(30000);
    expect(price({sqft:2001}).totalCents).toBe(31500);
    expect(price({sqft:2501}).durationMinutes).toBe(80);
  });
  it('applies group, quantity, waiver and trip fees without duplicating add-ons',()=>{
    expect(price({serviceId:'group',units:3}).totalCents).toBe(47500);
    expect(price({addonIds:['extra','extra'],quantity:2}).totalCents).toBe(41500);
    expect(price({addonIds:['waiver'],waiver:true}).totalCents).toBe(27500);
    expect(price({serviceId:'standalone',addonIds:['sample']}).totalCents).toBe(9000);
    expect(price({serviceId:'standalone',addonIds:['extra']}).totalCents).toBe(19000);
  });
  it('does not invent a commercial price or allow a negative total',()=>{
    expect(price({serviceId:'custom'}).totalCents).toBeNull();
    expect(calculateBookingPrice({...policy,discount:{...policy.discount,amountCents:99999}},input,2026).totalCents).toBe(0);
  });
  it('rejects unknown services, missing standalone add-ons, and invalid property inputs',()=>{
    expect(()=>price({addonIds:['unknown']})).toThrow();
    expect(()=>price({serviceId:'standalone'})).toThrow();
    expect(()=>price({sqft:0})).toThrow();
    expect(()=>price({year:3000})).toThrow();
  });
});
