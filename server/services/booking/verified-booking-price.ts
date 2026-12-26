import { and, eq } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import { services, tenantConfigs } from '../../lib/db/schema';
import { calculatePricingPreview, readPricingPreview, type PreviewInput } from '../../lib/booking/booking-pricing-preview';
import { resolveDeposit } from '../../lib/billing/deposit-policy';
import { Errors } from '../../lib/errors';
import type { DeploymentProfile } from '../../lib/deployment-profile';
import type { HonoConfig } from '../../types/hono';
import type { PublicBookingSchema } from '../../lib/validations/booking.schema';
import type { z } from '@hono/zod-openapi';

type Body = z.infer<typeof PublicBookingSchema>;
type PricingEnv = HonoConfig['Bindings'] & {
    BOOKING_PRICING_PREVIEW_JSON?: string;
    BOOKING_PRICING_BOOKING_ENABLED?: string;
};

// A separate opt-in makes deploying the code harmless to the existing scheduler.
// When enabled, reject all unpriced submissions on the fixed tenant, including
// the old booking form and direct calls that omit services.
export function isPricedBookingMode(env: HonoConfig['Bindings'], profile: DeploymentProfile, tenantId: string): boolean {
    return (env as PricingEnv).BOOKING_PRICING_BOOKING_ENABLED === '1'
        && profile?.mode === 'standalone' && profile.fixedTenantId === tenantId;
}

export interface VerifiedBookingPrice {
    nativeServiceId: string;
    totalCents: number;
    durationMinutes: number;
    notes: string;
}

export async function verifyBookingPrice(
    env: HonoConfig['Bindings'], profile: DeploymentProfile, db: DrizzleD1Database, tenantId: string, body: Body,
): Promise<VerifiedBookingPrice | null> {
    if (!isPricedBookingMode(env, profile, tenantId)) {
        if (body.pricingPreview) throw Errors.BadRequest('Priced booking is not available.');
        return null;
    }
    const config = readPricingPreview((env as PricingEnv).BOOKING_PRICING_PREVIEW_JSON, body.tenant, profile.mode);
    if (!config?.bookingServiceNames) throw Errors.ServiceUnavailable('Online pricing is not configured. Please contact the inspector.');
    const submitted = body.pricingPreview;
    if (!submitted) throw Errors.BadRequest('Please calculate and confirm your inspection estimate first.');
    const result = calculatePricingPreview(config, JSON.stringify(submitted.inputs));
    if (!result.ok || result.quote.custom || result.quote.totalCents === null) {
        throw Errors.BadRequest('This selection requires a custom quote.');
    }
    const { totalCents, durationMinutes, lines } = result.quote;
    if (totalCents !== submitted.expectedTotalCents) {
        throw Errors.Conflict('The estimate has changed. Please calculate and confirm it again.');
    }
    const name = Object.hasOwn(config.bookingServiceNames, submitted.inputs.serviceId)
        ? config.bookingServiceNames[submitted.inputs.serviceId] : undefined;
    if (!name) throw Errors.ServiceUnavailable('This service is not available for online booking.');
    const candidates = await db.select().from(services).where(and(
        eq(services.tenantId, tenantId), eq(services.name, name), eq(services.active, true),
    )).all();
    const svc = candidates[0];
    // An explicit unique mapping, linked report template, and conservative full
    // visit duration keep the native availability/admission/insert in agreement.
    if (candidates.length !== 1 || !svc?.templateId || !svc.durationMinutes || svc.durationMinutes < durationMinutes) {
        throw Errors.ServiceUnavailable('This service is not configured for online booking.');
    }
    if (body.services && (body.services.length !== 1 || body.services[0]?.serviceId !== svc.id)) {
        throw Errors.BadRequest('The selected service does not match the estimate.');
    }
    const cfg = await db.select({
        depositPolicy: tenantConfigs.depositPolicy, currency: tenantConfigs.currency,
        timezone: tenantConfigs.defaultTimezone,
    }).from(tenantConfigs).where(eq(tenantConfigs.tenantId, tenantId)).get();
    if (!cfg || cfg.currency !== 'USD' || cfg.timezone !== config.timezone) {
        throw Errors.ServiceUnavailable('Online pricing is not configured. Please contact the inspector.');
    }
    // No priced card holds in this checkpoint. Reject either native or dynamic
    // deposits before any write, instead of charging an incorrect catalogue total.
    if (body.depositPreauth || [totalCents, svc.price ?? 0].some(priceCents =>
        resolveDeposit({tenant: cfg.depositPolicy, service: svc.depositPolicy, priceCents}) > 0)) {
        throw Errors.BadRequest('Online deposits are not available for this estimate.');
    }
    const inputs: PreviewInput = submitted.inputs;
    const notes = [
        'Confirmed online estimate (USD):',
        `Square footage: ${inputs.sqft}; year built: ${inputs.year}; estimated minutes: ${durationMinutes}`,
        ...lines.map(line => `${line.label}: ${((line.feeCents ?? 0) / 100).toFixed(2)}`),
        `Total: ${(totalCents / 100).toFixed(2)}`,
    ].join('\n');
    return {nativeServiceId: svc.id, totalCents, durationMinutes, notes};
}
