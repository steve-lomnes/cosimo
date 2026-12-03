/** File exports for non-financial reports (SPEC §9): audit log and reconciliation reports; SMTP test. */
import { org, system } from "@cosimo/db";
import { centsToDecimal, ENTRY_STATUSES, today } from "@cosimo/shared";
import { createRoute } from "@hono/zod-openapi";
import { and, asc, gte, inArray, lte } from "drizzle-orm";
import { renderReportPdf } from "../../pdf/index.ts";
import { listAccounts } from "../../services/accounts.ts";
import { listBankAccounts, listBankTxns, type TxnBucket } from "../../services/banking.ts";
import { listContacts } from "../../services/contacts.ts";
import {
  type BillView,
  type InvoiceView,
  listBills,
  listInvoices,
  openDocuments,
} from "../../services/documents.ts";
import { type EntryView, listEntries } from "../../services/ledger.ts";
import type { Mailer } from "../../services/mailer.ts";
import { payLinker } from "../../services/online-payments.ts";
import { reconciliationFiles } from "../../services/reconcile.ts";
import { csvCell } from "../../services/reports.ts";
import { ApiError } from "../errors.ts";
import { requireAdmin, requireRole } from "../middleware.ts";
import {
  bearerSecurity,
  errorResponses,
  Id,
  IsoDate,
  json,
  jsonBody,
  newRouter,
  OkSchema,
  OrgParams,
  z,
} from "../openapi.ts";

const fileResponse = {
  200: {
    content: {
      "text/csv": { schema: z.string() },
      "application/pdf": { schema: z.string().openapi({ format: "binary" }) },
    },
    description: "File",
  },
  ...errorResponses,
};

const csvResponse = {
  200: { content: { "text/csv": { schema: z.string() } }, description: "CSV file" },
  ...errorResponses,
};

/** Most rows a list export returns, like the audit export. */
const EXPORT_CAP = 50_000;

const csvHeaders = (list: string) => ({
  "content-type": "text/csv; charset=utf-8",
  "content-disposition": `attachment; filename="${list}-${today()}.csv"`,
});

const yes = (b: boolean) => (b ? "yes" : "");
const money = (cents: number) => centsToDecimal(cents);

/** Follow a cursor-paged list to the end (or the cap). */
async function allPages<T>(
  page: (cursor: string | null) => Promise<{ data: T[]; next_cursor: string | null }>,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  do {
    const r = await page(cursor);
    out.push(...r.data);
    cursor = r.next_cursor;
  } while (cursor && out.length < EXPORT_CAP);
  return out.slice(0, EXPORT_CAP);
}

function csv(rows: (string | number | null)[][]) {
  return `${rows.map((r) => r.map((v) => csvCell(v == null ? "" : String(v))).join(",")).join("\r\n")}\r\n`;
}

export function exportRoutes() {
  const r = newRouter();

  r.openapi(
    createRoute({
      method: "get",
      path: "/orgs/{orgId}/audit/export",
      tags: ["Reports"],
      summary: "Audit log report (CSV or PDF) for a date range (accountant or higher)",
      security: bearerSecurity,
      request: {
        params: OrgParams,
        query: z.object({
          from: IsoDate.optional(),
          to: IsoDate.optional(),
          format: z.enum(["csv", "pdf"]).default("csv"),
        }),
      },
      responses: fileResponse,
    }),
    async (c) => {
      const o = requireRole(c, "accountant");
      const q = c.req.valid("query");
      const conds = [];
      if (q.from) conds.push(gte(org.auditLog.at, `${q.from}T00:00:00`));
      if (q.to) conds.push(lte(org.auditLog.at, `${q.to}T23:59:59.999Z`));
      const rows = await o.handle.db
        .select()
        .from(org.auditLog)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(asc(org.auditLog.seq))
        .limit(50_000)
        .all();
      const userIds = [...new Set(rows.map((x) => x.userId).filter((x): x is string => Boolean(x)))];
      const users = userIds.length
        ? await c
            .get("ctx")
            .system.db.select({ id: system.users.id, email: system.users.email })
            .from(system.users)
            .where(inArray(system.users.id, userIds))
            .all()
        : [];
      const email = new Map(users.map((u) => [u.id, u.email]));
      const table = rows.map((x) => [
        x.seq,
        x.at,
        x.actor,
        x.userId ? (email.get(x.userId) ?? x.userId) : "",
        x.action,
        x.targetType ?? "",
        x.targetId ?? "",
        x.hash,
      ]);
      const name = `audit-log-${q.from ?? "start"}-${q.to ?? "now"}`;
      if (q.format === "pdf") {
        const reg = await c.get("ctx").orgs.get(o.id);
        const pdf = await renderReportPdf({
          title: "Audit Log",
          orgName: reg?.name ?? "",
          subtitle: `${q.from ?? "Beginning"} to ${q.to ?? "today"}`,
          currency: "USD",
          landscape: true,
          columns: [
            { label: "#" },
            { label: "When" },
            { label: "Actor" },
            { label: "User" },
            { label: "Action" },
            { label: "Target" },
            { label: "Hash" },
          ],
          rows: table.map((t) => ({
            kind: "row" as const,
            cells: [
              String(t[0]),
              String(t[1]).slice(0, 19).replace("T", " "),
              String(t[2]),
              String(t[3]),
              String(t[4]),
              `${t[5]} ${String(t[6]).slice(-8)}`.trim(),
              String(t[7]).slice(0, 16),
            ],
          })),
          footer: [`${rows.length} rows. Full hashes are in the CSV export.`],
        });
        return c.body(pdf as unknown as ArrayBuffer, 200, {
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename="${name}.pdf"`,
        });
      }
      return c.body(
        csv([["seq", "at", "actor", "user", "action", "target_type", "target_id", "hash"], ...table]),
        200,
        {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${name}.csv"`,
        },
      );
    },
  );

  // ------------------------------------------------------------------ list exports
  // Under /exports/ so the id routes of each list (`/entries/{entryId}`, ...) can't capture the name.
  const listTags = ["Exports"];

  r.openapi(
    createRoute({
      method: "get",
      path: "/orgs/{orgId}/exports/entries",
      tags: listTags,
      summary: "Journal entries as CSV, with the filters of the entry list",
      security: bearerSecurity,
      request: {
        params: OrgParams,
        query: z.object({
          status: z.string().optional().openapi({ description: "Comma-separated statuses" }),
          from: IsoDate.optional(),
          to: IsoDate.optional(),
          account_id: Id.optional(),
          source_type: z.string().optional(),
          q: z.string().max(200).optional(),
        }),
      },
      responses: csvResponse,
    }),
    async (c) => {
      const db = c.get("org").handle.db;
      const q = c.req.valid("query");
      const status = q.status
        ?.split(",")
        .map((s) => s.trim())
        .filter((s): s is (typeof ENTRY_STATUSES)[number] =>
          (ENTRY_STATUSES as readonly string[]).includes(s),
        );
      const entries: EntryView[] = await allPages((cursor) =>
        listEntries(db, {
          status,
          from: q.from,
          to: q.to,
          accountId: q.account_id,
          sourceType: q.source_type,
          q: q.q,
          limit: 500,
          cursor,
        }),
      );
      const names = new Map((await listAccounts(db)).map((a) => [a.id, a.name]));
      const rows = entries.map((e) => {
        const accounts = [...new Set(e.lines.map((l) => names.get(l.account_id) ?? l.account_id))];
        const amount = q.account_id
          ? e.lines.filter((l) => l.account_id === q.account_id).reduce((s, l) => s + l.amount, 0)
          : e.total;
        return [
          e.date,
          e.chain_seq,
          e.memo,
          accounts.join("; "),
          e.source_type,
          e.status,
          money(amount),
          yes(Boolean(e.reversed_by_entry_id)),
          e.id,
        ];
      });
      return c.body(
        csv([
          ["date", "number", "memo", "accounts", "source", "status", "amount", "reversed", "id"],
          ...rows,
        ]),
        200,
        csvHeaders("entries"),
      );
    },
  );

  r.openapi(
    createRoute({
      method: "get",
      path: "/orgs/{orgId}/exports/bank-transactions",
      tags: listTags,
      summary: "Bank transactions as CSV, with the filters of the bank transaction list",
      security: bearerSecurity,
      request: {
        params: OrgParams,
        query: z.object({
          bank_account_id: Id.optional(),
          status: z
            .string()
            .optional()
            .openapi({ description: "Comma-separated: new, categorized, matched, excluded" }),
          bucket: z
            .string()
            .optional()
            .openapi({ description: "Comma-separated: to_categorize, pending, categorized, excluded" }),
          q: z.string().max(200).optional(),
          has_receipt: z.enum(["true", "false"]).optional(),
          bank_changed: z.enum(["true", "false"]).optional(),
          from: IsoDate.optional(),
          to: IsoDate.optional(),
        }),
      },
      responses: csvResponse,
    }),
    async (c) => {
      const db = c.get("org").handle.db;
      const q = c.req.valid("query");
      const status = q.status
        ?.split(",")
        .map((s) => s.trim())
        .filter((s): s is "new" | "categorized" | "matched" | "excluded" =>
          ["new", "categorized", "matched", "excluded"].includes(s),
        );
      const bucket = q.bucket
        ?.split(",")
        .map((s) => s.trim())
        .filter((s): s is TxnBucket => ["to_categorize", "pending", "categorized", "excluded"].includes(s));
      const txns = await allPages((cursor) =>
        listBankTxns(db, {
          bankAccountId: q.bank_account_id,
          status,
          bucket,
          has_receipt: q.has_receipt === undefined ? undefined : q.has_receipt === "true",
          bank_changed: q.bank_changed === undefined ? undefined : q.bank_changed === "true",
          q: q.q,
          from: q.from,
          to: q.to,
          limit: 500,
          cursor,
        }),
      );
      const banks = new Map((await listBankAccounts(db)).map((b) => [b.id, b.name]));
      const rows = txns.map((t) => [
        t.date,
        banks.get(t.bank_account_id) ?? t.bank_account_id,
        t.payee,
        t.description,
        money(t.amount),
        t.status,
        yes(t.is_pending),
        t.entry_id,
        t.id,
      ]);
      return c.body(
        csv([
          ["date", "bank_account", "payee", "description", "amount", "status", "pending", "entry_id", "id"],
          ...rows,
        ]),
        200,
        csvHeaders("bank-transactions"),
      );
    },
  );

  r.openapi(
    createRoute({
      method: "get",
      path: "/orgs/{orgId}/exports/contacts",
      tags: listTags,
      summary: "Customers and vendors as CSV, with the filters of the contact list",
      security: bearerSecurity,
      request: {
        params: OrgParams,
        query: z.object({
          kind: z.enum(["customer", "vendor"]).optional(),
          q: z.string().max(200).optional(),
          include_archived: z.enum(["true", "false"]).optional(),
        }),
      },
      responses: csvResponse,
    }),
    async (c) => {
      const q = c.req.valid("query");
      const contacts = (
        await listContacts(c.get("org").handle.db, {
          kind: q.kind,
          q: q.q,
          includeArchived: q.include_archived === "true",
        })
      ).slice(0, EXPORT_CAP);
      const rows = contacts.map((k) => [
        k.name,
        k.kind,
        k.email,
        k.phone,
        yes(k.is_1099_vendor),
        k.tax_id_last4,
        yes(Boolean(k.archived_at)),
        k.id,
      ]);
      return c.body(
        csv([
          ["name", "kind", "email", "phone", "is_1099_vendor", "tax_id_last4", "archived", "id"],
          ...rows,
        ]),
        200,
        csvHeaders("contacts"),
      );
    },
  );

  r.openapi(
    createRoute({
      method: "get",
      path: "/orgs/{orgId}/exports/invoices",
      tags: listTags,
      summary: "Invoices as CSV, with the filters of the invoice list",
      security: bearerSecurity,
      request: {
        params: OrgParams,
        query: z.object({
          status: z.string().optional(),
          customer_id: Id.optional(),
          from: IsoDate.optional(),
          to: IsoDate.optional(),
          overdue: z.enum(["true", "false"]).optional(),
          open: z.enum(["true", "false"]).optional().openapi({ description: "Only sent or partially paid" }),
        }),
      },
      responses: csvResponse,
    }),
    async (c) => {
      const q = c.req.valid("query");
      const o = c.get("org");
      const db = o.handle.db;
      const link = await payLinker(c.get("ctx"), db, o.id);
      const invoices =
        q.open === "true"
          ? ((await openDocuments(db, "invoice", q.customer_id, link)) as InvoiceView[])
          : await listInvoices(
              db,
              {
                status: q.status?.split(",").filter(Boolean),
                customerId: q.customer_id,
                from: q.from,
                to: q.to,
                overdue: q.overdue === "true",
                limit: EXPORT_CAP,
              },
              link,
            );
      const rows = invoices.map((i) => [
        i.number,
        i.customer_name,
        i.issue_date,
        i.due_date,
        i.status,
        money(i.total),
        money(i.balance_due),
        i.id,
      ]);
      return c.body(
        csv([["number", "customer", "date", "due_date", "status", "total", "balance", "id"], ...rows]),
        200,
        csvHeaders("invoices"),
      );
    },
  );

  r.openapi(
    createRoute({
      method: "get",
      path: "/orgs/{orgId}/exports/bills",
      tags: listTags,
      summary: "Bills as CSV, with the filters of the bill list",
      security: bearerSecurity,
      request: {
        params: OrgParams,
        query: z.object({
          status: z.string().optional(),
          vendor_id: Id.optional(),
          from: IsoDate.optional(),
          to: IsoDate.optional(),
          open: z.enum(["true", "false"]).optional(),
        }),
      },
      responses: csvResponse,
    }),
    async (c) => {
      const q = c.req.valid("query");
      const db = c.get("org").handle.db;
      const bills =
        q.open === "true"
          ? ((await openDocuments(db, "bill", q.vendor_id)) as BillView[])
          : await listBills(db, {
              status: q.status?.split(",").filter(Boolean),
              vendorId: q.vendor_id,
              from: q.from,
              to: q.to,
              limit: EXPORT_CAP,
            });
      const rows = bills.map((b) => [
        b.vendor_name,
        b.bill_number,
        b.issue_date,
        b.due_date,
        b.status,
        money(b.total),
        money(b.balance_due),
        b.id,
      ]);
      return c.body(
        csv([["vendor", "bill_number", "date", "due_date", "status", "total", "balance", "id"], ...rows]),
        200,
        csvHeaders("bills"),
      );
    },
  );

  r.openapi(
    createRoute({
      method: "get",
      path: "/orgs/{orgId}/reconciliations/{reconId}/export",
      tags: ["Reconciliation"],
      summary: "Reconciliation report (CSV or PDF)",
      security: bearerSecurity,
      request: {
        params: OrgParams.extend({ reconId: Id.openapi({ param: { name: "reconId", in: "path" } }) }),
        query: z.object({ format: z.enum(["csv", "pdf"]).default("pdf") }),
      },
      responses: fileResponse,
    }),
    async (c) => {
      const o = c.get("org");
      const reconId = c.req.valid("param").reconId;
      const reg = await c.get("ctx").orgs.get(o.id);
      const f = await reconciliationFiles(o.handle.db, reconId, reg?.name ?? "", new Date().toISOString());
      if (c.req.valid("query").format === "csv") {
        return c.body(f.csv, 200, {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${f.name}.csv"`,
        });
      }
      return c.body(f.pdf as unknown as ArrayBuffer, 200, {
        "content-type": "application/pdf",
        "content-disposition": `inline; filename="${f.name}.pdf"`,
      });
    },
  );

  r.openapi(
    createRoute({
      method: "post",
      path: "/admin/settings/test-email",
      tags: ["Admin"],
      summary: "Send a test email using the saved SMTP settings (instance admin)",
      security: bearerSecurity,
      request: { body: jsonBody(z.object({ to: z.string().email() })) },
      responses: { 200: json(OkSchema), ...errorResponses },
    }),
    async (c) => {
      requireAdmin(c);
      const mailer = c.get("ctx").services.mailer as Mailer;
      try {
        await mailer.sendTest(c.req.valid("json").to);
      } catch (e) {
        throw new ApiError(502, "smtp_failed", `Sending failed: ${(e as Error).message}`.slice(0, 500));
      }
      return c.json({ ok: true as const }, 200);
    },
  );

  return r;
}
