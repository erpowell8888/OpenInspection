import { z } from '@hono/zod-openapi';
import { calculateBookingPrice, type PricingQuote } from './booking-pricing';

const id = z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/);
const cents = z.number().int().min(0).max(10000000);
const duration = z.number().int().min(0).max(1440);
const item = z.object({ id, name: z.string().min(1).max(120), priceCents: cents.nullable(), durationMinutes: duration, enabled: z.boolean() }).strict();
const rule = z.object({ serviceId: id, field: z.enum(['sqft','age','units']), min: z.number().int().min(0).max(100000), max: z.number().int().min(0).max(100000), step: z.number().int().min(0).max(100000), feeCents: cents, minutes: duration }).strict();
const policy = z.object({
  primary: z.array(item).min(1).max(100), addons: z.array(item).max(100), rules: z.array(rule).max(200),
  standaloneId: id, standaloneTripFeeCents: cents, tripFeeExemptAddonIds: z.array(id).max(100),
  quantityAddonId: id, extraQuantityFeeCents: cents, waiverAddonId: id, waiverEnabled: z.boolean(),
  discount: z.object({ label: z.string().min(1).max(120), amountCents: cents, eligibleServiceIds: z.array(id).max(100), defaultSelected: z.boolean() }).strict(),
}).strict().superRefine((p,ctx)=>{
  const ids = [...p.primary,...p.addons].map(s=>s.id);
  if(new Set(ids).size!==ids.length || p.addons.some(s=>s.priceCents===null) || p.rules.some(r=>r.min>r.max || !p.primary.some(s=>s.id===r.serviceId)) || !p.primary.some(s=>s.enabled)) {
    ctx.addIssue({code:'custom',message:'Invalid pricing catalog or rules'});
  }
});
const configSchema = z.object({ tenantSlug: z.string().min(1).max(100), timezone: z.string().max(100), policy, serviceDescriptions: z.record(z.string(),z.string().max(2000)).optional(), bookingServiceNames: z.record(id,z.string().trim().min(1).max(200)).optional() }).strict();
export type PreviewConfig = z.infer<typeof configSchema>;
export const pricingPreviewInputSchema = z.object({
  serviceId: id, sqft: z.number().int().min(1).max(100000), year: z.number().int().min(1700).max(9999), units: z.number().int().min(2).max(4), quantity: z.number().int().min(1).max(20), waiver: z.boolean(), discount: z.boolean(), addonIds: z.array(id).max(100),
}).strict();
export type PreviewInput = z.infer<typeof pricingPreviewInputSchema>;
export type PreviewResponse = { ok: true; key: string; quote: PricingQuote } | { ok: false; key: string };

/** Standalone, explicit slug, server configuration only. Invalid configurations fail closed. */
export function readPricingPreview(raw: string | undefined, slug: string, mode: string): PreviewConfig | null {
  if (mode !== 'standalone' || !raw || raw.length > 100000 || !slug) return null;
  try {
    const parsed = configSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.tenantSlug !== slug) return null;
    new Intl.DateTimeFormat('en-US', { timeZone: parsed.data.timezone });
    return parsed.data;
  } catch { return null; }
}

export function previewYear(config: PreviewConfig, now = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: config.timezone }).format(now));
}

/** Only public UI fields, not the operator's complete rule configuration. */
export function projectPricingPreview(config: PreviewConfig, now = new Date()) {
  const p = config.policy;
  const publicItem = (s: z.infer<typeof item>) => ({ id:s.id, name:s.name, priceCents:s.priceCents, description:config.serviceDescriptions?.[s.id] ?? '' });
  return { primary:p.primary.filter(s=>s.enabled).map(publicItem), addons:p.addons.filter(s=>s.enabled).map(publicItem),
    currentYear:previewYear(config, now), standaloneId:p.standaloneId, quantityAddonId:p.quantityAddonId,
    waiverAddonId:p.waiverAddonId, waiverEnabled:p.waiverEnabled, unitServiceIds:[...new Set(p.rules.filter(r=>r.field==='units').map(r=>r.serviceId))],
    discount:{label:p.discount.label, eligibleServiceIds:p.discount.eligibleServiceIds, defaultSelected:p.discount.defaultSelected} };
}
export type PublicPricingPreview = ReturnType<typeof projectPricingPreview>;

/** No price, duration, currency, policy or override can be supplied by the browser. */
export function calculatePricingPreview(config: PreviewConfig, raw: string, now = new Date()): PreviewResponse {
  if(raw.length>10000) return { ok:false, key:'' };
  try {
    const parsed=pricingPreviewInputSchema.safeParse(JSON.parse(raw));
    if(!parsed.success) return {ok:false,key:raw};
    const input=parsed.data;
    // Ignore hidden options even if a caller sends stale UI state.
    const p=config.policy;
    const quote=calculateBookingPrice(p,{...input,
      units:p.rules.some(r=>r.serviceId===input.serviceId&&r.field==='units')?input.units:2,
      quantity:input.addonIds.includes(p.quantityAddonId)?input.quantity:1,
      waiver:p.waiverEnabled&&input.addonIds.includes(p.waiverAddonId)&&input.waiver,
      discount:p.discount.eligibleServiceIds.includes(input.serviceId)&&input.discount,
    },previewYear(config,now));
    if(!Number.isSafeInteger(quote.durationMinutes)||quote.durationMinutes<0||quote.durationMinutes>100000) return {ok:false,key:raw};
    return {ok:true,key:raw,quote};
  } catch {return {ok:false,key:raw};}
}
