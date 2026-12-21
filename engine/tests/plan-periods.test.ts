import { describe, expect, it } from "vitest";
import { BILLING_PERIODS, planPeriodQuote, PLANS } from "../src/plans.js";

describe("public plan period pricing", () => {
  it("keeps the approved monthly prices, minute caps and user limits", () => {
    expect(PLANS.map(({ id, price, minutes, managers }) => ({ id, price, minutes, managers }))).toEqual([
      { id: "start", price: 29990, minutes: 6000, managers: 10 },
      { id: "growth", price: 59870, minutes: 15000, managers: 25 },
      { id: "team", price: 99499, minutes: 30000, managers: 50 },
    ]);
  });

  it("returns the nine approved period totals and savings from one source", () => {
    expect(BILLING_PERIODS.map((period) => period.months)).toEqual([1, 6, 12]);
    expect(PLANS.map((plan) => [1, 6, 12].map((months) => {
      const quote = planPeriodQuote(plan, months);
      return [quote.monthlyPrice, quote.total, quote.savings];
    }))).toEqual([
      [[29990, 29990, 0], [25491.5, 152949, 26991], [20993, 251916, 107964]],
      [[59870, 59870, 0], [50889.5, 305337, 53883], [41909, 502908, 215532]],
      [[99499, 99499, 0], [84574.15, 507445, 89549], [69649.3, 835792, 358196]],
    ]);
  });

  it("rejects unsupported periods rather than inventing a price", () => {
    expect(() => planPeriodQuote(PLANS[0]!, 3)).toThrow("Неизвестный период тарифа");
  });
});
