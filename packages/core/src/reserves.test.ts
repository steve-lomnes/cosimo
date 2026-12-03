import { describe, expect, test } from "bun:test";
import { applyOverrides, buildForecast } from "./forecast.ts";
import {
  catchUpItems,
  type DueDate,
  dueDateError,
  dueDatesFor,
  paidBeyondSetAside,
  partTarget,
  projectedNetIncome,
  reserveFlows,
  reserveHorizon,
  reservesNotInWindow,
  taxShare,
  taxYearOf,
  taxYearRange,
  taxYearsDue,
  uncoveredFor,
  yearInstallments,
} from "./reserves.ts";

const US: DueDate[] = [
  { month: 4, day: 15, year_offset: 0 },
  { month: 6, day: 15, year_offset: 0 },
  { month: 9, day: 15, year_offset: 0 },
  { month: 1, day: 15, year_offset: 1 },
];

describe("tax years", () => {
  test("a calendar tax year", () => {
    expect(taxYearOf("2026-11-14", 1)).toBe(2026);
    expect(taxYearRange(2026, 1)).toEqual({ start: "2026-01-01", end: "2026-12-31" });
  });

  test("a tax year starting in another month is named by the year it starts in", () => {
    expect(taxYearOf("2026-06-30", 7)).toBe(2025);
    expect(taxYearOf("2026-07-01", 7)).toBe(2026);
    expect(taxYearRange(2026, 7)).toEqual({ start: "2026-07-01", end: "2027-06-30" });
    expect(taxYearRange(2026, 12)).toEqual({ start: "2026-12-01", end: "2027-11-30" });
  });

  test("due dates: months before the start month fall in the next calendar year, and year_offset adds one", () => {
    expect(dueDatesFor({ due_dates: US }, 2026, 1)).toEqual([
      "2026-04-15",
      "2026-06-15",
      "2026-09-15",
      "2027-01-15",
    ]);
    // A July tax year: October is in 2026, March is in 2027, and a year_offset 1 date in August is 2027.
    expect(
      dueDatesFor(
        {
          due_dates: [
            { month: 3, day: 1, year_offset: 0 },
            { month: 10, day: 1, year_offset: 0 },
            { month: 8, day: 1, year_offset: 1 },
          ],
        },
        2026,
        7,
      ),
    ).toEqual(["2026-10-01", "2027-03-01", "2027-08-01"]);
    // Feb 29 becomes Feb 28 in a year that has none.
    expect(dueDatesFor({ due_dates: [{ month: 2, day: 29, year_offset: 0 }] }, 2026, 1)).toEqual([
      "2026-02-28",
    ]);
  });

  test("due date validation", () => {
    expect(dueDateError({ month: 4, day: 15, year_offset: 0 })).toBeNull();
    expect(dueDateError({ month: 2, day: 29, year_offset: 1 })).toBeNull();
    expect(dueDateError({ month: 2, day: 30, year_offset: 0 })).not.toBeNull();
    expect(dueDateError({ month: 13, day: 1, year_offset: 0 })).not.toBeNull();
    expect(dueDateError({ month: 1, day: 1, year_offset: 2 as 0 })).not.toBeNull();
  });
});

describe("targets", () => {
  test("negative net income gives 0, and the target rounds to the cent", () => {
    expect(partTarget(-50_000, 2500)).toBe(0);
    expect(partTarget(0, 2500)).toBe(0);
    // 12,345 cents × 15.3% = 1888.785 → 1889
    expect(partTarget(12_345, 1530)).toBe(1889);
    expect(partTarget(10_000, 10_000)).toBe(10_000);
  });

  test("projected net income: actuals plus the scenario's effects from today through a date, in the year", () => {
    const range = taxYearRange(2026, 1);
    const pnl = [
      { date: "2026-03-01", amount: 500 }, // past: counts today
      { date: "2026-06-30", amount: 1_000 },
      { date: "2026-12-31", amount: -300 },
      { date: "2027-01-02", amount: 9_999 }, // next year
    ];
    const p = (through: string) =>
      projectedNetIncome({ range, today: "2026-05-01", actual: 10_000, pnl, through });
    expect(p("2026-05-01")).toBe(10_500);
    expect(p("2026-06-29")).toBe(10_500);
    expect(p("2026-06-30")).toBe(11_500);
    // A date after the year ends uses the full year.
    expect(p("2027-04-15")).toBe(11_200);
    // A year that has ended has only its actuals.
    expect(projectedNetIncome({ range, today: "2027-02-01", actual: 7, pnl, through: "2027-04-15" })).toBe(7);
  });
});

describe("installments", () => {
  const dates = ["2026-04-15", "2026-06-15", "2026-09-15", "2027-01-15"];

  test("with no projected flows the next date takes target − paid and the later ones nothing", () => {
    const r = yearInstallments({ dates, asOf: "2026-05-01", paid: 3_000, targetThrough: () => 10_000 });
    expect(r).toEqual([
      { date: "2026-06-15", amount: 7_000 },
      { date: "2026-09-15", amount: 0 },
      { date: "2027-01-15", amount: 0 },
    ]);
  });

  test("each date takes the target through it less what is paid and the earlier installments", () => {
    const target: Record<string, number> = {
      "2026-06-15": 10_000,
      "2026-09-15": 16_000,
      "2027-01-15": 15_000, // projected expenses lower it: never below 0
    };
    const r = yearInstallments({ dates, asOf: "2026-05-01", paid: 3_000, targetThrough: (d) => target[d]! });
    expect(r.map((x) => x.amount)).toEqual([7_000, 6_000, 0]);
  });

  test("overpaid gives 0, and nothing is left once every date has passed", () => {
    expect(
      yearInstallments({ dates: ["2026-06-15"], asOf: "2026-05-01", paid: 500, targetThrough: () => 100 }),
    ).toEqual([{ date: "2026-06-15", amount: 0 }]);
    expect(
      yearInstallments({ dates: ["2026-04-15"], asOf: "2026-05-01", paid: 0, targetThrough: () => 100 }),
    ).toEqual([]);
  });

  test("tax years with a due date in a range, and the horizon reaches the last one's end", () => {
    const parts = [{ due_dates: US }];
    // Dec 2026: the 2026 January 2027 date; through Dec 2027 also 2027's April, June, September.
    expect(taxYearsDue(parts, 1, "2026-12-03", "2027-03-01")).toEqual([2026]);
    expect(taxYearsDue(parts, 1, "2026-12-03", "2027-12-31")).toEqual([2026, 2027]);
    expect(taxYearsDue(parts, 1, "2027-02-01", "2027-03-01")).toEqual([]);
    const reserves = [{ tax_year_start_month: 1, parts }];
    expect(reserveHorizon(reserves, "2026-12-03", "2027-03-01")).toBe("2027-03-01");
    expect(reserveHorizon(reserves, "2026-12-03", "2027-06-30")).toBe("2027-12-31");
    expect(reserveHorizon([], "2026-12-03", "2027-06-30")).toBe("2027-06-30");
  });
});

describe("reserve flows in the forecast", () => {
  const reserve = { id: "r1", name: "Taxes", tax_year_start_month: 1 };
  const part = { id: "p1", label: "Federal", rate_bp: 2500, due_dates: US, paid: {} };

  test("the previous year's January installment still to come, and nothing for a year not earned yet", () => {
    // Jan 5, 2026: the 2025 Jan 15 installment is still ahead; 2026 has earned nothing yet.
    const flows = reserveFlows({
      reserve,
      parts: [{ ...part, paid: { 2025: 10_000 } }],
      today: "2026-01-05",
      end: "2026-12-31",
      actual: { 2025: 100_000, 2026: 0 },
      pnl: [],
    });
    expect(flows).toEqual([
      expect.objectContaining({
        id: "res:p1:2025:2026-01-15",
        date: "2026-01-15",
        amount: -15_000,
        source: "reserve",
        firmness: "reserve",
        tax_year: 2025,
        target: { type: "reserve_part", id: "p1", date: "2026-01-15" },
      }),
    ]);
    expect(flows[0]!.off_balance).toBeUndefined();
  });

  test("with no scenario items the next installment is target − paid, and the rest are left out", () => {
    const flows = reserveFlows({
      reserve,
      parts: [{ ...part, paid: { 2026: 5_000 } }],
      today: "2026-04-10",
      end: "2027-04-30",
      actual: { 2026: 100_000 },
      pnl: [],
    });
    expect(flows.map((f) => [f.date, f.amount])).toEqual([["2026-04-15", -20_000]]);
  });

  test("planned income raises later installments, an excluded item lowers them, the last uses the full year", () => {
    const pnl = [
      { date: "2026-05-01", amount: 40_000 },
      { date: "2026-08-01", amount: 40_000 },
      { date: "2026-12-01", amount: 20_000 },
    ];
    const run = (points: typeof pnl) =>
      reserveFlows({
        reserve,
        parts: [part],
        today: "2026-04-10",
        end: "2027-04-30",
        actual: { 2026: 100_000 },
        pnl: points,
      }).map((f) => [f.date, f.amount]);
    expect(run(pnl)).toEqual([
      ["2026-04-15", -25_000],
      ["2026-06-15", -10_000],
      ["2026-09-15", -10_000],
      // Jan 15 is after the year ends: the full-year projection, 200,000 × 25%.
      ["2027-01-15", -5_000],
    ]);
    // Excluding the August item (its flow, and so its pnl, is dropped) lowers September's.
    expect(run([pnl[0]!, pnl[2]!])).toEqual([
      ["2026-04-15", -25_000],
      ["2026-06-15", -10_000],
      ["2027-01-15", -5_000],
    ]);
  });

  test("next year's installments appear when their due dates are in the window", () => {
    // Dec 3, 2026 with a 12-month window: 2026's Jan 15 and 2027's Apr, Jun, Sep.
    const flows = reserveFlows({
      reserve,
      parts: [part],
      today: "2026-12-03",
      end: "2027-11-30",
      actual: { 2026: 80_000 },
      pnl: [
        { date: "2027-02-01", amount: 40_000 },
        { date: "2027-05-01", amount: 40_000 },
      ],
    });
    expect(flows.map((f) => [f.date, f.amount, f.tax_year])).toEqual([
      ["2027-01-15", -20_000, 2026],
      ["2027-04-15", -10_000, 2027],
      ["2027-06-15", -10_000, 2027],
    ]);
    // A window ending before April has only 2026's.
    expect(
      reserveFlows({
        reserve,
        parts: [part],
        today: "2026-12-03",
        end: "2027-03-01",
        actual: { 2026: 80_000 },
        pnl: [],
      }).map((f) => f.tax_year),
    ).toEqual([2026]);
  });

  test("a reserve paid personally gives off-balance flows that don't move the balance or capacity", () => {
    const flows = reserveFlows({
      reserve: { ...reserve, paid_from: "personal" },
      parts: [part],
      today: "2026-04-10",
      end: "2026-04-30",
      actual: { 2026: 100_000 },
      pnl: [],
    });
    expect(flows).toEqual([
      expect.objectContaining({
        date: "2026-04-15",
        amount: -25_000,
        off_balance: true,
        label: "Taxes: Federal (tax year 2026) (paid personally)",
      }),
    ]);
    const f = buildForecast({
      today: "2026-04-10",
      window: { bucket: "week", periods: 2 },
      openingCash: 100_000,
      flows: [
        ...flows,
        { ...flows[0]!, id: "bill", source: "bill", off_balance: undefined, amount: -10_000 },
      ],
      assumptions: { min_cash_buffer: 0 },
      personalReservesUncovered: 25_000,
    });
    expect(f.buckets.flatMap((b) => b.flows.map((x) => x.id))).toContain(flows[0]!.id);
    expect(f.buckets.map((b) => [b.outflow, b.ending])).toEqual([
      [0, 100_000],
      [10_000, 90_000],
    ]);
    expect(f.low_point).toEqual({ balance: 90_000, date: "2026-04-15" });
    expect(f.draw_capacity).toMatchObject({
      amount: 90_000,
      tax_share: 25_000,
      breakdown: { reserves_not_in_window: 0, personal_reserves_uncovered: 25_000 },
    });
    expect(f.draw_capacity.binding.map((x) => x.id)).toEqual(["bill"]);
  });

  test("reserves not in the window, after an override, reduce draw capacity", () => {
    const today = "2026-04-10";
    const flows = reserveFlows({
      reserve,
      parts: [part],
      today,
      end: "2026-12-31",
      actual: { 2026: 100_000 },
      pnl: [],
    });
    const parts = [{ id: "p1", tax_year: 2026, target: 25_000, paid: 0 }];
    // The Apr 15 installment pays all that is owed now.
    expect(reservesNotInWindow(parts, flows, "2026-04-30")).toBe(0);
    // A window ending before it holds it back.
    expect(reservesNotInWindow(parts, flows, "2026-04-12")).toBe(25_000);
    // Excluding it in a scenario holds it back too.
    const excluded = applyOverrides(flows, [
      { target_type: "reserve_part", target_id: "p1", target_date: "2026-04-15", action: "exclude" },
    ]);
    expect(excluded.some((f) => f.date === "2026-04-15")).toBe(false);
    expect(reservesNotInWindow(parts, excluded, "2026-04-30")).toBe(25_000);
    // The previous year's flows don't count toward this year's.
    expect(
      reservesNotInWindow(
        parts,
        flows.map((f) => ({ ...f, tax_year: 2025 })),
        "2026-12-31",
      ),
    ).toBe(25_000);

    const f = buildForecast({
      today,
      window: { bucket: "week", periods: 1 },
      openingCash: 100_000,
      flows: [],
      assumptions: { min_cash_buffer: 10_000 },
      reservesNotInWindow: 25_000,
    });
    expect(f.draw_capacity).toMatchObject({
      amount: 65_000,
      tax_share: 0,
      breakdown: { low_point: 100_000, buffer: 10_000, reserves_not_in_window: 25_000 },
    });
  });
});

describe("personal reserves: coverage and the catch-up tax share", () => {
  test("covered is the larger of set aside and paid; held is set aside not yet paid", () => {
    expect(uncoveredFor({ target: 10_000, set_aside: 4_000, paid: 1_000 })).toEqual({
      covered: 4_000,
      uncovered: 6_000,
      held: 3_000,
    });
    // Set aside more than the target.
    expect(uncoveredFor({ target: 10_000, set_aside: 12_000, paid: 0 })).toEqual({
      covered: 12_000,
      uncovered: 0,
      held: 12_000,
    });
    // Paid more than set aside: the payment came from somewhere, so it covers; nothing is held.
    expect(uncoveredFor({ target: 10_000, set_aside: 2_000, paid: 7_000 })).toEqual({
      covered: 7_000,
      uncovered: 3_000,
      held: 0,
    });
    // A negative net income target is 0.
    expect(uncoveredFor({ target: partTarget(-5_000, 2500), set_aside: 0, paid: 0 }).uncovered).toBe(0);
  });

  test("a payment made before anything was set aside is not asked for again (order-aware R2)", () => {
    const ev = (date: string, at: string, kind: "set_aside" | "payment", amount: number) => ({
      date,
      recorded_at: at,
      kind,
      amount,
    });
    // Paid 100 personally, then a draw kept 150: 250 is covered.
    const extra = paidBeyondSetAside([
      ev("2026-04-15", "2026-04-15T10:00:00Z", "set_aside", 15_000),
      ev("2026-04-01", "2026-04-01T09:00:00Z", "payment", 10_000),
    ]);
    expect(extra).toBe(10_000);
    expect(uncoveredFor({ target: 25_000, set_aside: 15_000, paid: 10_000, extra })).toEqual({
      covered: 25_000,
      uncovered: 0,
      held: 15_000,
    });
    // Same day: the order they were recorded in decides.
    expect(
      paidBeyondSetAside([
        ev("2026-04-15", "2026-04-15T10:00:01Z", "set_aside", 15_000),
        ev("2026-04-15", "2026-04-15T10:00:00Z", "payment", 10_000),
      ]),
    ).toBe(10_000);
    // Paid out of what was set aside: no extra, the same as the original rule.
    const funded = paidBeyondSetAside([
      ev("2026-03-01", "2026-03-01T00:00:00Z", "set_aside", 15_000),
      ev("2026-04-15", "2026-04-15T00:00:00Z", "payment", 10_000),
    ]);
    expect(funded).toBe(0);
    expect(uncoveredFor({ target: 25_000, set_aside: 15_000, paid: 10_000, extra: funded })).toEqual({
      covered: 15_000,
      uncovered: 10_000,
      held: 5_000,
    });
    // A payment larger than what was held: only the excess is extra.
    expect(
      paidBeyondSetAside([
        ev("2026-03-01", "2026-03-01T00:00:00Z", "set_aside", 4_000),
        ev("2026-04-15", "2026-04-15T00:00:00Z", "payment", 10_000),
        ev("2026-05-01", "2026-05-01T00:00:00Z", "set_aside", 3_000),
      ]),
    ).toBe(6_000);
  });

  const parts = [
    { id: "fed", label: "Federal", rate_bp: 2000, due_dates: US, position: 0, paid: {}, set_aside: {} },
    {
      id: "state",
      label: "State",
      rate_bp: 500,
      due_dates: [
        { month: 4, day: 30, year_offset: 0 } as DueDate,
        { month: 1, day: 10, year_offset: 1 } as DueDate,
      ],
      position: 1,
      paid: {},
      set_aside: {},
    },
  ];

  test("catch-up: everything owed to date and not covered, by earliest due date, then position, capped", () => {
    const items = catchUpItems({
      tax_year_start_month: 1,
      parts: [{ ...parts[0]!, set_aside: { 2026: 5_000 } }, parts[1]!],
      today: "2026-12-03",
      date: "2026-12-03",
      actual: { 2026: 100_000 },
      pnl: [],
    });
    // Federal 20,000 less 5,000 set aside, due Jan 15; State 5,000, due Jan 10. 2025's dates have passed.
    expect(items).toEqual([
      { part_id: "fed", tax_year: 2026, next_due: "2027-01-15", position: 0, uncovered: 15_000 },
      { part_id: "state", tax_year: 2026, next_due: "2027-01-10", position: 1, uncovered: 5_000 },
    ]);
    expect(taxShare(items, 100_000)).toEqual({
      total: 20_000,
      items: [
        { part_id: "state", tax_year: 2026, amount: 5_000 },
        { part_id: "fed", tax_year: 2026, amount: 15_000 },
      ],
    });
    // Capped at the draw: the earliest due date fills first.
    expect(taxShare(items, 8_000)).toEqual({
      total: 8_000,
      items: [
        { part_id: "state", tax_year: 2026, amount: 5_000 },
        { part_id: "fed", tax_year: 2026, amount: 3_000 },
      ],
    });
    expect(taxShare(items, 0)).toEqual({ total: 0, items: [] });
  });

  test("a later draw uses the projected target through its date, never below today's", () => {
    const run = (date: string, pnl: { date: string; amount: number }[]) =>
      taxShare(
        catchUpItems({
          tax_year_start_month: 1,
          parts: [parts[0]!],
          today: "2026-05-01",
          date,
          actual: { 2026: 50_000 },
          pnl,
        }),
        1_000_000,
      ).total;
    expect(run("2026-05-01", [])).toBe(10_000);
    expect(run("2026-07-01", [{ date: "2026-06-01", amount: 50_000 }])).toBe(20_000);
    // Projected expenses before the draw don't lower it below the target as of today.
    expect(run("2026-07-01", [{ date: "2026-06-01", amount: -50_000 }])).toBe(10_000);
    // A year whose due dates have all passed isn't counted.
    expect(
      catchUpItems({
        tax_year_start_month: 1,
        parts: [parts[0]!],
        today: "2027-02-01",
        date: "2027-02-01",
        actual: { 2026: 50_000, 2027: 0 },
        pnl: [],
      }).map((x) => x.tax_year),
    ).toEqual([2027]);
  });
});
