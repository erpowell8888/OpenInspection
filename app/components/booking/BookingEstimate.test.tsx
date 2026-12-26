// @vitest-environment happy-dom
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BookingEstimate } from "./BookingEstimate";

const services = [
  { id: "home", name: "Home inspection", price: 32500, duration: 180 },
  { id: "extra", name: "Additional test", price: 7500, duration: 20 },
];
const props = { services, currency: "USD", locale: "en-US", address: "12 Example Street" };

describe("BookingEstimate", () => {
  it("does not turn an unselected service into a zero-dollar quote", () => {
    render(<BookingEstimate {...props} selectedServices={new Set()} totalPrice={0} />);
    expect(screen.getByRole("status")).toHaveTextContent("—");
    expect(screen.queryByText("Home inspection")).not.toBeInTheDocument();
  });

  it("renders only selected catalogue rows and updates the live total", () => {
    const { rerender } = render(<BookingEstimate {...props} selectedServices={new Set(["home"])} totalPrice={325} />);
    expect(screen.getByRole("status")).toHaveTextContent("$325.00");
    const summary = screen.getByRole("complementary");
    expect(within(summary).getByText("12 Example Street")).toBeInTheDocument();
    expect(within(summary).getByText("Home inspection")).toBeInTheDocument();
    expect(within(summary).queryByText("Additional test")).not.toBeInTheDocument();
    rerender(<BookingEstimate {...props} selectedServices={new Set(["home", "extra"])} totalPrice={400} />);
    expect(screen.getByRole("status")).toHaveTextContent("$400.00");
    expect(within(summary).getByText("Additional test")).toBeInTheDocument();
    rerender(<BookingEstimate {...props} selectedServices={new Set(["extra"])} totalPrice={75} />);
    expect(screen.getByRole("status")).toHaveTextContent("$75.00");
    expect(within(summary).queryByText("Home inspection")).not.toBeInTheDocument();
  });
});
