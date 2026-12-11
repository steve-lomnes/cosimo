/**
 * Credit memos on one invoice (#149): the entry they post, the invoice's balance and status, the
 * open-balance guard (with what waits in review for assistants), review approval and rejection,
 * removal, cash basis, and A/R aging.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActorInfo } from "../src/services/actor.ts";
import { issueCreditMemoTx, removeCreditMemoTx } from "../src/services/credit-memos.ts";
import { recordPaymentTx } from "../src/services/documents.ts";
import {
  type Client,
  createOrg,
  createTestEnv,
  DB_MODE,
  login,
  type TestEnv,
  tokenClient,
} from "./harness.ts";

let env: TestEnv;
let owner: Client;
let orgId: string;
let acct: Record<string, string>;
let customer: string;
const base = () => `/api/v1/orgs/${orgId}`;
const mcp = (): ActorInfo => ({ actor: "mcp", role: "owner", userId: owner.userId, proposeOnly: true });

async function newInvoice(amount: number, opts: { date?: string; post?: boolean; o?: string } = {}) {
  const b = opts.o ? `/api/v1/orgs/${opts.o}` : base();
  const r = await owner.json("POST", `${b}/invoices`, {
    customer_id: customer,
    issue_date: opts.date ?? "2026-03-01",
    lines: [{ description: "Work", quantity_milli: 1000, unit_price: amount, account_id: acct["4000"] }],
  });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  if (opts.post !== false) {
    const f = await owner.json("POST", `${b}/invoices/${r.body.id}/finalize`, {});
    if (f.status !== 200) throw new Error(JSON.stringify(f.body));
  }
  return r.body as { id: string; number: string };
}

async function pay(invoiceId: string, amount: number, date = "2026-03-10") {
  const r = await owner.json("POST", `${base()}/payments`, {
    direction: "received",
    contact_id: customer,
    date,
    amount,
    account_id: acct["1000"],
    applications: [{ document_id: invoiceId, amount }],
  });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body;
}

const credit = (invoiceId: string, body: Record<string, unknown>) =>
  owner.json("POST", `${base()}/invoices/${invoiceId}/credit-memos`, { date: "2026-03-12", ...body });
const removeMemo = (invoiceId: string, memoId: string, body: Record<string, unknown> = {}) =>
  owner.json("POST", `${base()}/invoices/${invoiceId}/credit-memos/${memoId}/remove`, body);
const getInvoice = async (id: string) => (await owner.json("GET", `${base()}/invoices/${id}`)).body;
const getEntry = async (id: string) => (await owner.json("GET", `${base()}/entries/${id}`)).body;
const errCode = (r: { body: any }) => r.body?.error?.code ?? r.body?.code;

/** Propose a memo as an AI assistant would (MCP: always review, pending items count). */
async function propose(invoiceId: string, amount: number, date = "2026-03-12") {
  const h = await env.ctx.orgs.mustOpen(orgId);
  return h.write((tx) =>
    issueCreditMemoTx(
      tx,
      orgId,
      mcp(),
      invoiceId,
      { date, amount, reason: "Proposed" },
      { requireReview: "Assistant proposal", rationale: "Test", countPending: true },
    ),
  );
}

beforeAll(async () => {
  env = await createTestEnv();
  owner = await login(env, "credit-owner@example.com");
  orgId = await createOrg(env, owner, "Credit Co", { basis: "accrual" });
  acct = Object.fromEntries(
    (await owner.json("GET", `${base()}/accounts`)).body.data.map((a: any) => [a.code, a.id]),
  );
  customer = (await owner.json("POST", `${base()}/contacts`, { kind: "customer", name: "Globex" })).body.id;
});
afterAll(async () => {
  await env.close();
});

describe(`credit memos (${DB_MODE})`, () => {
  test("a short payment closed by a memo: paid, nothing due, Dr Refunds and Allowances / Cr A/R", async () => {
    const inv = await newInvoice(103_000);
    await pay(inv.id, 100_000);
    expect(await getInvoice(inv.id)).toMatchObject({ status: "partial", balance_due: 3_000 });
    const r = await credit(inv.id, { amount: 3_000, reason: "Card fee waived" });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("posted");
    expect(r.body.review).toBeNull();
    expect(r.body.invoice).toMatchObject({
      status: "paid",
      amount_paid: 100_000,
      amount_credited: 3_000,
      balance_due: 0,
    });
    expect(r.body.credit_memo).toMatchObject({
      amount: 3_000,
      account_id: acct["4050"],
      account_name: "Refunds and Allowances",
      reason: "Card fee waived",
      entry_status: "posted",
      voided_at: null,
      invoice_number: inv.number,
      customer_name: "Globex",
    });
    expect(r.body.invoice.credit_memos).toHaveLength(1);
    const e = await getEntry(r.body.credit_memo.entry_id);
    expect(e).toMatchObject({
      source_type: "credit_memo",
      source_id: r.body.credit_memo.id,
      date: "2026-03-12",
      memo: `Credit memo on ${inv.number} · Card fee waived`,
    });
    expect(e.lines.map((l: any) => [l.account_id, l.amount, l.contact_id])).toEqual([
      [acct["4050"], 3_000, customer],
      [acct["1200"], -3_000, customer],
    ]);
    const tb = (await owner.json("GET", `${base()}/reports/trial_balance?as_of=2026-12-31`)).body;
    for (const v of Object.values(tb.checks)) expect(v).toBe(0);
    expect((await owner.json("POST", `${base()}/verify`)).body.ok).toBe(true);
    // A paid invoice offers no further memo.
    expect(errCode(await credit(inv.id, { amount: 1 }))).toBe("over_applied");
  });

  test("over-crediting, draft and void invoices, bad accounts and dates are refused", async () => {
    const inv = await newInvoice(10_000);
    const over = await credit(inv.id, { amount: 10_001 });
    expect(over.status).toBe(422);
    expect(errCode(over)).toBe("over_applied");
    await pay(inv.id, 4_000);
    expect(errCode(await credit(inv.id, { amount: 6_001 }))).toBe("over_applied");
    expect(errCode(await credit(inv.id, { amount: 1_000, account_id: acct["1000"] }))).toBe(
      "invalid_account",
    );
    expect(errCode(await credit(inv.id, { amount: 1_000, date: "2026-02-01" }))).toBe("invalid_date");
    // An expense account works as well as an income one.
    const ok = await credit(inv.id, { amount: 1_000, account_id: acct["6000"] });
    expect(ok.body.credit_memo.account_id).toBe(acct["6000"]);
    expect(ok.body.invoice).toMatchObject({ status: "partial", balance_due: 5_000 });
    // Payments can't over-apply a partly credited invoice either.
    const payOver = await owner.json("POST", `${base()}/payments`, {
      direction: "received",
      contact_id: customer,
      date: "2026-03-15",
      amount: 6_000,
      account_id: acct["1000"],
      applications: [{ document_id: inv.id, amount: 6_000 }],
    });
    expect(errCode(payOver)).toBe("over_applied");

    const draft = await newInvoice(5_000, { post: false });
    expect(errCode(await credit(draft.id, { amount: 1_000 }))).toBe("document_not_open");
    const voided = await newInvoice(5_000);
    await owner.json("POST", `${base()}/invoices/${voided.id}/void`, {});
    expect(errCode(await credit(voided.id, { amount: 1_000 }))).toBe("document_not_open");
  });

  test("for an assistant, payments and memos waiting in review count against the open balance", async () => {
    const inv = await newInvoice(10_000);
    const h = await env.ctx.orgs.mustOpen(orgId);
    await h.write((tx) =>
      recordPaymentTx(
        tx,
        orgId,
        mcp(),
        {
          direction: "received",
          contact_id: customer,
          date: "2026-03-05",
          amount: 6_000,
          account_id: acct["1000"]!,
          applications: [{ document_id: inv.id, amount: 6_000 }],
        },
        { countPending: true },
      ),
    );
    await expect(propose(inv.id, 4_001)).rejects.toMatchObject({ code: "over_applied" });
    const first = await propose(inv.id, 3_000);
    expect(first.result.entry.status).toBe("pending_review");
    await expect(propose(inv.id, 1_001)).rejects.toMatchObject({ code: "over_applied" });
    // A person's memo isn't held back by what an assistant proposed.
    expect((await credit(inv.id, { amount: 4_000 })).status).toBe(200);
  });

  test("a proposed memo waits in review; approval credits, rejection removes, approval re-checks the balance", async () => {
    const inv = await newInvoice(10_000);
    const a = await propose(inv.id, 4_000);
    expect(a.result.reviewItemId).toBeTruthy();
    let v = await getInvoice(inv.id);
    expect(v).toMatchObject({ status: "sent", amount_credited: 0, balance_due: 10_000 });
    expect(v.credit_memos[0]).toMatchObject({ entry_status: "pending_review", voided_at: null });
    const item = (await owner.json("GET", `${base()}/review/${a.result.reviewItemId}`)).body;
    expect(item.item_type).toBe("journal_entry");
    expect(item.payload.credit_memo).toMatchObject({
      invoice_number: inv.number,
      customer_name: "Globex",
      amount: 4_000,
      account_name: "Refunds and Allowances",
    });
    // The held entry can't be edited from the review queue: the memo drives it.
    const edited = await owner.json("POST", `${base()}/review/${a.result.reviewItemId}/approve`, {
      edit: { memo: "changed" },
    });
    expect(errCode(edited)).toBe("document_entry");
    expect((await owner.json("POST", `${base()}/review/${a.result.reviewItemId}/approve`, {})).status).toBe(
      200,
    );
    expect(await getInvoice(inv.id)).toMatchObject({
      status: "partial",
      amount_credited: 4_000,
      balance_due: 6_000,
    });

    const b = await propose(inv.id, 6_000);
    await owner.json("POST", `${base()}/review/${b.result.reviewItemId}/reject`, { note: "no" });
    v = await getInvoice(inv.id);
    expect(v).toMatchObject({ status: "partial", amount_credited: 4_000, balance_due: 6_000 });
    expect(v.credit_memos.find((m: any) => m.id === b.memo.id).voided_at).toBeTruthy();

    const c = await propose(inv.id, 6_000);
    await pay(inv.id, 6_000, "2026-03-13");
    const refused = await owner.json("POST", `${base()}/review/${c.result.reviewItemId}/approve`, {});
    expect(refused.status).toBe(409);
    expect(errCode(refused)).toBe("over_applied");
    expect(await getInvoice(inv.id)).toMatchObject({
      status: "paid",
      amount_credited: 4_000,
      balance_due: 0,
    });

    // Removing a memo still in review rejects it.
    const removed = await removeMemo(inv.id, c.memo.id);
    expect(removed.status).toBe(200);
    expect(removed.body.credit_memos.find((m: any) => m.id === c.memo.id)).toMatchObject({
      entry_status: "rejected",
    });
    expect((await owner.json("GET", `${base()}/review/${c.result.reviewItemId}`)).body.status).toBe(
      "rejected",
    );
    expect((await owner.json("POST", `${base()}/verify`)).body.ok).toBe(true);
  });

  test("a propose-only API token's memo waits in review", async () => {
    const inv = await newInvoice(8_000);
    const t = await owner.json("POST", "/api/v1/tokens", {
      org_id: orgId,
      name: "assistant",
      role: "bookkeeper",
      propose_only: true,
    });
    const tc = tokenClient(env, t.body.token);
    const r = await tc.json("POST", `${base()}/invoices/${inv.id}/credit-memos`, {
      date: "2026-03-12",
      amount: 2_000,
    });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("pending_review");
    expect(r.body.invoice).toMatchObject({ status: "sent", amount_credited: 0 });
    // Only people remove memos.
    expect(
      (await tc.json("POST", `${base()}/invoices/${inv.id}/credit-memos/${r.body.credit_memo.id}/remove`, {}))
        .status,
    ).toBe(403);
  });

  test("removing a memo reverses its entry and reopens the balance; a credited invoice can't be voided", async () => {
    const inv = await newInvoice(20_000);
    const r = await credit(inv.id, { amount: 20_000, reason: "Goodwill" });
    expect(r.body.invoice.status).toBe("paid");
    const memo = r.body.credit_memo;

    const v = await owner.json("POST", `${base()}/invoices/${inv.id}/void`, {});
    expect(v.status).toBe(409);
    expect(errCode(v)).toBe("has_credits");
    expect(v.body.error?.message ?? v.body.message).toContain(
      "Remove the credit memos on this invoice first.",
    );

    const h = await env.ctx.orgs.mustOpen(orgId);
    await expect(h.write((tx) => removeCreditMemoTx(tx, orgId, mcp(), memo.id))).rejects.toMatchObject({
      status: 403,
    });

    const removed = await removeMemo(inv.id, memo.id, { date: "2026-03-20" });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ status: "sent", amount_credited: 0, balance_due: 20_000 });
    expect(removed.body.credit_memos[0].voided_at).toBeTruthy();
    const e = await getEntry(memo.entry_id);
    expect(e.reversed_by_entry_id).toBeTruthy();
    const rev = await getEntry(e.reversed_by_entry_id);
    expect(rev).toMatchObject({ date: "2026-03-20", source_type: "credit_memo", status: "posted" });
    expect(errCode(await removeMemo(inv.id, memo.id))).toBe("invalid_state");
    // Another invoice's path doesn't reach this memo.
    const other = await newInvoice(1_000);
    expect((await removeMemo(other.id, memo.id)).status).toBe(404);

    // With the memo removed the invoice can be voided.
    expect((await owner.json("POST", `${base()}/invoices/${inv.id}/void`, {})).body.status).toBe("void");
    expect((await owner.json("POST", `${base()}/verify`)).body.ok).toBe(true);
  });

  test("the memo's entry can't be reversed or replaced from the entries routes", async () => {
    const inv = await newInvoice(5_000);
    const r = await credit(inv.id, { amount: 500 });
    const id = r.body.credit_memo.entry_id;
    const rev = await owner.json("POST", `${base()}/entries/${id}/reverse`, {});
    expect(rev.status).toBe(409);
    expect(errCode(rev)).toBe("document_entry");
    const rep = await owner.json("POST", `${base()}/entries/${id}/replace`, {
      date: "2026-03-12",
      lines: [
        { account_id: acct["4050"], amount: 400 },
        { account_id: acct["1200"], amount: -400 },
      ],
    });
    expect(rep.status).toBe(409);
    expect(errCode(rep)).toBe("document_entry");
  });

  test("Refunds and Allowances is created when the chart has none", async () => {
    const bare = await createOrg(env, owner, "Bare Co", { coa_template: "minimal" });
    const b = `/api/v1/orgs/${bare}`;
    const accounts = (await owner.json("GET", `${b}/accounts`)).body.data;
    const income = accounts.find((a: any) => a.type === "income");
    expect(accounts.some((a: any) => /refunds and allowances/i.test(a.name))).toBe(false);
    const cust = (await owner.json("POST", `${b}/contacts`, { kind: "customer", name: "Initech" })).body.id;
    const inv = (
      await owner.json("POST", `${b}/invoices`, {
        customer_id: cust,
        issue_date: "2026-03-01",
        lines: [{ description: "x", unit_price: 1_000, account_id: income.id }],
      })
    ).body;
    await owner.json("POST", `${b}/invoices/${inv.id}/finalize`, {});
    const r = await owner.json("POST", `${b}/invoices/${inv.id}/credit-memos`, {
      date: "2026-03-02",
      amount: 100,
    });
    expect(r.status).toBe(200);
    expect(r.body.credit_memo.account_name).toBe("Refunds and Allowances");
    const created = (await owner.json("GET", `${b}/accounts`)).body.data.find(
      (a: any) => a.id === r.body.credit_memo.account_id,
    );
    expect(created).toMatchObject({ type: "income", code: "4050" });
  });
});

describe(`credit memos on reports (${DB_MODE})`, () => {
  let cashOrg: string;
  let c: Record<string, string>;
  let cust: string;
  const cb = () => `/api/v1/orgs/${cashOrg}`;
  const line = (r: any, label: string) => r.lines.find((l: any) => l.label === label)?.values[0] ?? 0;
  const acctLine = (r: any, id: string) => r.lines.find((l: any) => l.accountId === id)?.values[0] ?? 0;

  beforeAll(async () => {
    cashOrg = await createOrg(env, owner, "Credit Cash Co", { basis: "cash" });
    c = Object.fromEntries(
      (await owner.json("GET", `${cb()}/accounts`)).body.data.map((a: any) => [a.code, a.id]),
    );
    cust = (await owner.json("POST", `${cb()}/contacts`, { kind: "customer", name: "Acme" })).body.id;
    const inv = (
      await owner.json("POST", `${cb()}/invoices`, {
        customer_id: cust,
        issue_date: "2026-04-01",
        due_date: "2026-04-30",
        lines: [
          { description: "A", unit_price: 60_000, account_id: c["4000"] },
          { description: "B", unit_price: 40_000, account_id: c["4010"] },
        ],
      })
    ).body;
    await owner.json("POST", `${cb()}/invoices/${inv.id}/finalize`, {});
    await owner.json("POST", `${cb()}/payments`, {
      direction: "received",
      contact_id: cust,
      date: "2026-05-05",
      amount: 90_000,
      account_id: c["1000"],
      applications: [{ document_id: inv.id, amount: 90_000 }],
    });
    const r = await owner.json("POST", `${cb()}/invoices/${inv.id}/credit-memos`, {
      date: "2026-05-10",
      amount: 10_000,
      reason: "Short paid",
    });
    expect(r.body.invoice.status).toBe("paid");
  });

  test("cash basis shows neither the memo nor the credited income; accrual shows both; both tie out", async () => {
    const q = (basis: string) =>
      `${cb()}/reports/profit_and_loss?from=2026-01-01&to=2026-12-31&basis=${basis}`;
    const acc = (await owner.json("GET", q("accrual"))).body;
    const cash = (await owner.json("GET", q("cash"))).body;
    expect(acctLine(acc, c["4050"]!)).toBe(-10_000);
    expect(line(acc, "Total Income")).toBe(90_000);
    expect(acctLine(cash, c["4050"]!)).toBe(0);
    // Only the 90,000 received is income on the cash basis, split across the invoice's lines.
    expect(line(cash, "Total Income")).toBe(90_000);
    expect(acctLine(cash, c["4000"]!)).toBe(54_000);
    expect(acctLine(cash, c["4010"]!)).toBe(36_000);
    for (const basis of ["cash", "accrual"]) {
      for (const key of ["trial_balance", "balance_sheet", "profit_and_loss"]) {
        const r = (
          await owner.json(
            "GET",
            `${cb()}/reports/${key}?from=2026-01-01&to=2026-12-31&as_of=2026-12-31&basis=${basis}`,
          )
        ).body;
        for (const v of Object.values(r.checks)) expect(v).toBe(0);
      }
      const bs = (await owner.json("GET", `${cb()}/reports/balance_sheet?as_of=2026-12-31&basis=${basis}`))
        .body;
      expect(acctLine(bs, c["1200"]!)).toBe(0);
    }
  });

  test("A/R aging counts a memo only from its date, and not after it is removed", async () => {
    const acme = async (asOf: string) =>
      (await owner.json("GET", `${cb()}/reports/ar_aging?as_of=${asOf}`)).body.lines
        .find((l: any) => l.label === "Acme")
        ?.values.at(-1) ?? 0;
    expect(await acme("2026-05-07")).toBe(10_000);
    expect(await acme("2026-05-10")).toBe(0);
    const inv = (await owner.json("GET", `${cb()}/invoices?customer_id=${cust}`)).body.data[0];
    const memo = inv.credit_memos[0];
    await owner.json("POST", `${cb()}/invoices/${inv.id}/credit-memos/${memo.id}/remove`, {
      date: "2026-06-01",
    });
    expect(await acme("2026-05-20")).toBe(0);
    expect(await acme("2026-06-01")).toBe(10_000);
  });
});
