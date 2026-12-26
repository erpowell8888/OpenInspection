# Configurable booking estimate and customer booking

The optional standalone route `/book/<tenant>/estimate` uses `BOOKING_PRICING_PREVIEW_JSON` in the Worker environment. With the separate `BOOKING_PRICING_BOOKING_ENABLED` switch unset, this is a read-only estimate and the ordinary booking page is unchanged. No reservation, payment, invoice or email results from calculating a quote.

See `tests/fixtures/booking-pricing-preview.json` for synthetic settings. Supply the exact tenant slug, IANA timezone, operator-verified pricing policy and optional service descriptions privately through environment bindings. Money values are integer cents. Do not commit customer data, credentials or business-specific policy.

## Opt-in booking

Set `BOOKING_PRICING_BOOKING_ENABLED=1` only after verifying the configuration in a standalone test installation. Add `bookingServiceNames` to the JSON: each supported primary price ID maps to an exact, unique, active native catalog service name with a report template and a positive visit duration covering the full quote. The tenant must use USD, the same declared timezone as the pricing configuration, enabled scheduling hours and no deposit for the selected service. Custom estimates are not bookable online.

The canonical public `/book/<tenant>` page then redirects to the estimate-and-booking page, retaining referral and inspector deep-link parameters. The visitor enters an address (native autocomplete when configured, manual entry otherwise), property facts, services, contact name and email; chooses an exact start from the native live availability endpoint; and explicitly requests the booking at the displayed server quote. Availability reads use the mapped native service, selected inspector and property ZIP when known. The native booking API revalidates price and availability, rejects stale/mismatched estimates, and creates one inspection with the associated report template and price. Its normal owner invoice action uses that saved price. The form shows a booking reference and the requested appointment after success. An ambiguous network failure instructs the visitor to contact the company rather than silently retry.

No card is charged in this mode. Keep the flag unset on an existing live installation until the real operator settings, address/provider configuration, calendar, communications and invoice behavior are verified. Agent concierge holds, embedded booking, property-data/photo enrichment, agreements and payment collection are not part of this opt-in customer form. No new provider is required; address suggestions depend on the existing Places configuration. The native booking API is the authority, not the browser or the estimate.

The quote calculation action remains read-only even when native booking is enabled. No inspection is reserved until the explicit native booking submission succeeds.
