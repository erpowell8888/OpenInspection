/** Pure booking price policy. All money is integer cents; no client-provided
 * prices are accepted. The caller supplies the verified tenant configuration.
 * A custom quote is deliberately not a zero-priced bookable service. */
export interface PricingItem { id: string; name: string; priceCents: number | null; durationMinutes: number; enabled: boolean }
export interface PricingRule { serviceId: string; field: 'sqft' | 'age' | 'units'; min: number; max: number; step: number; feeCents: number; minutes: number }
export interface BookingPricingPolicy {
  primary: PricingItem[]; addons: PricingItem[]; rules: PricingRule[];
  standaloneId: string; standaloneTripFeeCents: number; tripFeeExemptAddonIds: string[];
  quantityAddonId: string; extraQuantityFeeCents: number;
  waiverAddonId: string; waiverEnabled: boolean;
  discount: { label: string; amountCents: number; eligibleServiceIds: string[]; defaultSelected: boolean };
}
export interface PricingInput { serviceId: string; sqft: number; year: number; units: number; quantity: number; waiver: boolean; discount: boolean; addonIds: string[] }
export interface PricingLine { label: string; feeCents: number | null }
export interface PricingQuote { custom: boolean; totalCents: number | null; durationMinutes: number; lines: PricingLine[] }
const int = (n: number, low: number, high: number) => Number.isSafeInteger(n) && n >= low && n <= high;
function requireValid(ok: boolean, reason: string): asserts ok { if (!ok) throw new Error(reason); }
export function calculateBookingPrice(policy: BookingPricingPolicy, input: PricingInput, currentYear: number): PricingQuote {
  requireValid(int(currentYear, 1700, 9998) && int(input.sqft, 1, 100000) && int(input.year, 1700, currentYear + 1)
    && int(input.units, 2, 4) && int(input.quantity, 1, 20) && typeof input.waiver === 'boolean'
    && typeof input.discount === 'boolean' && Array.isArray(input.addonIds) && input.addonIds.length <= 100, 'Invalid property details');
  const service = policy.primary.find(item => item.enabled && item.id === input.serviceId);
  requireValid(!!service, 'Choose an available primary service');
  const addons = [...new Set(input.addonIds)].map(id => {
    const item = policy.addons.find(entry => entry.enabled && entry.id === id);
    requireValid(!!item && item.priceCents !== null && int(item.priceCents, 0, 10000000), 'Unavailable additional service');
    return item;
  });
  requireValid(service.id !== policy.standaloneId || addons.length > 0, 'Select at least one additional service');
  if (service.priceCents === null) return { custom: true, totalCents: null, durationMinutes: service.durationMinutes, lines: [{ label: service.name, feeCents: null }] };
  requireValid(int(service.priceCents, 0, 10000000), 'Invalid catalog price');
  const lines: PricingLine[] = [{ label: service.name, feeCents: service.priceCents }];
  let durationMinutes = service.durationMinutes;
  const applied = new Set<string>();
  for (const rule of policy.rules) {
    if (rule.serviceId !== service.id || applied.has(rule.field)) continue;
    const value = rule.field === 'age' ? currentYear - input.year : input[rule.field];
    if (value < rule.min || value > rule.max) continue;
    const count = rule.step ? Math.ceil(Math.max(0, value - rule.min) / rule.step) : 1;
    if (count) { lines.push({ label: `${rule.field} adjustment`, feeCents: count * rule.feeCents }); durationMinutes += count * rule.minutes; }
    applied.add(rule.field);
  }
  for (const addon of addons) {
    lines.push({ label: addon.name, feeCents: addon.id === policy.waiverAddonId && policy.waiverEnabled && input.waiver ? 0 : addon.priceCents });
    durationMinutes += addon.durationMinutes;
  }
  if (input.quantity > 1 && addons.some(addon => addon.id === policy.quantityAddonId))
    lines.push({ label: 'Additional item quantity', feeCents: (input.quantity - 1) * policy.extraQuantityFeeCents });
  if (service.id === policy.standaloneId && addons.some(addon => !policy.tripFeeExemptAddonIds.includes(addon.id)))
    lines.push({ label: 'Standalone trip fee', feeCents: policy.standaloneTripFeeCents });
  const subtotal = lines.reduce((total, line) => total + (line.feeCents ?? 0), 0);
  requireValid(Number.isSafeInteger(subtotal) && subtotal >= 0 && lines.every(line => line.feeCents !== null && Number.isSafeInteger(line.feeCents) && line.feeCents >= 0), 'Invalid pricing policy');
  if (input.discount && policy.discount.eligibleServiceIds.includes(service.id) && subtotal > 0) {
    requireValid(int(policy.discount.amountCents, 0, 10000000), 'Invalid discount policy');
    const discount = Math.min(policy.discount.amountCents, subtotal);
    if (discount > 0) lines.push({ label: policy.discount.label, feeCents: -discount });
  }
  return { custom: false, totalCents: lines.reduce((total, line) => total + (line.feeCents ?? 0), 0), durationMinutes, lines };
}
