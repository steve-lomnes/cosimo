import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Client, createOrg, createTestEnv, DB_MODE, login, type TestEnv } from "./harness.ts";

let env: TestEnv;
let owner: Client;
let orgId: string;
let acct: Record<string, string>;
let customer: string;
let vendor: string;
let checking: { id: string };
const base = () => `/api/v1/orgs/${orgId}`;

/** Fetch a CSV export and split it into header and rows (no quoted newlines in these fixtures). */
async function exportCsv(list: string, query = "") {
  const res = await owner.req("GET", `${base()}/exports/${list}${query ? `?${query}` : ""}`);
  const text = await res.text();
  const [header, ...rows] = text.split("\r\n").filter(Boolean);
  return { res, text, header: header ?? "", rows };
}

const CHECKING_CSV = `Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #
CREDIT,01/07/2026,"CLIENT PAYMENT ACME CORP",2400.00,ACH_CREDIT,3445.01,
DEBIT,01/12/2026,"STARBUCKS STORE 12345",-6.75,DEBIT_CARD,2938.26,
`;

beforeAll(async () => {
  env = await createTestEnv();
  owner = await login(env, "export-owner@example.com");
  orgId = await createOrg(env, owner, "Export Co", { basis: "accrual" });
  acct = Object.fromEntries(
    (await owner.json("GET", `${base()}/accounts`)).body.data.map((a: any) => [a.code, a.id]),
  );
  customer = (
    await owner.json("POST", `${base()}/contacts`, { kind: "customer", name: "=Globex", email: "g@x.test" })
  ).body.id;
  vendor = (
    await owner.json("POST", `${base()}/contacts`, {
      kind: "vendor",
      name: "Initech",
      is_1099_vendor: true,
      tax_id_last4: "4321",
    })
  ).body.id;
  checking = (
    await owner.json("POST", `${base()}/bank-accounts`, {
      name: "Checking",
      kind: "checking",
      ledger_account_id: acct["1000"],
    })
  ).body;
  await owner.json("POST", `${base()}/bank-accounts/${checking.id}/import`, {
    filename: "chase.csv",
    content: CHECKING_CSV,
  });
});
afterAll(async () => {
  await env.close();
});

describe(`list CSV exports (${DB_MODE})`, () => {
  test("entries", async () => {
    await owner.json("POST", `${base()}/entries`, {
      date: "2026-01-10",
      memo: "Sale; with, comma",
      lines: [
        { account_id: acct["1000"], amount: 12345 },
        { account_id: acct["4000"], amount: -12345 },
      ],
    });
    await owner.json("POST", `${base()}/entries`, {
      date: "2026-02-10",
      memo: "Later",
      lines: [
        { account_id: acct["1000"], amount: 500 },
        { account_id: acct["4000"], amount: -500 },
      ],
    });
    const all = await exportCsv("entries");
    expect(all.res.status).toBe(200);
    expect(all.res.headers.get("content-type")).toContain("text/csv");
    expect(all.res.headers.get("content-disposition")).toMatch(/filename="entries-\d{4}-\d{2}-\d{2}\.csv"/);
    expect(all.header).toBe("date,number,memo,accounts,source,status,amount,reversed,id");
    expect(all.rows).toHaveLength(2);
    expect(all.rows[1]).toContain('2026-01-10,1,"Sale; with, comma"');
    expect(all.rows[1]).toContain("123.45");
    expect(all.rows[0]).toContain("5.00");
    const filtered = await exportCsv("entries", "from=2026-02-01");
    expect(filtered.rows).toHaveLength(1);
    expect(filtered.rows[0]).toContain("Later");
    // With an account filter the amount is that account's net.
    const byAcct = await exportCsv("entries", `account_id=${acct["4000"]}&from=2026-02-01`);
    expect(byAcct.rows[0]).toContain("-5.00");
  });

  test("entries beyond one page are all exported", async () => {
    for (let i = 0; i < 505; i++) {
      const r = await owner.json("POST", `${base()}/entries`, {
        date: "2026-03-01",
        memo: `bulk ${i}`,
        lines: [
          { account_id: acct["1000"], amount: 100 },
          { account_id: acct["4000"], amount: -100 },
        ],
      });
      if (r.status !== 201) throw new Error(JSON.stringify(r.body));
    }
    const r = await exportCsv("entries", "q=bulk");
    expect(r.rows).toHaveLength(505);
  });

  test("bank transactions", async () => {
    const r = await exportCsv("bank-transactions");
    expect(r.res.status).toBe(200);
    expect(r.res.headers.get("content-type")).toContain("text/csv");
    expect(r.header).toBe("date,bank_account,payee,description,amount,status,pending,entry_id,id");
    expect(r.rows).toHaveLength(2);
    expect(r.text).toContain("2026-01-12,Checking");
    expect(r.text).toContain("-6.75");
    expect(r.text).toContain("2400.00");
    const f = await exportCsv("bank-transactions", "q=starbucks");
    expect(f.rows).toHaveLength(1);
  });

  test("contacts, with a formula-looking name neutralized", async () => {
    const r = await exportCsv("contacts");
    expect(r.res.status).toBe(200);
    expect(r.res.headers.get("content-type")).toContain("text/csv");
    expect(r.header).toBe("name,kind,email,phone,is_1099_vendor,tax_id_last4,archived,id");
    expect(r.rows).toHaveLength(2);
    expect(r.text).toContain("Initech,vendor,,,yes,4321");
    expect(r.text).not.toMatch(/^=Globex/m);
    expect(r.text).toMatch(/'=Globex/);
    const v = await exportCsv("contacts", "kind=vendor");
    expect(v.rows).toHaveLength(1);
  });

  test("invoices", async () => {
    const inv = await owner.json("POST", `${base()}/invoices`, {
      customer_id: customer,
      issue_date: "2026-01-10",
      lines: [{ description: "Work", quantity_milli: 1000, unit_price: 100_000, account_id: acct["4000"] }],
    });
    await owner.json("POST", `${base()}/invoices/${inv.body.id}/finalize`, {});
    await owner.json("POST", `${base()}/invoices`, {
      customer_id: customer,
      issue_date: "2026-02-10",
      lines: [{ description: "More", quantity_milli: 1000, unit_price: 5_000, account_id: acct["4000"] }],
    });
    const r = await exportCsv("invoices");
    expect(r.res.status).toBe(200);
    expect(r.res.headers.get("content-type")).toContain("text/csv");
    expect(r.header).toBe("number,customer,date,due_date,status,total,balance,id");
    expect(r.rows).toHaveLength(2);
    expect(r.text).toContain("INV-1001,");
    expect(r.text).toContain("2026-01-10,2026-02-09,sent,1000.00,1000.00");
    const open = await exportCsv("invoices", "open=true");
    expect(open.rows).toHaveLength(1);
    const draft = await exportCsv("invoices", "status=draft");
    expect(draft.rows).toHaveLength(1);
    expect(draft.rows[0]).toContain("50.00");
  });

  test("bills", async () => {
    await owner.json("POST", `${base()}/bills`, {
      vendor_id: vendor,
      bill_number: "A-77",
      issue_date: "2026-03-01",
      lines: [{ description: "Contract", amount: 90_000, account_id: acct["6000"] ?? acct["5000"] }],
    });
    await owner.json("POST", `${base()}/bills`, {
      vendor_id: vendor,
      bill_number: "A-78",
      issue_date: "2026-04-01",
      draft: true,
      lines: [{ description: "Draft", amount: 1_000, account_id: acct["6000"] ?? acct["5000"] }],
    });
    const r = await exportCsv("bills");
    expect(r.res.status).toBe(200);
    expect(r.res.headers.get("content-type")).toContain("text/csv");
    expect(r.header).toBe("vendor,bill_number,date,due_date,status,total,balance,id");
    expect(r.rows).toHaveLength(2);
    expect(r.text).toContain("Initech,A-77,2026-03-01");
    expect(r.text).toContain("900.00,900.00");
    const d = await exportCsv("bills", "status=draft");
    expect(d.rows).toHaveLength(1);
    expect(d.rows[0]).toContain("A-78");
  });
});
