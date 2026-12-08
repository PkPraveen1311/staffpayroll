import { describe, expect, test } from "bun:test";
import { roundPayrollAmount } from "./payroll-rounding";

describe("payroll whole-rupee rounding", () => {
  test("matches spreadsheet rounding for Narendra Kumar Badjatya's November 2026 salary", () => {
    const ratio = 21 / 30;
    const earnings = [13475, 2695, 741, 674, 1122, 3603].map((amount) =>
      roundPayrollAmount(amount * ratio),
    );
    const gross = earnings.reduce((total, amount) => total + amount, 0);
    const pf = roundPayrollAmount(Math.min(25000, earnings[0] ?? 0) * 0.12);
    const esi = Math.ceil((earnings[0] ?? 0) * 0.0075);

    expect(gross - pf - esi).toBe(14415);
  });
});