import { formatCurrency } from "@core/field-ui/shared/format";
import { m } from "~/paraglide/messages";
import type { CompanyProfile } from "./booking-constants";

/** The live catalogue estimate. Not a second pricing engine: the wizard owns
 * the selection and total; the server still checks the price on submission. */
export function BookingEstimate({
  services, selectedServices, totalPrice, currency, locale, address,
}: {
  services: CompanyProfile["services"];
  selectedServices: Set<string>;
  totalPrice: number;
  currency: string;
  locale: string;
  address: string;
}) {
  const selected = services.filter((service) => selectedServices.has(service.id));
  return (
    <aside aria-label={m.booking_confirm_row_total()} className="min-w-0 lg:sticky lg:top-6 lg:self-start">
      <div className="rounded-ih-card border border-ih-border bg-ih-bg-card shadow-ih-card">
        <div className="flex items-center justify-between gap-3 rounded-t-ih-card bg-ih-bg-inverse p-4 text-ih-fg-inverse lg:block">
          <h2 className="text-sm font-semibold">{m.booking_confirm_row_total()}</h2>
          <p role="status" className="text-right text-2xl font-bold tabular-nums lg:mt-2 lg:text-left">
            {selected.length > 0 ? formatCurrency(Math.round(totalPrice * 100), { currency, locale }) : "—"}
          </p>
        </div>
        <div className="hidden space-y-4 p-4 lg:block">
          {address.trim() && (
            <div>
              <p className="text-xs font-semibold text-ih-fg-3">{m.booking_confirm_row_address()}</p>
              <p className="mt-1 break-words text-sm font-medium text-ih-fg-1">{address}</p>
            </div>
          )}
          <div>
            <p className="text-xs font-semibold text-ih-fg-3">{m.booking_confirm_row_services()}</p>
            {selected.length ? (
              <ul className="mt-2 space-y-3">
                {selected.map((service) => (
                  <li key={service.id} className="flex items-start justify-between gap-3 text-sm">
                    <span className="min-w-0 break-words text-ih-fg-1">{service.name}</span>
                    <span className="shrink-0 font-semibold tabular-nums text-ih-fg-1">
                      {formatCurrency(service.price, { currency, locale })}
                    </span>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-2 text-sm text-ih-fg-3">{m.booking_confirm_services_selected({ count: 0 })}</p>}
          </div>
        </div>
      </div>
    </aside>
  );
}
