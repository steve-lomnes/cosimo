/**
 * Reserves (#114, #142). Pure, shared by the server, the web, and tests: tax years, due dates, a
 * part's target, the installments a reserve adds to the cash forecast (projected from the actuals
 * and the scenario's flows), and the catch-up tax share of a draw for reserves paid personally.
 * Cosimo never computes tax: the person supplies the rates and due dates, and the base is net
 * income. Amounts are integer cents; rates are basis points (1% = 100).
 */
import { addDays, daysInMonth, type IsoDate, parseIsoDate } from "@cosimo/shared";
import type { Flow } from "./forecast.ts";

export const RESERVE_MODES = ["track", "book"] as const;
export type ReserveMode = (typeof RESERVE_MODES)[number];
export const RESERVE_BASES = ["net_income"] as const;
export type ReserveBase = (typeof RESERVE_BASES)[number];
export const TRUE_UP_SCHEDULES = ["manual", "monthly"] as const;
export type TrueUpSchedule = (typeof TRUE_UP_SCHEDULES)[number];
export const RESERVE_PAID_FROM = ["business", "personal"] as const;
export type ReservePaidFrom = (typeof RESERVE_PAID_FROM)[number];
export const MAX_RATE_BP = 10_000;

/**
 * A due date as a month and day. `year_offset` 0 is the date inside the tax year; 1 is the same date
 * a year later (a January installment that belongs to the year before).
 */
export interface DueDate {
  month: number;
  day: number;
  year_offset: 0 | 1;
}

const iso = (y: number, m: number, d: number): IsoDate =>
  `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** The tax year (named by the calendar year it starts in) that a date falls in. */
export function taxYearOf(date: IsoDate, startMonth: number): number {
  const { year, month } = parseIsoDate(date);
  return month >= startMonth ? year : year - 1;
}

/** First and last day of tax year `year`. */
export function taxYearRange(year: number, startMonth: number): { start: IsoDate; end: IsoDate } {
  const start = iso(year, startMonth, 1);
  return { start, end: addDays(iso(year + 1, startMonth, 1), -1) };
}

/** A problem with a due date, or null when it is valid. Feb 29 is allowed (it becomes Feb 28). */
export function dueDateError(d: DueDate): string | null {
  if (!Number.isInteger(d.month) || d.month < 1 || d.month > 12) return "The month is 1 to 12.";
  if (d.year_offset !== 0 && d.year_offset !== 1) return "The year offset is 0 or 1.";
  if (!Number.isInteger(d.day) || d.day < 1 || d.day > daysInMonth(2024, d.month))
    return `Day ${d.day} isn't in month ${d.month}.`;
  return null;
}

/** The dates of a part's due dates for tax year `year`, sorted. */
export function dueDatesFor(part: { due_dates: DueDate[] }, year: number, startMonth: number): IsoDate[] {
  const out = part.due_dates.map((d) => {
    // A month before the start month falls in the calendar year after the one the tax year starts in.
    const y = year + (d.month >= startMonth ? 0 : 1) + d.year_offset;
    return iso(y, d.month, Math.min(d.day, daysInMonth(y, d.month)));
  });
  return [...new Set(out)].sort();
}

/** The amount a part should have set aside: the rate of net income, never below zero. */
export function partTarget(netIncome: number, rateBp: number): number {
  return Math.round((Math.max(0, netIncome) * rateBp) / MAX_RATE_BP);
}

/** A flow's effect on net income on a date (positive raises it); see `Flow.pnl`. */
export interface PnlPoint {
  date: IsoDate;
  amount: number;
}

/**
 * Projected net income of a tax year from its start through `through` (or the year's end, if
 * earlier): `actual` (net income to date, 0 for a year not started) plus the scenario's net income
 * effects from today on. A point dated before today counts today, as the forecast moves its flow.
 */
export function projectedNetIncome(input: {
  range: { start: IsoDate; end: IsoDate };
  today: IsoDate;
  actual: number;
  pnl: PnlPoint[];
  through: IsoDate;
}): number {
  const to = input.through < input.range.end ? input.through : input.range.end;
  let total = input.actual;
  for (const p of input.pnl) {
    const d = p.date < input.today ? input.today : p.date;
    if (d >= input.range.start && d <= to) total += p.amount;
  }
  return total;
}

export interface Installment {
  date: IsoDate;
  amount: number;
}

/**
 * The installments of one tax year still to come (dated on or after `asOf`). Each takes the part's
 * target as projected through its date (`targetThrough`), less what is paid and what the earlier
 * installments take, never below 0. With no projected flows the next one is `target − paid` and the
 * later ones are 0.
 */
export function yearInstallments(input: {
  dates: IsoDate[];
  asOf: IsoDate;
  paid: number;
  targetThrough: (date: IsoDate) => number;
}): Installment[] {
  const out: Installment[] = [];
  let taken = 0;
  for (const date of input.dates.filter((d) => d >= input.asOf)) {
    const amount = Math.max(0, input.targetThrough(date) - input.paid - taken);
    out.push({ date, amount });
    taken += amount;
  }
  return out;
}

/** The tax years with a due date of any of the parts from `from` to `to`, both inclusive. */
export function taxYearsDue(
  parts: { due_dates: DueDate[] }[],
  startMonth: number,
  from: IsoDate,
  to: IsoDate,
): number[] {
  const out: number[] = [];
  if (to < from) return out;
  // A due date falls at most two calendar years after its tax year starts (a month before the start
  // month, with year_offset 1).
  for (let y = taxYearOf(from, startMonth) - 2; y <= taxYearOf(to, startMonth); y++)
    if (parts.some((p) => dueDatesFor(p, y, startMonth).some((d) => d >= from && d <= to))) out.push(y);
  return out;
}

/**
 * How far the forecast gathers flows so reserves can project a whole tax year: the end of the last
 * tax year with a due date in the window, or the window's end if that is later.
 */
export function reserveHorizon(
  reserves: { tax_year_start_month: number; parts: { due_dates: DueDate[] }[] }[],
  today: IsoDate,
  end: IsoDate,
): IsoDate {
  let out = end;
  for (const r of reserves) {
    const years = taxYearsDue(r.parts, r.tax_year_start_month, today, end);
    const last = years[years.length - 1];
    if (last === undefined) continue;
    const yearEnd = taxYearRange(last, r.tax_year_start_month).end;
    if (yearEnd > out) out = yearEnd;
  }
  return out;
}

/** What the forecast needs to know about one part. */
export interface ReservePartState {
  id: string;
  label: string;
  rate_bp: number;
  due_dates: DueDate[];
  /** Payments per tax year. */
  paid: Record<number, number>;
}

export interface ReserveFlowsInput {
  reserve: { id: string; name: string; tax_year_start_month: number; paid_from?: ReservePaidFrom };
  parts: ReservePartState[];
  today: IsoDate;
  /** The window's last day: installments of every tax year with a due date up to it. */
  end: IsoDate;
  /** Net income of each tax year to date (through today or the year's end); 0 if left out. */
  actual: Record<number, number>;
  /** The scenario's net income effects (from the flows after overrides). */
  pnl: PnlPoint[];
}

/**
 * The reserve's installments for the forecast (firmness `reserve`), for every tax year with a due
 * date from today to `end` (see `yearInstallments`): the target follows the actuals plus the
 * scenario's projection through each due date. Zero amounts are left out. The flow ids carry the
 * part and tax year (`res:<part>:<year>:<date>`), and `target` names the part and date for
 * overrides. A reserve paid personally gives off-balance flows: listed, not counted.
 */
export function reserveFlows(input: ReserveFlowsInput): Flow[] {
  const { reserve, today } = input;
  const start = reserve.tax_year_start_month;
  const personal = reserve.paid_from === "personal";
  const flows: Flow[] = [];
  for (const y of taxYearsDue(input.parts, start, today, input.end)) {
    const range = taxYearRange(y, start);
    const actual = input.actual[y] ?? 0;
    for (const p of input.parts) {
      const list = yearInstallments({
        dates: dueDatesFor(p, y, start).filter((d) => d <= input.end),
        asOf: today,
        paid: p.paid[y] ?? 0,
        targetThrough: (d) =>
          partTarget(projectedNetIncome({ range, today, actual, pnl: input.pnl, through: d }), p.rate_bp),
      });
      for (const it of list) {
        if (it.amount <= 0) continue;
        flows.push({
          id: `res:${p.id}:${y}:${it.date}`,
          date: it.date,
          amount: -it.amount,
          source: "reserve",
          ref: reserve.id,
          label: `${reserve.name}: ${p.label} (tax year ${y})${personal ? " (paid personally)" : ""}`,
          firmness: "reserve",
          target: { type: "reserve_part", id: p.id, date: it.date },
          tax_year: y,
          ...(personal ? { off_balance: true } : {}),
        });
      }
    }
  }
  return flows;
}

// ----------------------------------------------------------------------------- personal reserves

/**
 * Coverage of a part for a tax year when it is paid personally (R2, made order-aware by the owner on
 * 2026-12-03). A personal payment comes out of money already set aside as far as that reaches; any
 * part of it beyond what was held at the time is `extra` (see `paidBeyondSetAside`), paid from
 * elsewhere, and covers the target too. So `covered = max(set_aside + extra, paid)` (the two are
 * equal when `extra` is computed from the same rows), `uncovered = max(0, target − covered)`, and
 * `held = max(0, set_aside + extra − paid)` is set aside and not yet paid. With `extra = 0` this is
 * the original rule, `max(set_aside, paid)`.
 */
export function uncoveredFor(x: { target: number; set_aside: number; paid: number; extra?: number }) {
  const funded = x.set_aside + (x.extra ?? 0);
  const covered = Math.max(funded, x.paid);
  return {
    covered,
    uncovered: Math.max(0, x.target - covered),
    held: Math.max(0, funded - x.paid),
  };
}

/**
 * How much of a part's personal payments for a tax year came from somewhere other than what was set
 * aside: walk set-asides and payments in order (by date, then by when they were recorded); each
 * payment draws on what is held, and whatever it needs beyond that is extra. A payment made before
 * anything was set aside is all extra, so it isn't asked for again by later draws.
 */
export function paidBeyondSetAside(
  events: { date: IsoDate; recorded_at: string; kind: "set_aside" | "payment"; amount: number }[],
): number {
  const sorted = [...events].sort(
    (a, b) => a.date.localeCompare(b.date) || a.recorded_at.localeCompare(b.recorded_at),
  );
  let held = 0;
  let extra = 0;
  for (const e of sorted) {
    if (e.kind === "set_aside") held += e.amount;
    else {
      const fromHeld = Math.min(held, e.amount);
      held -= fromHeld;
      extra += e.amount - fromHeld;
    }
  }
  return extra;
}

/** One part and tax year a draw's tax share can go to. */
export interface TaxShareItem {
  part_id: string;
  tax_year: number;
  /** The part's next due date for the year, on or after the draw. */
  next_due: IsoDate;
  position: number;
  uncovered: number;
}

/**
 * Split a draw's tax share (R3): the total uncovered, at most `amount`, filled by the earliest next
 * due date first, then part position. Items with nothing to keep are left out.
 */
export function taxShare(
  items: TaxShareItem[],
  amount: number,
): { total: number; items: { part_id: string; tax_year: number; amount: number }[] } {
  const sorted = [...items].sort(
    (a, b) =>
      a.next_due.localeCompare(b.next_due) ||
      a.position - b.position ||
      a.part_id.localeCompare(b.part_id) ||
      a.tax_year - b.tax_year,
  );
  let left = Math.max(0, amount);
  const out: { part_id: string; tax_year: number; amount: number }[] = [];
  for (const it of sorted) {
    const take = Math.min(left, Math.max(0, it.uncovered));
    if (take <= 0) continue;
    out.push({ part_id: it.part_id, tax_year: it.tax_year, amount: take });
    left -= take;
  }
  return { total: out.reduce((s, x) => s + x.amount, 0), items: out };
}

/**
 * What each part of a personal reserve owes as of a draw on `date` and no set-aside or payment
 * covers (R3): for every tax year with a due date on or after `date`, the target as of `date`
 * (today's actuals plus the scenario's projection through `date`, never below the target as of
 * today) less what is covered (`uncoveredFor`). A date before today counts as today.
 */
export function catchUpItems(input: {
  tax_year_start_month: number;
  parts: (ReservePartState & {
    position: number;
    set_aside: Record<number, number>;
    /** Payments beyond what was set aside at the time, per tax year (`paidBeyondSetAside`). */
    extra?: Record<number, number>;
  })[];
  today: IsoDate;
  date: IsoDate;
  actual: Record<number, number>;
  pnl: PnlPoint[];
}): TaxShareItem[] {
  const { today } = input;
  const start = input.tax_year_start_month;
  const at = input.date < today ? today : input.date;
  const out: TaxShareItem[] = [];
  for (let y = taxYearOf(today, start) - 2; y <= taxYearOf(at, start); y++) {
    const range = taxYearRange(y, start);
    const actual = input.actual[y] ?? 0;
    const projected = projectedNetIncome({ range, today, actual, pnl: input.pnl, through: at });
    for (const p of input.parts) {
      const next = dueDatesFor(p, y, start).find((d) => d >= at);
      if (!next) continue;
      const target = Math.max(partTarget(projected, p.rate_bp), partTarget(actual, p.rate_bp));
      const { uncovered } = uncoveredFor({
        target,
        set_aside: p.set_aside[y] ?? 0,
        paid: p.paid[y] ?? 0,
        extra: p.extra?.[y] ?? 0,
      });
      out.push({ part_id: p.id, tax_year: y, next_due: next, position: p.position, uncovered });
    }
  }
  return out;
}

/**
 * What business reserves still owe now that the forecast window doesn't pay: for each part,
 * `max(0, (target − paid) − Σ its current-year reserve outflows in the window)`, where the current
 * year is the part's `tax_year`. Pass the flows after overrides, so an excluded or shifted
 * installment counts as not in the window. A flow dated before today counts (the forecast moves it
 * to today).
 */
export function reservesNotInWindow(
  parts: { id: string; tax_year: number; target: number; paid: number }[],
  flows: Flow[],
  end: IsoDate,
): number {
  let total = 0;
  for (const p of parts) {
    const inWindow = flows
      .filter(
        (f) =>
          f.source === "reserve" &&
          f.target?.type === "reserve_part" &&
          f.target.id === p.id &&
          f.tax_year === p.tax_year &&
          f.date <= end,
      )
      .reduce((s, f) => s - f.amount, 0);
    total += Math.max(0, p.target - p.paid - inWindow);
  }
  return total;
}
