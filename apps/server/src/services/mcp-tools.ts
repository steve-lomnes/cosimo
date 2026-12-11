/**
 * MCP tools (SPEC §10.2). Each tool validates its input with zod (which also yields the JSON Schema
 * published in `tools/list`) and calls the same services as the REST API, as the `mcp` actor.
 *
 * A connection can cover several orgs. Every tool but list_orgs takes an optional `org_id` (the
 * connection's default when omitted) and runs in that org's scope, with that org's role; an org
 * outside the connection's grants is refused. No tool changes the grants or the default.
 *
 * Writes go through the review policy like any other writer; for the `mcp` actor the default is
 * review, and OAuth grants are always propose-only. Every write tool that touches the books takes
 * a `rationale` and returns the review item ID and status. Corrections to posted entries (reverse,
 * replace, and a payment's date) are proposals like any other write, and so is recording a customer
 * payment against invoices and a credit memo on one (removing a memo is a person's). Notes, contacts, and bank feed syncs don't touch the books, so they apply
 * directly and are recorded in the audit log (rules a sync runs still go through the review policy).
 * Receipts (the receipt inbox) don't touch the books either: creating, filling in, matching, and
 * dismissing one apply directly and are audited, while categorizing the matched transaction still
 * goes through review. get_receipt sends the receipt's images after its JSON (`withContent`). Booking
a receipt as an entry or bill goes through review like create_manual_entry and create_bill_draft;
linking an existing file to a record applies directly and is audited.
 * Reconciliation tools work the same way: starting one, clearing lines, and flagging or resolving a flag
 * apply directly and are audited, but completing, discarding, and undoing are a person's. The assistant
 * resolves only flags it raised. Statements are uploaded in the web app; read_statement returns them.
 * Recurring templates are proposed too, and nothing runs until a person approves. An assistant may
 * withdraw its own pending proposals, which ends them as rejected. There is no tool to approve,
 * reject, void, delete, or move lock dates.
 * The cash forecast (get_cash_forecast) is read-only. Its scenarios, planned items, and overrides
 * aren't ledger records, so they apply at once and are audited, but an assistant writes only to
 * scenarios its own connection created: the baseline is refused, and so is another connection's
 * scenario. Promoting a scenario to the baseline is for people. propose_owner_draw is a proposal
 * like any entry, with the forecast attached.
 * Reserves (get_reserves) are configured by people only: no tool creates a reserve or changes its
 * rates or due dates. propose_reserve_true_up is a proposal; record_reserve_payment applies the
 * payment record at once (audited) and, from a bank account, proposes its entry.
 */
import type { LineInput } from "@cosimo/core";
import { type OrgDb, type OrgTx, org, system } from "@cosimo/db";
import { ON_DUE_DATE, type Role, TERM_PRESETS } from "@cosimo/shared";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { forbidden, notFound, unprocessable } from "../http/errors.ts";
import type { OrgScope } from "../http/types.ts";
import { listAccounts } from "./accounts.ts";
import { linkAttachmentTx, listAttachments, mustGetAttachment, storeBlob } from "./attachments.ts";
import { appendAudit } from "./audit.ts";
import {
  categorizeTx,
  countBankTxns,
  listBankAccounts,
  listBankTxns,
  mustGetBankTxn,
  type Split,
} from "./banking.ts";
import { holdBillDraftTx } from "./bill-review.ts";
import { contactView, createContactTx, listContacts, updateContactTx } from "./contacts.ts";
import { issueCreditMemoTx } from "./credit-memos.ts";
import { dashboard } from "./dashboard.ts";
import {
  createBillTx,
  createInvoiceTx,
  type DocLineInput,
  finalizeBillTx,
  finalizeInvoiceTx,
  listBills,
  listInvoices,
  listPayments,
  openBalance,
  payFromBankTxnTx,
  recordPaymentTx,
} from "./documents.ts";
import { assertNoPendingReplacement, proposeReplacementTx } from "./entry-replacement-review.ts";
import {
  archiveItemTx,
  createItemTx,
  createScenarioTx,
  drawTaxShare,
  forecast,
  itemView,
  listItems,
  listScenarios,
  type OverrideTarget,
  projectedReserveViews,
  proposeOwnerDrawTx,
  scenarioView,
  setOverrideTx,
  updateItemTx,
} from "./forecast.ts";
import { assistantImage, normalizeUpload } from "./images.ts";
import { holdInvoiceDraftTx } from "./invoice-review.ts";
import { getEntry, listEntries, reverseEntryTx, submitEntryTx } from "./ledger.ts";
import {
  accountNamesByCode,
  appendNoteTx,
  getProfile,
  listNotes,
  notesMarkdown,
  profileMarkdown,
} from "./notes.ts";
import { payLinker } from "./online-payments.ts";
import { proposePaymentRedateTx } from "./payment-redate-review.ts";
import { syncForAssistant } from "./plaid.ts";
import {
  assertBookableReceipt,
  bookReceiptTx,
  createReceiptTx,
  dismissReceiptTx,
  dueToAccountId,
  linkReceiptFileTx,
  listReceipts,
  markReceiptBookedTx,
  matchReceiptTx,
  mustGetReceipt,
  type ReceiptInput,
  type ReceiptView,
  receiptAttachUrl,
  receiptCandidates,
  receiptView,
  unmatchReceiptTx,
  updateReceiptTx,
} from "./receipts.ts";
import {
  createFlagTx,
  FLAG_KINDS,
  listRecons,
  mustGetRecon,
  reconcileUrl,
  reconLines,
  resolveFlagTx,
  startReconTx,
  toggleLinesTx,
} from "./reconcile.ts";
import {
  inputOf,
  listTemplates,
  mustGetTemplate,
  proposeTemplateTx,
  type TemplateInput,
  type TemplateKind,
  type TemplateLine,
  templateView,
} from "./recurring.ts";
import { REPORT_KEYS, runReport } from "./reports.ts";
import { proposeReserveTrueUpTx, recordReservePaymentTx } from "./reserves.ts";
import { listReview, mustGetReview, reviewView, withdrawReviewTx } from "./review.ts";
import { createRuleTx } from "./rules.ts";
import type { BlobStore } from "./storage.ts";

/** One org a connection can use, with the user's membership still in place. */
export interface ConnOrg {
  id: string;
  /** The connection's role cap for this org, already capped at the user's membership role. */
  role: Role;
}

/**
 * The connection behind one MCP request: the orgs it covers (granted and still a member) and its
 * default. Every org-scoped call goes through `scope()`, which refuses any org outside the grant set.
 */
export interface McpConn {
  ctx: AppContext;
  orgs: ConnOrg[];
  defaultOrgId: string | null;
  proposeOnly: boolean;
  /** The scope for `orgId`, or the default org when omitted. Throws, naming the covered orgs, otherwise. */
  scope(orgId?: string): Promise<OrgScope>;
}

export interface ToolCtx {
  ctx: AppContext;
  conn: McpConn;
  scope: OrgScope;
}

interface ToolBase<S extends z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Whether the tool's inputs or results carry amounts; if so, `tool()` adds the cents note. */
  money: boolean;
  write?: boolean;
}
/** Works in one org: `tool()` adds an optional `org_id`, and `run` gets that org's scope. */
interface OrgTool<S extends z.ZodObject> extends ToolBase<S> {
  global?: false;
  run(t: ToolCtx, input: z.output<S>): Promise<unknown>;
}
/** About the connection itself rather than one org (list_orgs). */
interface ConnTool<S extends z.ZodObject> extends ToolBase<S> {
  global: true;
  run(c: McpConn, input: z.output<S>): Promise<unknown>;
}
type Tool<S extends z.ZodObject> = OrgTool<S> | ConnTool<S>;

/** An MCP content item sent after a tool's JSON result: an image, or an embedded file. */
export type McpContent =
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

const CONTENT = Symbol("mcp.extraContent");
interface WithContent {
  [CONTENT]: true;
  value: unknown;
  extra: McpContent[];
}

/** Return `value` as the tool's result, with `extra` content items after its JSON (get_receipt's image). */
export function withContent(value: unknown, extra: McpContent[]): WithContent {
  return { [CONTENT]: true, value, extra };
}

/** Split a tool's return value into its JSON result and any extra content items. */
export function splitContent(out: unknown): { value: unknown; extra: McpContent[] } {
  if (out && typeof out === "object" && CONTENT in out) {
    const w = out as WithContent;
    return { value: w.value, extra: w.extra };
  }
  return { value: out, extra: [] };
}

const tools: Tool<z.ZodObject>[] = [];
/** Appended to the description of every tool with `money: true`. */
export const MONEY_NOTE =
  "All amounts, in inputs and results, are integer cents in the org's currency (123456 = $1,234.56); divide by 100 before showing them to a person.";
const OrgIdArg = z
  .string()
  .optional()
  .describe(
    "Organization ID from list_orgs. Omit it to use this connection's default organization; an organization the connection doesn't cover is refused.",
  );
function tool<S extends z.ZodObject>(t: Tool<S>) {
  const description = t.money ? `${t.description} ${MONEY_NOTE}` : t.description;
  const input = t.global ? t.input : t.input.extend({ org_id: OrgIdArg });
  tools.push({ ...t, description, input } as unknown as Tool<z.ZodObject>);
}

/** "Acme LLC (org_id …, default); Other Co (org_id …)": what an org error tells the assistant. */
export async function describeOrgs(conn: Pick<McpConn, "ctx" | "orgs" | "defaultOrgId">) {
  const parts: string[] = [];
  for (const o of conn.orgs) {
    const reg = await conn.ctx.orgs.get(o.id);
    parts.push(`${reg?.name ?? o.id} (org_id ${o.id}${o.id === conn.defaultOrgId ? ", default" : ""})`);
  }
  return parts.length
    ? `This connection covers: ${parts.join("; ")}.`
    : "This connection covers no organization.";
}

const Rationale = z
  .string()
  .min(3)
  .max(2000)
  .describe("Why you are proposing this, shown to the person who reviews it. Required.");
/**
 * An amount in integer cents. `.describe()` replaces a schema's description, so the label is built
 * in here rather than left to callers; put the sign convention or role in `extra`.
 */
function cents(extra?: string, sign?: "positive" | "nonnegative") {
  const n = z.number().int();
  return (sign === "positive" ? n.positive() : sign === "nonnegative" ? n.nonnegative() : n).describe(
    `Integer cents: 123456 = $1,234.56.${extra ? ` ${extra}` : ""}`,
  );
}
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

const EntryLines = z
  .array(
    z.object({
      account: z.string().describe("Account ID or code"),
      amount: cents("Debit positive, credit negative."),
      description: z.string().optional(),
      contact_id: z.string().optional(),
    }),
  )
  .min(2);

function requireWriter(t: ToolCtx) {
  if (t.scope.role !== "owner" && t.scope.role !== "bookkeeper")
    throw forbidden(
      `This connection is read-only in this organization (its role here is ${t.scope.role}, not Owner or Bookkeeper).`,
    );
}

/** Accept an account ID or code. */
async function accountId(t: ToolCtx, ref: string) {
  const accounts = await listAccounts(t.scope.handle.db);
  const a = accounts.find((x) => x.id === ref) ?? accounts.find((x) => x.code === ref);
  if (!a)
    throw unprocessable(
      `Unknown account ${ref}. Use an account ID or code from get_account_balances.`,
      "unknown_account",
    );
  return a.id;
}

/** Journal lines from tool input, with account codes resolved to IDs. */
async function entryLines(t: ToolCtx, lines: z.output<typeof EntryLines>) {
  const out: LineInput[] = [];
  for (const l of lines)
    out.push({
      accountId: await accountId(t, l.account),
      amount: l.amount,
      description: l.description ?? null,
      contactId: l.contact_id ?? null,
    });
  return out;
}

/** One lookup of every account, keyed by ID, for enriching lines with a code and name. */
async function accountLookup(t: ToolCtx) {
  const accounts = await listAccounts(t.scope.handle.db);
  return new Map(accounts.map((a) => [a.id, a]));
}

/** One query for the names of these contacts, archived ones included (list_contacts hides them, but a line referencing one should still show a name). */
async function contactNames(t: ToolCtx, ids: (string | null | undefined)[]) {
  const uniq = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!uniq.length) return new Map<string, string>();
  const rows = await t.scope.handle.db
    .select({ id: org.contacts.id, name: org.contacts.name })
    .from(org.contacts)
    .where(inArray(org.contacts.id, uniq))
    .all();
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Add account_code/account_name (and contact_name when contact_id is set) to a batch of lines. */
function withNames<L extends { account_id: string; contact_id?: string | null }>(
  lines: L[],
  accounts: Map<string, { code: string; name: string }>,
  contacts: Map<string, string>,
) {
  return lines.map((l) => ({
    ...l,
    account_code: accounts.get(l.account_id)?.code ?? null,
    account_name: accounts.get(l.account_id)?.name ?? null,
    ...(l.contact_id ? { contact_name: contacts.get(l.contact_id) ?? null } : {}),
  }));
}

/** Whether each of these targets (same type) has at least one attachment, in one grouped query. */
async function attachmentFlags(t: ToolCtx, targetType: string, ids: string[]) {
  if (!ids.length) return new Map<string, boolean>();
  const rows = await t.scope.handle.db
    .select({ targetId: org.attachmentLinks.targetId })
    .from(org.attachmentLinks)
    .where(and(eq(org.attachmentLinks.targetType, targetType), inArray(org.attachmentLinks.targetId, ids)))
    .all();
  const withAttachment = new Set(rows.map((r) => r.targetId));
  return new Map(ids.map((id) => [id, withAttachment.has(id)]));
}

function outcome(r: {
  reviewItemId?: string | null;
  review_item_id?: string | null;
  entry?: { id: string; status: string };
}) {
  const reviewId = r.reviewItemId ?? r.review_item_id ?? null;
  return {
    status: reviewId ? "pending_review" : (r.entry?.status ?? "done"),
    review_item_id: reviewId,
    entry_id: r.entry?.id ?? null,
    message: reviewId
      ? "Proposed. It is waiting in the review queue for a person to approve; it does not affect the books until then."
      : "Applied: a review policy approved it automatically.",
  };
}

const ReceiptIdArg = z
  .string()
  .optional()
  .describe(
    "A receipt in the inbox (from list_receipts) this records: its files are linked here and it is marked booked.",
  );

/**
 * Hold a bill draft for review, or finalize it when a review policy approves it (as approving the
 * review item would). create_bill_draft and book_receipt share this.
 */
async function holdOrFinalizeBillTx(
  t: ToolCtx,
  tx: OrgTx,
  bill: { id: string; billNumber: string | null; total: number },
  rationale: string,
) {
  const reviewId = await holdBillDraftTx(tx, t.scope.id, t.scope.actor, bill.id, rationale);
  if (reviewId)
    return {
      bill_id: bill.id,
      bill_number: bill.billNumber,
      total: bill.total,
      status: "pending_review",
      review_item_id: reviewId,
      entry_id: null as string | null,
      message: "Drafted. It waits in the review queue; nothing is posted until a person approves it.",
    };
  const r = await finalizeBillTx(tx, t.scope.id, t.scope.actor, bill.id, { forcePost: true });
  return {
    bill_id: bill.id,
    bill_number: bill.billNumber,
    total: bill.total,
    status: "open",
    review_item_id: null,
    entry_id: r.entry.id as string | null,
    message: "Applied: a review policy approved it automatically, so the bill is posted to Accounts Payable.",
  };
}

// ---------------------------------------------------------------------------------- read

tool({
  name: "list_orgs",
  title: "List organizations",
  description:
    "The organizations this connection covers: for each, its id, name, currency, your role in it, and whether it is the default (is_default). Every other tool takes an optional org_id; omit it to use the default organization. Call this first if you're unsure which org or role you have. Only the person can change the default or which organizations this connection covers (in Cosimo, under Account); no tool can.",
  money: false,
  global: true,
  input: z.object({}),
  async run(c) {
    const orgs = [];
    for (const o of c.orgs) {
      const reg = await c.ctx.orgs.get(o.id);
      const handle = await c.ctx.orgs.open(o.id);
      const settings = handle
        ? await handle.db.select({ currency: org.orgSettings.baseCurrency }).from(org.orgSettings).get()
        : undefined;
      orgs.push({
        id: o.id,
        name: reg?.name ?? "",
        currency: settings?.currency ?? "USD",
        role: o.role,
        is_default: o.id === c.defaultOrgId,
        propose_only: c.proposeOnly,
      });
    }
    return { orgs, default_org_id: c.defaultOrgId };
  },
});

async function userNames(t: ToolCtx, ids: string[]) {
  const rows = await t.ctx.system.db
    .select({ id: system.users.id, email: system.users.email, name: system.users.name })
    .from(system.users)
    .where(inArray(system.users.id, ids))
    .all();
  return new Map(rows.map((u) => [u.id, u.name || u.email]));
}

/** The business profile as markdown: the `org://profile` resource and get_org_profile. */
export async function orgProfileMarkdown(t: ToolCtx) {
  const db = t.scope.handle.db;
  const p = await getProfile(db);
  const reg = await t.ctx.orgs.get(t.scope.id);
  return `# ${reg?.name ?? "Business"}\n\n${profileMarkdown(p.profile, await accountNamesByCode(db))}`;
}

/** The bookkeeping notes as markdown: the `org://notes` resource and get_org_notes. */
export async function orgNotesMarkdown(t: ToolCtx) {
  return notesMarkdown(await listNotes(t.scope.handle.db, (ids) => userNames(t, ids)));
}

tool({
  name: "get_org_profile",
  title: "Business profile",
  description:
    "What the business does, how it bills, typical customers and vendors, and which accounts to use for recurring items, as markdown (the same as the org://profile resource). Read this before working in an organization.",
  money: false,
  input: z.object({}),
  async run(t) {
    return { org_id: t.scope.id, profile: await orgProfileMarkdown(t) };
  },
});

tool({
  name: "get_org_notes",
  title: "Bookkeeping notes",
  description:
    "Dated, attributed notes on how this business books things, newest first, as markdown (the same as the org://notes resource). Add to them with append_note.",
  money: false,
  input: z.object({}),
  async run(t) {
    return { org_id: t.scope.id, notes: await orgNotesMarkdown(t) };
  },
});

tool({
  name: "get_account_balances",
  title: "Chart of accounts with balances",
  description:
    "Every account (id, code, name, type, subtype, tax line, parent_id) with its posted balance as of a date. Balances are debit-positive and cover the account's own postings only; a parent's balance excludes its sub-accounts (those with parent_id set to it), which share its type, subtype, and tax line. Use this for the chart of accounts and current balances; for a full P&L or balance sheet, or history over a range, use run_report instead. Read the business profile (get_org_profile or org://profile) first to learn which accounts this business uses.",
  money: true,
  input: z.object({
    as_of: IsoDate.optional().describe("Defaults to today"),
    include_inactive: z.boolean().default(false),
  }),
  async run(t, i) {
    const rows = await listAccounts(t.scope.handle.db, { withBalances: true, asOf: i.as_of });
    return { accounts: rows.filter((a) => i.include_inactive || a.is_active) };
  },
});

tool({
  name: "run_report",
  title: "Run a report",
  description:
    "Runs a full financial report: profit_and_loss, balance_sheet, trial_balance, cash_flow, tax_line_summary, general_ledger, ar_aging, ap_aging, or vendor_1099. Period reports (profit_and_loss, cash_flow, tax_line_summary, general_ledger) use from/to; point-in-time reports (balance_sheet, trial_balance, ar_aging, ap_aging) use as_of; vendor_1099 uses the year of `to`. For a quick balance check, use get_cash_snapshot or get_account_balances instead of a full report.",
  money: true,
  input: z.object({
    report: z.enum(REPORT_KEYS),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    as_of: IsoDate.optional(),
    basis: z.enum(["cash", "accrual"]).optional().describe("Defaults to the organization's basis"),
    compare: z.enum(["none", "prior_period", "prior_year", "monthly"]).optional(),
  }),
  async run(t, i) {
    const reg = await t.ctx.orgs.get(t.scope.id);
    const { report, ...p } = i;
    return runReport(t.scope.handle.db, t.scope.id, reg?.name ?? "", report, p);
  },
});

tool({
  name: "list_uncategorized_transactions",
  title: "Bank transactions needing categorization",
  description:
    "Bank and card transactions that are not yet categorized, newest first: what to work through in the monthly close. Leaves out transactions still pending at the bank (they show up here once posted) and ones already waiting in the review queue (see list_pending_reviews); `pending` gives the count and total of the pending ones. Positive amounts are money in, negative are money out. Pass next_cursor back as cursor for more. To find a specific transaction, already categorized or not, use search_transactions instead. Each bank account in `bank_accounts` carries its feed's sync status. If a transaction you expect is missing, check each bank account's `last_synced_at` / `last_sync_status` / `connection_status`, and call sync_bank_feed to fetch now.",
  money: true,
  input: z.object({
    bank_account_id: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  }),
  async run(t, i) {
    const r = await listBankTxns(t.scope.handle.db, {
      bankAccountId: i.bank_account_id,
      bucket: ["to_categorize"],
      limit: i.limit,
      cursor: i.cursor,
    });
    const counts = await countBankTxns(t.scope.handle.db, { bankAccountId: i.bank_account_id });
    return { bank_accounts: await listBankAccounts(t.scope.handle.db), pending: counts.pending, ...r };
  },
});

tool({
  name: "search_transactions",
  title: "Search bank transactions",
  description:
    "Search bank and card transactions (the bank feed, not the ledger) by text (description or payee), date range, account, and status. For only what still needs a category, use list_uncategorized_transactions instead; for journal entries once posted, use list_entries or get_entry. If a transaction you expect is missing, check each bank account's `last_synced_at` / `last_sync_status` / `connection_status`, and call sync_bank_feed to fetch now.",
  money: true,
  input: z.object({
    query: z.string().optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    bank_account_id: z.string().optional(),
    status: z.array(z.enum(["new", "categorized", "matched", "transfer", "excluded"])).optional(),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  }),
  async run(t, i) {
    return listBankTxns(t.scope.handle.db, {
      q: i.query,
      from: i.from,
      to: i.to,
      bankAccountId: i.bank_account_id,
      status: i.status as never,
      limit: i.limit,
      cursor: i.cursor,
    });
  },
});

tool({
  name: "sync_bank_feed",
  title: "Sync bank feeds now",
  description:
    "Fetch new, changed, and removed transactions from the bank now (Plaid bank feeds), for one bank account (`bank_account_id`), one connection (`connection_id`), or, with neither, every connected bank. Applies right away; it is not a proposal and does not go to the review queue. Rules run exactly as in a scheduled sync, under the same review policy: their categorizations go to the review queue unless a person set the rule to post automatically. Each result has a `status`: `synced` (with counts and the new rows in `transactions`, each with any rule or history `suggestion`), `cooldown` (synced moments ago; retry after `retry_after_seconds`), `in_progress`, `error`, `needs_reauth`, or `disconnected`. `needs_reauth` means the bank login must be renewed: only a person can do that in Cosimo, so tell them; you can't fix it. `force_refresh` also asks Plaid to check the bank for newer transactions; Plaid bills that separately, so it only works when the instance allows it (otherwise `refresh` is `not_enabled` and the sync still runs), and what it finds arrives later, through a webhook-triggered sync or another call. An account without a bank feed can't be synced; import a statement instead.",
  write: true,
  money: true,
  input: z.object({
    bank_account_id: z.string().optional().describe("Sync the bank feed behind this bank account."),
    connection_id: z.string().optional().describe("Sync this bank connection."),
    force_refresh: z
      .boolean()
      .default(false)
      .describe("Also ask Plaid to check the bank now (billed by Plaid; may be disabled)."),
  }),
  async run(t, i) {
    requireWriter(t);
    return syncForAssistant(t.ctx, t.scope.id, t.scope.actor, {
      bankAccountId: i.bank_account_id,
      connectionId: i.connection_id,
      forceRefresh: i.force_refresh,
    });
  },
});

tool({
  name: "get_entry",
  title: "Get a journal entry",
  description:
    "One journal entry: its lines (debit-positive) with account code/name and, when set, contact name; status; source; and whether a receipt or other file is attached. For several entries, or to find one, use list_entries.",
  money: true,
  input: z.object({ entry_id: z.string() }),
  async run(t, i) {
    const e = await getEntry(t.scope.handle.db, i.entry_id);
    if (!e) throw notFound("Entry");
    const [accounts, contacts, attach] = await Promise.all([
      accountLookup(t),
      contactNames(
        t,
        e.lines.map((l) => l.contact_id),
      ),
      attachmentFlags(t, "journal_entry", [e.id]),
    ]);
    return { ...e, lines: withNames(e.lines, accounts, contacts), has_attachment: attach.get(e.id) ?? false };
  },
});

tool({
  name: "list_entries",
  title: "List journal entries",
  description:
    "Journal entries in a date range, newest first, filtered by status or source type. Each entry's lines carry account code/name and, when set, contact name, plus whether it has an attachment. For bank and card lines, use search_transactions instead.",
  money: true,
  input: z.object({
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    status: z.array(z.enum(["draft", "pending_review", "posted", "rejected"])).optional(),
    source_type: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  }),
  async run(t, i) {
    const r = await listEntries(t.scope.handle.db, {
      from: i.from,
      to: i.to,
      status: i.status,
      sourceType: i.source_type,
      limit: i.limit,
      cursor: i.cursor,
    });
    const [accounts, contacts, attach] = await Promise.all([
      accountLookup(t),
      contactNames(
        t,
        r.data.flatMap((e) => e.lines.map((l) => l.contact_id)),
      ),
      attachmentFlags(
        t,
        "journal_entry",
        r.data.map((e) => e.id),
      ),
    ]);
    return {
      ...r,
      data: r.data.map((e) => ({
        ...e,
        lines: withNames(e.lines, accounts, contacts),
        has_attachment: attach.get(e.id) ?? false,
      })),
    };
  },
});

tool({
  name: "list_contacts",
  title: "List customers and vendors",
  description:
    "Customers and vendors, optionally filtered by kind or a name search. Archived contacts are left out unless include_archived is true; a contact missing from the default list is often archived, not deleted.",
  money: false,
  input: z.object({
    kind: z.enum(["customer", "vendor"]).optional(),
    query: z.string().optional(),
    include_archived: z.boolean().default(false),
  }),
  async run(t, i) {
    return {
      contacts: await listContacts(t.scope.handle.db, {
        kind: i.kind,
        q: i.query,
        includeArchived: i.include_archived,
      }),
    };
  },
});

tool({
  name: "list_invoices",
  title: "List invoices",
  description:
    "Invoices to customers, with status, balance due, and whether each is overdue. Each invoice also says whether it accepts online payment (online_payment_enabled), its customer pay link (pay_url; none while the balance due is under Stripe's $0.50 minimum) or hand-entered payment link (manual_pay_url), whether a bank payment is still processing (online_pay_status), when the customer first opened the link, and why the link last failed (pay_error). Payments made online are recorded automatically. Refunds and disputes (chargebacks) made in Stripe are proposed as entries that wait for review; online_refunded and online_disputed are the posted amounts, refund_pending_review says one is waiting, and refund_rejected that one was rejected and must be booked by hand. A refunded invoice stays paid. amount_credited is what credit memos took off, and balance_due is net of payments and credits (propose_credit_memo issues one). For bills from vendors use list_bills instead. To record a customer payment use record_invoice_payment, and to see payments already received (or waiting in review) use list_invoice_payments.",
  money: true,
  input: z.object({
    status: z.array(z.enum(["draft", "sent", "partial", "paid", "void"])).optional(),
    customer_id: z.string().optional(),
    overdue: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  async run(t, i) {
    const db = t.scope.handle.db;
    return {
      invoices: await listInvoices(
        db,
        { status: i.status, customerId: i.customer_id, overdue: i.overdue, limit: i.limit },
        await payLinker(t.ctx, db, t.scope.id),
      ),
    };
  },
});

tool({
  name: "list_bills",
  title: "List bills",
  description:
    "Bills from vendors, with balance due and whether each is overdue. Each line carries account code/name, and each bill whether it has an attachment. For invoices to customers, use list_invoices; for payments already recorded against bills, use list_bill_payments. For payments received from customers, use list_invoice_payments.",
  money: true,
  input: z.object({
    status: z.array(z.enum(["draft", "open", "partial", "paid", "void"])).optional(),
    vendor_id: z.string().optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    overdue: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  async run(t, i) {
    // `overdue` is computed per bill, so filter the full list before applying the limit.
    const bills = await listBills(t.scope.handle.db, {
      status: i.status,
      vendorId: i.vendor_id,
      from: i.from,
      to: i.to,
      limit: i.overdue == null ? i.limit : 1000,
    });
    const filtered = (i.overdue == null ? bills : bills.filter((b) => b.overdue === i.overdue)).slice(
      0,
      i.limit,
    );
    const [accounts, attach] = await Promise.all([
      accountLookup(t),
      attachmentFlags(
        t,
        "bill",
        filtered.map((b) => b.id),
      ),
    ]);
    return {
      bills: filtered.map((b) => ({
        ...b,
        lines: withNames(b.lines, accounts, new Map()),
        has_attachment: attach.get(b.id) ?? false,
      })),
    };
  },
});

tool({
  name: "list_bill_payments",
  title: "List payments sent to vendors",
  description:
    "Payments this business has sent to vendors, each with the bills it was applied to. For payments received from customers, use list_invoice_payments. For the bills themselves, use list_bills.",
  money: true,
  input: z.object({
    vendor_id: z.string().optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  async run(t, i) {
    const payments = await listPayments(t.scope.handle.db, {
      direction: "sent",
      contactId: i.vendor_id,
      // listPayments has no date filter, so filter the full list before applying the limit.
      limit: i.from || i.to ? 1000 : i.limit,
    });
    return {
      payments: payments
        .filter((p) => (!i.from || p.date >= i.from) && (!i.to || p.date <= i.to))
        .slice(0, i.limit),
    };
  },
});

tool({
  name: "list_invoice_payments",
  title: "List payments received from customers",
  description:
    "Payments this business has received from customers, each with the invoices it was applied to, the amount not applied (unapplied: customer credit), and entry_status (pending_review means it is still waiting for a person to approve). Check this before record_invoice_payment so you don't record a payment twice; payment IDs here also work with propose_payment_date_change. For the invoices themselves, use list_invoices.",
  money: true,
  input: z.object({
    customer_id: z.string().optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  async run(t, i) {
    const payments = await listPayments(t.scope.handle.db, {
      direction: "received",
      contactId: i.customer_id,
      // listPayments has no date filter, so filter the full list before applying the limit.
      limit: i.from || i.to ? 1000 : i.limit,
    });
    return {
      payments: payments
        .filter((p) => (!i.from || p.date >= i.from) && (!i.to || p.date <= i.to))
        .slice(0, i.limit),
    };
  },
});

tool({
  name: "list_recurring_templates",
  title: "List recurring templates",
  description:
    "Recurring invoices, bills, and journal entries: each template's contact, schedule summary (for example \"Monthly on the last day\"), next and upcoming dates, run mode, total, last error, and any change waiting for review. Run modes: draft creates drafts for a person to finish; post posts them (still through the review threshold and policies); post_and_send also emails invoices to the customer. Lines carry account code and name. Deleted templates are left out. Check this before proposing a template so you don't duplicate one; to create or change one, use propose_recurring_template.",
  money: true,
  input: z.object({
    kind: z.enum(["invoice", "bill", "entry"]).optional(),
    status: z.array(z.enum(["proposed", "active", "paused", "ended"])).optional(),
    upcoming: z.number().int().min(1).max(24).default(3).describe("How many upcoming dates to list"),
  }),
  async run(t, i) {
    const list = await listTemplates(t.scope.handle.db, {
      kind: i.kind,
      status: i.status,
      upcoming: i.upcoming,
    });
    const [accounts, contacts] = await Promise.all([
      accountLookup(t),
      contactNames(
        t,
        list.flatMap((x) => x.template.lines.map((l) => l.contact_id)),
      ),
    ]);
    return {
      templates: list.map((x) => ({
        ...x,
        template: { ...x.template, lines: withNames(x.template.lines, accounts, contacts) },
      })),
    };
  },
});

tool({
  name: "get_cash_snapshot",
  title: "Cash and business snapshot",
  description:
    "One overview: cash and card balances, this month's and year-to-date income/expense, review-queue and uncategorized-transaction counts, overdue invoices, and bills overdue or due soon. Each account and bank connection carries its feed's sync status (`last_synced_at`, `last_successful_sync_at`, `last_sync_status`, `last_sync_error`, `connection_status`); a stale or failing feed means recent transactions may be missing. Good for a quick 'how are we doing' check; for a full P&L or balance sheet use run_report, and for one account's balance use get_account_balances.",
  money: true,
  input: z.object({ as_of: IsoDate.optional().describe("Defaults to today") }),
  async run(t, i) {
    return dashboard(t.scope.handle.db, t.scope.id, i.as_of);
  },
});

tool({
  name: "list_pending_reviews",
  title: "Pending review items",
  description:
    "Proposals waiting for a person to approve, oldest first, including your own. You cannot approve, reject, or otherwise act on them; tell the person what's waiting instead. For one item's status once you have its ID, use get_review_item.",
  money: true,
  input: z.object({ limit: z.number().int().min(1).max(200).default(50), cursor: z.string().optional() }),
  async run(t, i) {
    return listReview(t.scope.handle.db, { status: ["pending"], limit: i.limit, cursor: i.cursor });
  },
});

tool({
  name: "get_review_item",
  title: "Get a review item",
  description:
    "One review item: its status (pending, approved, rejected, expired), the proposed payload, and any decision note left when it was decided. To find items rather than look one up by ID, use list_pending_reviews instead.",
  money: true,
  input: z.object({ review_item_id: z.string() }),
  async run(t, i) {
    return reviewView(await mustGetReview(t.scope.handle.db, i.review_item_id));
  },
});

// ---------------------------------------------------------------------------------- write

tool({
  name: "categorize_transaction",
  title: "Categorize a bank transaction",
  description:
    "Propose the account(s) for a bank or card transaction from list_uncategorized_transactions or search_transactions. Give one split for the whole amount, or several splits whose positive amounts add up to the transaction's absolute amount. Accounts may be IDs or codes. Refuses a transaction that isn't open to categorize (already categorized, matched, or excluded); to fix one of those, tell the person instead.",
  write: true,
  money: true,
  input: z.object({
    transaction_id: z.string(),
    splits: z
      .array(
        z.object({
          account: z.string().describe("Account ID or code"),
          amount: cents("Positive; omit when there is one split.", "positive").optional(),
          description: z.string().optional(),
          contact_id: z.string().optional(),
        }),
      )
      .min(1),
    memo: z.string().optional(),
    contact_id: z.string().optional(),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const txn = await mustGetBankTxn(t.scope.handle.db, i.transaction_id);
    if (i.splits.length > 1 && i.splits.some((s) => s.amount == null))
      throw unprocessable("Give an amount for every split when there is more than one.", "invalid_amount");
    const splits: Split[] = [];
    for (const s of i.splits)
      splits.push({
        account_id: await accountId(t, s.account),
        amount: s.amount ?? Math.abs(txn.amount),
        description: s.description ?? null,
        contact_id: s.contact_id ?? null,
      });
    const r = await t.scope.handle.write((tx) =>
      categorizeTx(tx, t.scope.id, t.scope.actor, i.transaction_id, {
        splits,
        memo: i.memo ?? null,
        contact_id: i.contact_id ?? null,
        rationale: i.rationale,
      }),
    );
    return outcome(r);
  },
});

tool({
  name: "record_invoice_payment",
  title: "Record a customer payment against invoices",
  description:
    "Propose recording a payment received from a customer and applying it to one or more of that customer's open invoices, in full or in part. An amount beyond what is applied stays as customer credit. When the deposit is in the bank feed, pass transaction_id (from list_uncategorized_transactions or search_transactions) so the deposit is linked and not counted twice; never categorize such a deposit to income, because the invoice already booked the income. Without transaction_id, give date, amount, and the bank or cash account. It waits in the review queue; approval posts Bank/Accounts Receivable and moves each invoice to partial or paid. Check list_invoice_payments first for one already waiting. Refuses: amounts beyond what is open (payments waiting in review count), invoices that are draft or void or belong to different customers, a withdrawal (money out), and a transaction that is already categorized, matched, or waiting.",
  write: true,
  money: true,
  input: z.object({
    invoices: z
      .array(
        z.object({
          invoice: z.string().describe("Invoice ID or number"),
          amount: cents(
            "Applied to this invoice. Omit to apply the smaller of its open balance and what is left of the payment.",
            "positive",
          ).optional(),
        }),
      )
      .min(1),
    transaction_id: z
      .string()
      .optional()
      .describe("A deposit from the bank feed; its date, amount, and account are used and it is linked."),
    date: IsoDate.optional().describe("Required without transaction_id"),
    amount: cents("The whole payment received. Required without transaction_id.", "positive").optional(),
    account: z
      .string()
      .optional()
      .describe("Bank or cash account ID or code. Required without transaction_id."),
    method: z.string().max(100).optional(),
    reference: z.string().max(200).optional().describe("For example a check number"),
    memo: z.string().optional(),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    if (i.transaction_id && (i.date || i.amount != null || i.account))
      throw unprocessable(
        "Don't give date, amount, or account with transaction_id: they come from the transaction.",
        "invalid_input",
      );
    if (!i.transaction_id && (!i.date || i.amount == null || !i.account))
      throw unprocessable(
        "Without transaction_id, give date, amount, and account (the bank or cash account the money went into).",
        "invalid_input",
      );
    const accountRef = i.account ? await accountId(t, i.account) : null;
    return t.scope.handle.write(async (tx) => {
      const txn = i.transaction_id ? await mustGetBankTxn(tx, i.transaction_id) : null;
      if (txn && txn.amount <= 0)
        throw unprocessable(
          "That transaction is money out, not a payment received. Use categorize_transaction.",
          "invalid_transaction",
        );
      const total = txn ? txn.amount : (i.amount as number);
      // Resolve each invoice by ID, else by number.
      const rows: { id: string; number: string; customerId: string; balance: number; amount: number }[] = [];
      let left = total;
      for (const x of i.invoices) {
        const inv =
          (await tx.select().from(org.invoices).where(eq(org.invoices.id, x.invoice)).get()) ??
          (await tx.select().from(org.invoices).where(eq(org.invoices.number, x.invoice)).get());
        if (!inv) throw notFound(`Invoice ${x.invoice}`);
        if (rows.some((r) => r.id === inv.id))
          throw unprocessable("Apply to each invoice once.", "duplicate_document");
        if (rows.length && rows[0]!.customerId !== inv.customerId)
          throw unprocessable(
            "These invoices belong to different customers; record one payment per customer.",
            "contact_mismatch",
          );
        const { open, posted, credited } = await openBalance(tx, "invoice", inv.id, true);
        const amount = x.amount ?? Math.min(open, left);
        if (amount <= 0)
          throw unprocessable(
            `Nothing to apply to invoice ${inv.number}: it has no open balance (payments and credit memos waiting in review count; withdraw your own with withdraw_proposal if it was wrong), or the payment is already fully allocated.`,
            "over_applied",
          );
        left -= amount;
        rows.push({
          id: inv.id,
          number: inv.number,
          customerId: inv.customerId,
          balance: inv.total - posted - credited,
          amount,
        });
      }
      const applications = rows.map((r) => ({ document_id: r.id, amount: r.amount }));
      const opts = { rationale: i.rationale, countPending: true };
      const customerId = rows[0]!.customerId;
      const r = txn
        ? await payFromBankTxnTx(
            tx,
            t.scope.id,
            t.scope.actor,
            txn.id,
            { contact_id: customerId, applications, memo: i.memo ?? null },
            opts,
          )
        : await recordPaymentTx(
            tx,
            t.scope.id,
            t.scope.actor,
            {
              direction: "received",
              contact_id: customerId,
              date: i.date as string,
              amount: total,
              account_id: accountRef as string,
              method: i.method ?? null,
              reference: i.reference ?? null,
              memo: i.memo ?? null,
              applications,
            },
            opts,
          );
      const applied = rows.reduce((s, x) => s + x.amount, 0);
      return {
        ...outcome(r.result),
        payment_id: r.payment.id,
        amount: total,
        unapplied: total - applied,
        invoices: rows.map((x) => ({
          invoice_id: x.id,
          number: x.number,
          applied: x.amount,
          balance_due_after: x.balance - x.amount,
        })),
      };
    });
  },
});

tool({
  name: "propose_credit_memo",
  title: "Propose a credit memo on an invoice",
  description:
    "Propose a credit memo that lowers what a customer owes on one invoice without cash coming in. Use it when the customer paid less on purpose and the owner accepted it (for example a card fee left unpaid on a wire), or for a price adjustment or goodwill discount after the invoice was sent. For a short payment, record the payment first with record_invoice_payment, then propose the memo for the difference. It always waits in the review queue; approval posts Refunds and Allowances (or the account given) against Accounts Receivable and moves the invoice to paid or partial. The amount defaults to the invoice's open balance, and payments and credit memos waiting in review count against it. Refuses: more than is open, and invoices that are draft or void. There is no standalone customer credit, and an assistant can't remove a memo (a person does that on the invoice page).",
  write: true,
  money: true,
  input: z.object({
    invoice: z.string().describe("Invoice ID or number"),
    amount: cents(
      "The credit. Omit to credit the whole open balance (after what is waiting in review).",
      "positive",
    ).optional(),
    date: IsoDate.describe("The memo's date; it posts on this date, not before the invoice date."),
    account: z
      .string()
      .optional()
      .describe(
        "Income or expense account ID or code to debit. Omit for Refunds and Allowances (4050), created if missing.",
      ),
    reason: z.string().max(500).optional().describe("Printed on the invoice next to the credit."),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const accountRef = i.account ? await accountId(t, i.account) : null;
    return t.scope.handle.write(async (tx) => {
      const inv =
        (await tx.select().from(org.invoices).where(eq(org.invoices.id, i.invoice)).get()) ??
        (await tx.select().from(org.invoices).where(eq(org.invoices.number, i.invoice)).get());
      if (!inv) throw notFound(`Invoice ${i.invoice}`);
      const { open } = await openBalance(tx, "invoice", inv.id, true);
      const amount = i.amount ?? open;
      if (amount <= 0)
        throw unprocessable(
          `Nothing to credit on invoice ${inv.number}: it has no open balance (payments and credit memos waiting in review count; withdraw your own with withdraw_proposal if it was wrong).`,
          "over_applied",
        );
      const r = await issueCreditMemoTx(
        tx,
        t.scope.id,
        t.scope.actor,
        inv.id,
        { date: i.date, amount, account_id: accountRef, reason: i.reason ?? null },
        {
          requireReview: "Credit memos an AI assistant proposes wait for review.",
          rationale: i.rationale,
          countPending: true,
        },
      );
      return {
        ...outcome(r.result),
        credit_memo: r.memo,
        invoice_number: inv.number,
        balance_due_after_approval: open - amount,
      };
    });
  },
});

tool({
  name: "record_bill_payment",
  title: "Record a payment to a vendor against bills",
  description:
    "Propose recording a payment made to a vendor and applying it to one or more of that vendor's open bills, in full or in part. Give date, amount, and the account the money moved through: a bank, other current asset, credit card, other current liability, or owner's equity account (for example when the owner paid the bill personally). It waits in the review queue; approval posts Accounts Payable against the chosen account and moves each bill to partial or paid. Check list_bill_payments first for one already waiting. Refuses: amounts beyond what is open (payments waiting in review count), bills that are draft or void or belong to different vendors, and accounts money cannot move through (such as accounts payable, income, or expense).",
  write: true,
  money: true,
  input: z.object({
    bills: z
      .array(
        z.object({
          bill: z.string().describe("Bill ID or bill number"),
          amount: cents(
            "Applied to this bill. Omit to apply the smaller of its open balance and what is left of the payment.",
            "positive",
          ).optional(),
        }),
      )
      .min(1),
    date: IsoDate,
    amount: cents("The whole payment made.", "positive"),
    account: z
      .string()
      .describe(
        "ID or code of the account the money moved through: bank, other current asset, credit card, other current liability, or owner's equity.",
      ),
    method: z.string().max(100).optional(),
    reference: z.string().max(200).optional().describe("For example a check number"),
    memo: z.string().optional(),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const accountRef = await accountId(t, i.account);
    return t.scope.handle.write(async (tx) => {
      // Resolve each bill by ID, else by bill number.
      const rows: { id: string; number: string; vendorId: string; balance: number; amount: number }[] = [];
      let left = i.amount;
      for (const x of i.bills) {
        const bill =
          (await tx.select().from(org.bills).where(eq(org.bills.id, x.bill)).get()) ??
          (await tx.select().from(org.bills).where(eq(org.bills.billNumber, x.bill)).get());
        if (!bill) throw notFound(`Bill ${x.bill}`);
        if (rows.some((r) => r.id === bill.id))
          throw unprocessable("Apply to each bill once.", "duplicate_document");
        if (rows.length && rows[0]!.vendorId !== bill.vendorId)
          throw unprocessable(
            "These bills belong to different vendors; record one payment per vendor.",
            "contact_mismatch",
          );
        const { open, posted } = await openBalance(tx, "bill", bill.id, true);
        const amount = x.amount ?? Math.min(open, left);
        if (amount <= 0)
          throw unprocessable(
            `Nothing to apply to bill ${bill.billNumber ?? bill.id}: it has no open balance (payments waiting in review count; withdraw your own with withdraw_proposal if it was wrong), or the payment is already fully allocated.`,
            "over_applied",
          );
        left -= amount;
        rows.push({
          id: bill.id,
          number: bill.billNumber ?? "",
          vendorId: bill.vendorId,
          balance: bill.total - posted,
          amount,
        });
      }
      const applications = rows.map((r) => ({ document_id: r.id, amount: r.amount }));
      const r = await recordPaymentTx(
        tx,
        t.scope.id,
        t.scope.actor,
        {
          direction: "sent",
          contact_id: rows[0]!.vendorId,
          date: i.date,
          amount: i.amount,
          account_id: accountRef,
          method: i.method ?? null,
          reference: i.reference ?? null,
          memo: i.memo ?? null,
          applications,
        },
        { rationale: i.rationale, countPending: true },
      );
      const applied = rows.reduce((s, x) => s + x.amount, 0);
      return {
        ...outcome(r.result),
        payment_id: r.payment.id,
        amount: i.amount,
        unapplied: i.amount - applied,
        bills: rows.map((x) => ({
          bill_id: x.id,
          number: x.number,
          applied: x.amount,
          balance_due_after: x.balance - x.amount,
        })),
      };
    });
  },
});

tool({
  name: "withdraw_proposal",
  title: "Withdraw your own pending proposal",
  description:
    "Withdraw a proposal you (an AI assistant working for this person) made that is still waiting in the review queue, undoing it as if it had been rejected, so you can propose a corrected one. The review_item_id comes from list_pending_reviews or the result of the proposal. Refuses items already decided, and items proposed by anyone else (a person, a rule, an integration, or another person's assistant). Never use it to clear proposals you didn't make; tell the person instead. The rationale is the reason and is kept on the item.",
  write: true,
  money: false,
  input: z.object({ review_item_id: z.string(), rationale: Rationale }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write((tx) =>
      withdrawReviewTx(tx, t.scope.id, t.scope.actor, i.review_item_id, i.rationale),
    );
    return {
      status: "withdrawn",
      review_item_id: r.id,
      message: "Withdrawn. The proposal was undone as if rejected; propose a corrected one if needed.",
    };
  },
});

tool({
  name: "create_rule",
  title: "Propose a categorization rule",
  description:
    "Propose a rule that categorizes future bank transactions matching its conditions. Conditions: description_contains, description_regex, amount_eq / amount_min / amount_max (absolute cents), direction (in|out), bank_account_id. Actions: account (ID or code), contact_id, memo, auto_post. Use this once a payee recurs with the same category; for a single transaction, use categorize_transaction instead.",
  write: true,
  money: true,
  input: z.object({
    name: z.string().min(1).max(200),
    conditions: z.object({
      description_contains: z.string().optional(),
      description_regex: z.string().max(200).optional(),
      amount_eq: cents("Match this exact amount (absolute value).").optional(),
      amount_min: cents("Match amounts at least this large (absolute value).").optional(),
      amount_max: cents("Match amounts at most this large (absolute value).").optional(),
      direction: z.enum(["in", "out"]).optional(),
      bank_account_id: z.string().optional(),
    }),
    actions: z.object({
      account: z.string().optional().describe("Account ID or code"),
      contact_id: z.string().optional(),
      memo: z.string().optional(),
      auto_post: z.boolean().default(false),
    }),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const { account, ...actions } = i.actions;
    const account_id = account ? await accountId(t, account) : undefined;
    const r = await t.scope.handle.write((tx) =>
      createRuleTx(tx, t.scope.id, t.scope.actor, {
        name: i.name,
        conditions: i.conditions,
        actions: { ...actions, account_id },
        rationale: i.rationale,
      }),
    );
    return {
      rule_id: r.rule.id,
      status: r.review_item_id ? "pending_review" : "active",
      review_item_id: r.review_item_id,
      message: r.review_item_id
        ? "Proposed. The rule stays inactive until a person approves it in the review queue."
        : "Created.",
    };
  },
});

tool({
  name: "create_manual_entry",
  title: "Propose a journal entry",
  description:
    "Propose a balanced journal entry (debits positive, credits negative; lines must sum to zero). Use it for adjustments and follow-on entries, such as monthly amortization of a prepaid expense. It goes to the review queue unless a policy approves it. To correct an entry that's already posted, use propose_replacement (or propose_reversal to cancel it) instead of adding an offsetting entry. With receipt_id (a receipt in the inbox), the receipt's files are linked to the entry and the receipt is marked booked to it; for a simple receipt, book_receipt builds the entry for you.",
  write: true,
  money: true,
  input: z.object({
    date: IsoDate,
    memo: z.string().max(500).optional(),
    lines: EntryLines,
    receipt_id: ReceiptIdArg,
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const lines = await entryLines(t, i.lines);
    const r = await t.scope.handle.write(async (tx) => {
      const receipt = i.receipt_id ? await assertBookableReceipt(tx, i.receipt_id) : null;
      const res = await submitEntryTx(tx, t.scope.id, t.scope.actor, {
        date: i.date,
        memo: i.memo ?? null,
        lines,
        rationale: i.rationale,
      });
      if (receipt)
        await markReceiptBookedTx(tx, t.scope.id, t.scope.actor, receipt, {
          type: "journal_entry",
          id: res.entry.id,
        });
      return res;
    });
    return { ...outcome(r), receipt_id: i.receipt_id ?? null };
  },
});

tool({
  name: "create_invoice_draft",
  title: "Propose an invoice draft",
  description:
    "Draft an invoice for a customer. It is held in the review queue; a person approves it (which finalizes it, posting Accounts Receivable) and decides when to send it. Line amounts are quantity × unit price. For a bill from a vendor use create_bill_draft instead.",
  write: true,
  money: true,
  input: z.object({
    customer_id: z.string(),
    issue_date: IsoDate,
    due_date: IsoDate.optional().describe(
      "Leave out to compute it from the terms. The due date can't be before issue_date.",
    ),
    terms: z
      .string()
      .max(100)
      .optional()
      .describe(
        `A preset (${TERM_PRESETS.join(", ")}) or custom text. Leave out to use the customer's default terms, then the organization's; if you give only a due_date the terms are derived from it. Terms that disagree with the due_date (Net 30 with a due date 5 days out) are rejected; "On due date" needs a due_date.`,
      ),
    memo: z.string().max(2000).optional(),
    lines: z
      .array(
        z.object({
          description: z.string().min(1),
          quantity: z.number().positive().default(1),
          unit_price: cents("Price per unit.", "nonnegative"),
          account: z.string().describe("Income account ID or code"),
        }),
      )
      .min(1),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const lines: DocLineInput[] = [];
    for (const l of i.lines)
      lines.push({
        description: l.description,
        quantity_milli: Math.round(l.quantity * 1000),
        unit_price: l.unit_price,
        account_id: await accountId(t, l.account),
      });
    return t.scope.handle.write(async (tx) => {
      const inv = await createInvoiceTx(tx, t.scope.id, t.scope.actor, {
        customer_id: i.customer_id,
        issue_date: i.issue_date,
        due_date: i.due_date ?? null,
        terms: i.terms ?? null,
        memo: i.memo ?? null,
        lines,
      });
      const reviewId = await holdInvoiceDraftTx(tx, t.scope.id, t.scope.actor, inv.id, i.rationale);
      if (reviewId)
        return {
          invoice_id: inv.id,
          number: inv.number,
          total: inv.total,
          terms: inv.terms,
          due_date: inv.dueDate,
          status: "pending_review",
          review_item_id: reviewId,
          entry_id: null,
          message:
            "Drafted. It waits in the review queue; nothing is posted or sent until a person approves it.",
        };
      // A review policy approved it: finalize now, as approving the review item would.
      const r = await finalizeInvoiceTx(tx, t.scope.id, t.scope.actor, inv.id, { forcePost: true });
      const posted = await tx
        .select({ status: org.invoices.status })
        .from(org.invoices)
        .where(eq(org.invoices.id, inv.id))
        .get();
      return {
        invoice_id: inv.id,
        number: inv.number,
        total: inv.total,
        terms: inv.terms,
        due_date: inv.dueDate,
        status: posted?.status ?? "sent",
        review_item_id: null,
        entry_id: r.entry.id,
        message:
          "Applied: a review policy approved it automatically, so the invoice is posted to Accounts Receivable. It has not been sent; sending stays with a person.",
      };
    });
  },
});

tool({
  name: "create_bill_draft",
  title: "Propose a bill draft",
  description:
    "Draft a bill from a vendor. It is held in the review queue; a person approves it (which finalizes it, posting Accounts Payable). Each line is a description, an amount, and an expense (or asset/liability) account. The vendor must be a contact marked vendor or both, not customer-only. For an invoice to a customer use create_invoice_draft instead. With receipt_id (a receipt in the inbox), the receipt's files are linked to the bill and the receipt is marked booked to it.",
  write: true,
  money: true,
  input: z.object({
    vendor_id: z.string(),
    bill_number: z.string().optional(),
    issue_date: IsoDate,
    due_date: IsoDate.optional(),
    memo: z.string().max(2000).optional(),
    lines: z
      .array(
        z.object({
          description: z.string().min(1),
          amount: cents("The line amount.", "positive"),
          account: z.string().describe("Expense (or asset/liability) account ID or code"),
        }),
      )
      .min(1),
    receipt_id: ReceiptIdArg,
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const lines: DocLineInput[] = [];
    for (const l of i.lines)
      lines.push({ description: l.description, amount: l.amount, account_id: await accountId(t, l.account) });
    return t.scope.handle.write(async (tx) => {
      const receipt = i.receipt_id ? await assertBookableReceipt(tx, i.receipt_id) : null;
      const { bill } = await createBillTx(tx, t.scope.id, t.scope.actor, {
        vendor_id: i.vendor_id,
        bill_number: i.bill_number ?? null,
        issue_date: i.issue_date,
        due_date: i.due_date ?? null,
        memo: i.memo ?? null,
        lines,
        draft: true,
      });
      if (receipt)
        await markReceiptBookedTx(tx, t.scope.id, t.scope.actor, receipt, { type: "bill", id: bill.id });
      return { ...(await holdOrFinalizeBillTx(t, tx, bill, i.rationale)), receipt_id: i.receipt_id ?? null };
    });
  },
});

const ContactFields = {
  email: z.string().max(200).nullable().optional(),
  phone: z.string().max(50).nullable().optional(),
  address: z
    .record(z.string(), z.string().max(200))
    .nullable()
    .optional()
    .describe("Free-form fields, e.g. line1, city, state, postal_code, country"),
  tax_id_last4: z.string().max(4).nullable().optional().describe("Last 4 digits of the tax ID only"),
  is_1099_vendor: z.boolean().optional(),
  default_account: z
    .string()
    .nullable()
    .optional()
    .describe("Default expense or income account, ID or code; null clears it"),
  default_terms: z
    .string()
    .max(100)
    .nullable()
    .optional()
    .describe(
      `Customers: terms for new invoices, used before the organization's default. A preset (${TERM_PRESETS.filter((t) => t !== ON_DUE_DATE).join(", ")}) or custom text; null clears it`,
    ),
  notes: z.string().max(5000).nullable().optional(),
};

/** Resolve `default_account` (ID or code) to `default_account_id`, keeping undefined and null as they are. */
async function defaultAccountId(t: ToolCtx, ref: string | null | undefined) {
  if (ref === undefined || ref === null) return ref;
  return accountId(t, ref);
}

tool({
  name: "create_contact",
  title: "Add a customer or vendor",
  description:
    "Add a customer or vendor, for example when one is missing before create_bill_draft or create_invoice_draft. Check list_contacts with include_archived: true first so you don't create a duplicate; to bring back an archived contact use update_contact with archived: false instead. Applies right away and is recorded in the audit log; it is not a proposal and does not go to the review queue, because contacts don't touch the books.",
  write: true,
  money: false,
  input: z.object({
    kind: z.enum(["customer", "vendor", "both"]),
    name: z.string().trim().min(1).max(200),
    ...ContactFields,
  }),
  async run(t, i) {
    requireWriter(t);
    const { default_account, ...rest } = i;
    const default_account_id = await defaultAccountId(t, default_account);
    const c = await t.scope.handle.write((tx) =>
      createContactTx(tx, t.scope.id, t.scope.actor, { ...rest, default_account_id }),
    );
    return {
      contact: contactView(c),
      message: "Created. Contacts apply directly; this did not go to the review queue.",
    };
  },
});

tool({
  name: "update_contact",
  title: "Update or archive a customer or vendor",
  description:
    "Change a customer's or vendor's details, archive one (archived: true), or bring an archived one back (archived: false). Only the fields you pass change. Applies right away and is recorded in the audit log; it is not a proposal and does not go to the review queue. To add a new contact use create_contact.",
  write: true,
  money: false,
  input: z.object({
    contact_id: z.string(),
    kind: z.enum(["customer", "vendor", "both"]).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    ...ContactFields,
    archived: z.boolean().optional(),
  }),
  async run(t, i) {
    requireWriter(t);
    const { contact_id, default_account, ...rest } = i;
    const default_account_id = await defaultAccountId(t, default_account);
    const c = await t.scope.handle.write((tx) =>
      updateContactTx(tx, t.scope.id, t.scope.actor, contact_id, { ...rest, default_account_id }),
    );
    return {
      contact: contactView(c),
      message: "Updated. Contacts apply directly; this did not go to the review queue.",
    };
  },
});

// ----------------------------------------------------------------------------- receipts

/** The two ways to get a receipt into Cosimo from a chat with an assistant (SKILL.md). */
const RECEIPT_FLOWS =
  "Two flows: (a) the person snaps the receipt in Cosimo, then you call list_receipts and get_receipt (which shows you the image) and fill in the fields with update_receipt; (b) the person shares a photo with you in chat, you read it and call create_receipt with the fields, then give the person the `attach_url` from the result so they can add the same photo in Cosimo (you can't forward a chat photo's bytes to this tool).";
const RECEIPTS_DIRECT =
  "Receipts apply immediately and are recorded in the audit log; they are not proposals and don't go to the review queue. Categorizing the matched transaction still goes through review.";

const ReceiptFields = {
  merchant: z.string().max(200).nullable().optional(),
  date: IsoDate.nullable().optional().describe("Receipt date, YYYY-MM-DD. Defaults to today."),
  time: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "HH:MM")
    .nullable()
    .optional()
    .describe("Time on the receipt, HH:MM"),
  amount: cents(
    "What the card is charged, tip included: the receipt's grand total plus any tip written in.",
    "positive",
  )
    .nullable()
    .optional(),
  pre_tip_amount: cents(
    "The total before the tip (subtotal plus tax), when a tip may be added; lets a charge with a different tip still match.",
    "nonnegative",
  )
    .nullable()
    .optional(),
  tax_amount: cents(undefined, "nonnegative").nullable().optional(),
  tip_amount: cents(undefined, "nonnegative").nullable().optional(),
  bank_account_id: z
    .string()
    .nullable()
    .optional()
    .describe("Paid with: the bank or card account (from list_uncategorized_transactions' bank_accounts)."),
  account: z.string().nullable().optional().describe("Expense account to categorize it to, ID or code"),
  contact_id: z.string().nullable().optional().describe("The vendor, from list_contacts"),
  memo: z.string().max(1000).nullable().optional(),
  business_purpose: z.string().max(1000).nullable().optional().describe("Why it was a business expense"),
  attendees: z.string().max(1000).nullable().optional().describe("Who else was there, for meals"),
  location: z.string().max(200).nullable().optional().describe("City and state, or address"),
  paid_with_note: z
    .string()
    .max(200)
    .nullable()
    .optional()
    .describe(
      'How it was paid when not from one of the org\'s bank accounts, such as "Steve\'s personal Amex" or "cash". Added to the booked entry\'s memo.',
    ),
};

type ReceiptToolFields = {
  [K in keyof typeof ReceiptFields]?: z.output<(typeof ReceiptFields)[K]>;
};

async function receiptInput(t: ToolCtx, i: ReceiptToolFields): Promise<ReceiptInput> {
  const out: ReceiptInput = { extraction_source: "assistant" };
  const map: [keyof ReceiptToolFields, keyof ReceiptInput][] = [
    ["merchant", "merchant"],
    ["date", "receipt_date"],
    ["time", "receipt_time"],
    ["amount", "amount"],
    ["pre_tip_amount", "pre_tip_amount"],
    ["tax_amount", "tax_amount"],
    ["tip_amount", "tip_amount"],
    ["bank_account_id", "bank_account_id"],
    ["contact_id", "contact_id"],
    ["memo", "memo"],
    ["business_purpose", "business_purpose"],
    ["attendees", "attendees"],
    ["location", "location"],
    ["paid_with_note", "paid_with_note"],
  ];
  for (const [from, to] of map) if (i[from] !== undefined) (out as Record<string, unknown>)[to] = i[from];
  if (i.account !== undefined) out.account_id = i.account === null ? null : await accountId(t, i.account);
  return out;
}

function receiptOut(t: ToolCtx, r: ReceiptView) {
  return { receipt: r, attach_url: receiptAttachUrl(t.ctx.config.server.public_url, t.scope.id, r.id) };
}

/**
 * A record's files as MCP content after the tool's JSON: a PDF as an embedded resource, an image as
 * image content. A file that is missing or can't be shown becomes a note. `hint` says what to do then.
 */
async function filesAsContent(
  t: ToolCtx,
  files: { id: string; filename: string }[],
  max: number,
  hint: string,
) {
  const db = t.scope.handle.db;
  const extra: McpContent[] = [];
  const notes: string[] = [];
  const base = t.ctx.config.server.public_url.replace(/\/$/, "");
  for (const f of files.slice(0, max)) {
    const att = await mustGetAttachment(db, f.id);
    const bytes = await (t.ctx.services.storage as BlobStore).get(att.storageKey);
    if (!bytes) notes.push(`The file ${f.filename} is missing from storage.`);
    else if (att.mimeType === "application/pdf") {
      extra.push({
        type: "resource",
        resource: {
          uri: `${base}/api/v1/orgs/${t.scope.id}/attachments/${f.id}`,
          mimeType: "application/pdf",
          blob: Buffer.from(bytes).toString("base64"),
        },
      });
    } else {
      const img = await assistantImage(bytes, att.mimeType);
      if (img)
        extra.push({
          type: "image",
          data: Buffer.from(img.data).toString("base64"),
          mimeType: img.mimeType,
        });
      else
        notes.push(
          `The file ${f.filename} can't be shown to you (an unsupported or very large image). ${hint}`,
        );
    }
  }
  return { extra, notes };
}

/** The largest file `create_receipt` accepts as base64, decoded. */
export const MCP_RECEIPT_MAX_BYTES = 10 * 1024 * 1024;
/** How many of a receipt's files `get_receipt` sends. */
const MCP_RECEIPT_MAX_FILES = 4;

tool({
  name: "list_receipts",
  title: "Receipts in the inbox",
  description: `Receipts captured in Cosimo, newest first; by default those still in the inbox (no bank transaction matched yet). Each has its fields, its file (if any), and the matched or suggested transaction. A receipt with \`extraction_source: manual\` and missing fields may need you to read its image (get_receipt) and fill them in (update_receipt). ${RECEIPT_FLOWS} Pass next_cursor back as cursor for more.`,
  money: true,
  input: z.object({
    status: z
      .array(z.enum(["inbox", "matched", "booked", "dismissed"]))
      .default(["inbox"])
      .describe("Which receipts; default the inbox"),
    no_bank_account: z
      .boolean()
      .optional()
      .describe(
        "Only receipts with no bank account (paid personally or in cash): these wait for book_receipt",
      ),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  }),
  async run(t, i) {
    return listReceipts(t.scope.handle.db, t.scope.id, {
      status: i.status,
      noBankAccount: i.no_bank_account,
      limit: i.limit,
      cursor: i.cursor,
    });
  },
});

tool({
  name: "get_receipt",
  title: "Read a receipt and its image",
  description: `One receipt with its fields, the bank transactions that could be it (\`candidates\`, best first), and \`attach_url\` (the receipt's page in Cosimo, where the person can add more files or replace one). Each of its files (\`attachments\`, oldest first, up to ${MCP_RECEIPT_MAX_FILES}) follows the JSON: an image as image content (a JPEG, up to 1568 px on the long edge), a PDF as an embedded resource. Read it to fill in the fields with update_receipt. ${RECEIPT_FLOWS}`,
  money: true,
  input: z.object({ receipt_id: z.string() }),
  async run(t, i) {
    const db = t.scope.handle.db;
    const r = await mustGetReceipt(db, i.receipt_id);
    const view = await receiptView(db, t.scope.id, r);
    const out: Record<string, unknown> = {
      ...receiptOut(t, view),
      candidates: await receiptCandidates(db, r.id),
    };
    const { extra, notes } = await filesAsContent(
      t,
      view.attachments,
      MCP_RECEIPT_MAX_FILES,
      "Ask the person for the receipt's details, or to replace the file with a JPEG at attach_url.",
    );
    if (!view.attachments.length)
      notes.push("No file is attached to this receipt yet; the person can add one at attach_url.");
    else if (view.attachments.length > MCP_RECEIPT_MAX_FILES)
      notes.push(
        `Only the first ${MCP_RECEIPT_MAX_FILES} of its ${view.attachments.length} files are shown; the person can see them all at attach_url.`,
      );
    if (notes.length) out.image_note = notes.join(" ");
    return withContent(out, extra);
  },
});

tool({
  name: "create_receipt",
  title: "Capture a receipt",
  description: `Capture a receipt from its details, for example after reading a photo the person shared in chat. Give at least the amount (or file_base64). \`amount\` is what the card is charged, tip included; give pre_tip_amount too when a tip may be added later. Cosimo matches the receipt to its bank transaction when the feed brings it (or now, if it is already here) and suggests its account and memo on Categorize. The result includes \`attach_url\`: give it to the person so they can add the photo in Cosimo. file_base64 is for a file you actually hold as bytes (up to 10 MB; JPEG, PNG, WebP, GIF, PDF, or HEIC, which is converted to JPEG). ${RECEIPTS_DIRECT}`,
  write: true,
  money: true,
  input: z.object({
    ...ReceiptFields,
    file_base64: z.string().optional().describe("The receipt file, base64-encoded (max 10 MB decoded)"),
    filename: z.string().max(255).optional().describe("Name of the file in file_base64"),
  }),
  async run(t, i) {
    requireWriter(t);
    const { file_base64, filename, ...fields } = i;
    const input = await receiptInput(t, fields);
    let blob: Awaited<ReturnType<typeof storeBlob>> | null = null;
    if (file_base64) {
      const b64 = file_base64.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
      if (Math.floor((b64.length * 3) / 4) > MCP_RECEIPT_MAX_BYTES + 2)
        throw unprocessable("The file is larger than 10 MB.", "too_large");
      const bytes = new Uint8Array(Buffer.from(b64, "base64"));
      if (bytes.byteLength > MCP_RECEIPT_MAX_BYTES)
        throw unprocessable("The file is larger than 10 MB.", "too_large");
      blob = await storeBlob(
        t.ctx.services.storage as BlobStore,
        t.scope.id,
        await normalizeUpload({ filename: filename ?? "receipt", type: "", bytes }),
      );
    }
    const r = await t.scope.handle.write((tx) => createReceiptTx(tx, t.scope.id, t.scope.actor, input, blob));
    const view = await receiptView(t.scope.handle.db, t.scope.id, r);
    return {
      ...receiptOut(t, view),
      message: `Created. ${view.status === "matched" ? "It was matched to its bank transaction. " : ""}Receipts apply directly; this did not go to the review queue.${view.attachment ? "" : " Give the person attach_url to add the photo."}`,
    };
  },
});

tool({
  name: "update_receipt",
  title: "Fill in or correct a receipt",
  description: `Change a receipt's fields, for example after reading its image with get_receipt. Only the fields you pass change; null clears one. \`amount\` is what the card is charged, tip included. Changing the amount, pre-tip amount, date, merchant, or bank account of a receipt in the inbox matches it again. ${RECEIPTS_DIRECT}`,
  write: true,
  money: true,
  input: z.object({ receipt_id: z.string(), ...ReceiptFields }),
  async run(t, i) {
    requireWriter(t);
    const { receipt_id, ...fields } = i;
    const input = await receiptInput(t, fields);
    const r = await t.scope.handle.write((tx) =>
      updateReceiptTx(tx, t.scope.id, t.scope.actor, receipt_id, input),
    );
    return {
      ...receiptOut(t, await receiptView(t.scope.handle.db, t.scope.id, r)),
      message: "Updated. Receipts apply directly; this did not go to the review queue.",
    };
  },
});

tool({
  name: "match_receipt",
  title: "Match a receipt to a bank transaction",
  description: `Match a receipt to the bank or card transaction it paid for (a candidate from get_receipt, or one from search_transactions). The receipt's file is linked to the transaction, and its account and memo become the transaction's suggestion on Categorize. This does not categorize the transaction; categorize_transaction does, through review. ${RECEIPTS_DIRECT}`,
  write: true,
  money: true,
  input: z.object({ receipt_id: z.string(), transaction_id: z.string() }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write((tx) =>
      matchReceiptTx(tx, t.scope.id, t.scope.actor, i.receipt_id, i.transaction_id),
    );
    return {
      ...receiptOut(t, await receiptView(t.scope.handle.db, t.scope.id, r)),
      message: "Matched. Receipts apply directly; categorizing the transaction still goes through review.",
    };
  },
});

tool({
  name: "unmatch_receipt",
  title: "Not this receipt",
  description: `Undo a receipt's match, or turn down the transaction suggested for it. That transaction is remembered as not this receipt and won't be matched or suggested again; the receipt goes back to the inbox and may be matched to another. ${RECEIPTS_DIRECT}`,
  write: true,
  money: true,
  input: z.object({ receipt_id: z.string() }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write((tx) =>
      unmatchReceiptTx(tx, t.scope.id, t.scope.actor, i.receipt_id),
    );
    return {
      ...receiptOut(t, await receiptView(t.scope.handle.db, t.scope.id, r!)),
      message: "Unmatched. Receipts apply directly; this did not go to the review queue.",
    };
  },
});

tool({
  name: "dismiss_receipt",
  title: "Dismiss a receipt",
  description: `Take a receipt out of the inbox without booking it, for example a personal purchase or a duplicate. A person can restore it in Cosimo. Only receipts in the inbox can be dismissed (unmatch a matched one first). ${RECEIPTS_DIRECT}`,
  write: true,
  money: true,
  input: z.object({ receipt_id: z.string(), reason: z.string().max(500).optional() }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write((tx) =>
      dismissReceiptTx(tx, t.scope.id, t.scope.actor, i.receipt_id, i.reason ?? null),
    );
    return {
      ...receiptOut(t, await receiptView(t.scope.handle.db, t.scope.id, r)),
      message: "Dismissed. Receipts apply directly; this did not go to the review queue.",
    };
  },
});

tool({
  name: "book_receipt",
  title: "Book a receipt that has no bank transaction",
  description: `Book a receipt that will never meet a bank transaction, typically one paid on a personal card or in cash. Set the receipt's account (the expense) and amount with update_receipt first: booking uses them, with the merchant, purpose, and paid_with_note for the memo. \`as: "entry"\` debits the receipt's account and credits credit_account; credit_account defaults to the org's "Due to …" liability (what the business owes the owner who paid), so check the org profile and notes in case another account is used. \`as: "bill"\` drafts a bill from the vendor (vendor_id, else the receipt's contact). Either way the receipt's files are linked to the new entry or bill, and it goes to the review queue unless a policy approves it. A receipt matched to a bank transaction is refused: categorize that transaction instead.`,
  write: true,
  money: true,
  input: z.object({
    receipt_id: z.string(),
    as: z.enum(["entry", "bill"]),
    credit_account: z
      .string()
      .optional()
      .describe('For as "entry": the account to credit, ID or code. Defaults to the "Due to …" liability.'),
    vendor_id: z
      .string()
      .optional()
      .describe('For as "bill": the vendor; defaults to the receipt\'s contact'),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const db = t.scope.handle.db;
    if (i.as === "bill") {
      const out = await t.scope.handle.write(async (tx) => {
        const r = await bookReceiptTx(tx, t.scope.id, t.scope.actor, i.receipt_id, {
          as: "bill",
          vendor_id: i.vendor_id ?? null,
          rationale: i.rationale,
        });
        const bill = (await tx.select().from(org.bills).where(eq(org.bills.id, r.target.id)).get())!;
        return holdOrFinalizeBillTx(t, tx, bill, i.rationale);
      });
      const view = await receiptView(db, t.scope.id, await mustGetReceipt(db, i.receipt_id));
      return { ...out, receipt: view };
    }
    const credit = i.credit_account ? await accountId(t, i.credit_account) : await dueToAccountId(db);
    if (!credit)
      throw unprocessable(
        'No default account to credit: this org has no single "Due to …" liability. Pass credit_account (ID or code), for example the owner\'s equity or a loan account; check the org profile and notes.',
        "missing_credit_account",
      );
    const r = await t.scope.handle.write((tx) =>
      bookReceiptTx(tx, t.scope.id, t.scope.actor, i.receipt_id, {
        as: "entry",
        credit_account_id: credit,
        rationale: i.rationale,
      }),
    );
    return { ...outcome(r.result!), receipt: await receiptView(db, t.scope.id, r.receipt) };
  },
});

const ATTACHMENT_TARGETS_MCP = [
  "journal_entry",
  "bill",
  "invoice",
  "receipt",
  "bank_transaction",
  "reconciliation",
] as const;
type McpAttachmentTarget = (typeof ATTACHMENT_TARGETS_MCP)[number];

/** Refuses a target that doesn't exist (linkAttachmentTx doesn't check). */
async function assertTargetExists(db: OrgDb | OrgTx, type: McpAttachmentTarget, id: string) {
  const table = {
    journal_entry: org.journalEntries,
    bill: org.bills,
    invoice: org.invoices,
    receipt: org.receipts,
    bank_transaction: org.bankTransactions,
    reconciliation: org.reconciliations,
  }[type];
  const row = await db.select({ id: table.id }).from(table).where(eq(table.id, id)).get();
  if (!row) throw notFound(`The ${type.replace("_", " ")} ${id}`);
}

tool({
  name: "list_attachments",
  title: "Files on a record",
  description:
    "The files (receipts, bill PDFs) linked to a journal entry, bill, invoice, receipt, bank transaction, or reconciliation (its statements), newest first, with their attachment IDs. Use an ID with link_attachment to link the same file to another record. download_url needs the person's sign-in; to see a receipt's image, use get_receipt.",
  money: false,
  input: z.object({
    target_type: z.enum(ATTACHMENT_TARGETS_MCP),
    target_id: z.string(),
  }),
  async run(t, i) {
    const db = t.scope.handle.db;
    await assertTargetExists(db, i.target_type, i.target_id);
    const base = t.ctx.config.server.public_url.replace(/\/$/, "");
    const files = await listAttachments(db, { type: i.target_type, id: i.target_id });
    return {
      data: files.map((f) => ({
        ...f,
        download_url: `${base}/api/v1/orgs/${t.scope.id}/attachments/${f.id}`,
      })),
    };
  },
});

tool({
  name: "link_attachment",
  title: "Link a file to another record",
  description:
    "Link a file that is already in Cosimo (an attachment ID from list_attachments or a receipt's attachments) to a journal entry, bill, invoice, receipt, bank transaction, or reconciliation (as a statement), for example a receipt's photo to the entry that books it. The file is not copied, and its other links stay. Linking to a receipt adds it to the receipt's files (and to the records the receipt is matched or booked to). This applies directly and is recorded in the audit log; it is not a proposal and doesn't go to the review queue. Uploading a new file isn't possible here: give the person a receipt's attach_url instead.",
  write: true,
  money: false,
  input: z.object({
    attachment_id: z.string(),
    target_type: z.enum(ATTACHMENT_TARGETS_MCP),
    target_id: z.string(),
  }),
  async run(t, i) {
    requireWriter(t);
    const target = { type: i.target_type, id: i.target_id };
    await t.scope.handle.write(async (tx) => {
      await mustGetAttachment(tx, i.attachment_id);
      await assertTargetExists(tx, i.target_type, i.target_id);
      if (i.target_type === "receipt")
        await linkReceiptFileTx(tx, t.scope.id, t.scope.actor, i.target_id, i.attachment_id);
      else await linkAttachmentTx(tx, t.scope.id, t.scope.actor, i.attachment_id, target);
    });
    return {
      attachment_id: i.attachment_id,
      target,
      message: "Linked. Files apply directly; this did not go to the review queue.",
    };
  },
});

// ---------------------------------------------------------------------------
// Reconciliation: the agent prepares it; a person uploads the statement and completes it
// ---------------------------------------------------------------------------

/** How many of a reconciliation's statement files `read_statement` sends. */
const MCP_STATEMENT_MAX_FILES = 2;
const RECON_FLOW =
  "Reconciliation applies directly and is recorded in the audit log; it is not a proposal and doesn't go to the review queue. Only a person can complete, discard, or undo a reconciliation: give them reconcile_url, where they upload the statement, resolve or dismiss open flags, and click Complete.";

function reconOut(t: ToolCtx, r: { id: string }) {
  return { reconcile_url: reconcileUrl(t.ctx.config.server.public_url, t.scope.id, r.id) };
}

tool({
  name: "list_reconciliations",
  title: "List reconciliations",
  description: `Reconciliations, newest statement first, each with statement_count (files attached), open_flag_count, and reconcile_url. Filter by account, status, or has_statement: false lists reconciliations (completed ones too) that have no statement yet, so you can hand the person their reconcile_url to upload it. ${RECON_FLOW}`,
  money: true,
  input: z.object({
    account_id: z.string().optional().describe("The ledger account ID or code of the bank or card account"),
    status: z.enum(["in_progress", "completed", "undone"]).optional(),
    has_statement: z.boolean().optional().describe("true: with a statement file; false: without one"),
  }),
  async run(t, i) {
    const account = i.account_id ? await accountId(t, i.account_id) : undefined;
    const rows = await listRecons(t.scope.handle.db, account);
    return {
      data: rows
        .filter((r) => !i.status || r.status === i.status)
        .filter((r) => i.has_statement === undefined || r.statement_count > 0 === i.has_statement)
        .map((r) => ({ ...r, ...reconOut(t, r) })),
    };
  },
});

tool({
  name: "get_reconciliation",
  title: "A reconciliation with its lines and flags",
  description: `One reconciliation: its balances and difference, the candidate lines (id, date, memo, amount in statement sign, cleared), its flags, its statement files (metadata only; read them with read_statement), and reconcile_url. ${RECON_FLOW}`,
  money: true,
  input: z.object({ reconciliation_id: z.string() }),
  async run(t, i) {
    const d = await reconLines(t.scope.handle.db, i.reconciliation_id);
    return {
      reconciliation: d.reconciliation,
      lines: d.lines.map((l) => ({
        id: l.id,
        date: l.date,
        memo: l.memo ?? l.description,
        amount: l.amount,
        cleared: l.cleared,
      })),
      flags: d.flags,
      statements: d.statements,
      ...reconOut(t, d.reconciliation),
    };
  },
});

tool({
  name: "read_statement",
  title: "Read a reconciliation's statement",
  description: `The statement files attached to a reconciliation (up to ${MCP_STATEMENT_MAX_FILES}, newest first), after the JSON: a PDF as an embedded resource, an image as image content. Read it, compare it with get_reconciliation's lines, clear the lines that match (clear_reconciliation_lines), and flag the rest (flag_reconciliation_item). It is separate from get_reconciliation so checking the state again doesn't resend the file. If none is attached, give the person reconcile_url to upload it.`,
  money: false,
  input: z.object({ reconciliation_id: z.string() }),
  async run(t, i) {
    const db = t.scope.handle.db;
    const r = await mustGetRecon(db, i.reconciliation_id);
    const files = await listAttachments(db, { type: "reconciliation", id: r.id });
    const { extra, notes } = await filesAsContent(
      t,
      files,
      MCP_STATEMENT_MAX_FILES,
      "Ask the person to read you the figures, or to upload a PDF or JPEG at reconcile_url.",
    );
    const out: Record<string, unknown> = {
      reconciliation_id: r.id,
      statements: files,
      ...reconOut(t, r),
    };
    if (!files.length)
      notes.push("No statement is attached yet. Give the person reconcile_url so they can upload it.");
    else if (files.length > MCP_STATEMENT_MAX_FILES)
      notes.push(
        `Only the first ${MCP_STATEMENT_MAX_FILES} of its ${files.length} files are shown; the person can see them all at reconcile_url.`,
      );
    if (notes.length) out.note = notes.join(" ");
    return withContent(out, extra);
  },
});

tool({
  name: "start_reconciliation",
  title: "Start reconciling an account",
  description: `Start a reconciliation of a bank, card, or other balance sheet account against a statement, with the statement's end date and ending balance (read from a statement the person shared). Only one can be in progress per account. The result includes reconcile_url: give it to the person so they can upload the statement file. ${RECON_FLOW}`,
  write: true,
  money: true,
  input: z.object({
    account_id: z.string().describe("Account ID or code of the account being reconciled"),
    statement_end_date: IsoDate,
    statement_ending_balance: cents("The statement's ending balance, in the statement's sign."),
    rationale: z.string().min(3).max(2000).describe("Why you are starting it; recorded in the audit log."),
  }),
  async run(t, i) {
    requireWriter(t);
    const account = await accountId(t, i.account_id);
    const r = await t.scope.handle.write((tx) =>
      startReconTx(tx, t.scope.id, t.scope.actor, {
        account_id: account,
        statement_end_date: i.statement_end_date,
        statement_ending_balance: i.statement_ending_balance,
        rationale: i.rationale,
      }),
    );
    return {
      reconciliation: r,
      ...reconOut(t, r),
      message:
        "Started. Give the person reconcile_url so they can upload the statement; meanwhile clear matching lines with clear_reconciliation_lines.",
    };
  },
});

tool({
  name: "clear_reconciliation_lines",
  title: "Mark reconciliation lines cleared or uncleared",
  description: `Mark lines of an in-progress reconciliation cleared (they appear on the statement) or uncleared. Line IDs come from get_reconciliation. Returns the reconciliation with its \`difference\` (statement ending balance minus cleared balance); it must be 0 before a person can complete it. ${RECON_FLOW}`,
  write: true,
  money: true,
  input: z.object({
    reconciliation_id: z.string(),
    line_ids: z.array(z.string()).min(1).max(500),
    cleared: z.boolean(),
    rationale: z
      .string()
      .min(3)
      .max(2000)
      .describe("Why these lines match the statement; recorded in the audit log."),
  }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write(async (tx) => {
      const view = await toggleLinesTx(tx, i.reconciliation_id, i.line_ids, i.cleared);
      await appendAudit(tx, t.scope.id, t.scope.actor, {
        action: "reconciliation.clear",
        targetType: "reconciliation",
        targetId: i.reconciliation_id,
        after: { line_ids: i.line_ids, cleared: i.cleared, rationale: i.rationale },
      });
      return view;
    });
    return { reconciliation: r, ...reconOut(t, r) };
  },
});

tool({
  name: "flag_reconciliation_item",
  title: "Flag something that does not reconcile",
  description: `Flag a difference between the statement and the books on an in-progress reconciliation. While any flag is open, a person cannot complete it. kind: \`missing_from_books\` (on the statement, not in Cosimo; needs date, amount, description), \`not_on_statement\` (a Cosimo line the statement doesn't show; needs journal_line_id), \`mismatch\` (same item, different amount or date; needs journal_line_id and the statement's amount or date), \`beginning_balance\` (the statement's opening balance differs from the reconciliation's; amount is the statement's), or \`other\`. amount is the statement's figure in statement sign. After the fix lands (for example a missing transaction is booked), resolve your own flag with resolve_reconciliation_flag. ${RECON_FLOW}`,
  write: true,
  money: true,
  input: z.object({
    reconciliation_id: z.string(),
    kind: z.enum(FLAG_KINDS),
    description: z.string().min(1).max(1000),
    date: IsoDate.optional(),
    amount: cents("The statement's figure, in statement sign.").optional(),
    journal_line_id: z.string().optional().describe("A line ID from get_reconciliation"),
  }),
  async run(t, i) {
    requireWriter(t);
    const { reconciliation_id, ...input } = i;
    const flag = await t.scope.handle.write((tx) =>
      createFlagTx(tx, t.scope.id, t.scope.actor, reconciliation_id, input),
    );
    return { flag, ...reconOut(t, { id: reconciliation_id }) };
  },
});

tool({
  name: "resolve_reconciliation_flag",
  title: "Resolve a flag you raised",
  description: `Mark a flag you raised as resolved, with a note on what fixed it, once the fix has landed. You can resolve only flags you created, and you cannot dismiss any; a person resolves or dismisses the rest. ${RECON_FLOW}`,
  write: true,
  money: false,
  input: z.object({ flag_id: z.string(), note: z.string().min(1).max(1000) }),
  async run(t, i) {
    requireWriter(t);
    const flag = await t.scope.handle.write((tx) =>
      resolveFlagTx(tx, t.scope.id, t.scope.actor, i.flag_id, { status: "resolved", note: i.note }),
    );
    return { flag, ...reconOut(t, { id: flag.reconciliation_id }) };
  },
});

tool({
  name: "propose_reversal",
  title: "Propose reversing a posted entry",
  description:
    "Propose cancelling a posted journal entry with a reversal: a new entry with every line negated, dated the original's date unless you give one. It waits in the review queue like any other proposal. To fix an entry rather than cancel it, use propose_replacement. Entries created by an invoice, bill, or payment are refused: for a payment recorded on the wrong date use propose_payment_date_change; otherwise explain the fix to the person, who can void or edit the document. An entry that is already reversed, or has a reversal or replacement waiting, is refused too.",
  write: true,
  money: false,
  input: z.object({
    entry_id: z.string(),
    date: IsoDate.optional().describe("Defaults to the original entry's date"),
    memo: z.string().max(500).optional(),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write(async (tx) => {
      await assertNoPendingReplacement(tx, i.entry_id);
      return reverseEntryTx(tx, t.scope.id, t.scope.actor, i.entry_id, {
        date: i.date,
        memo: i.memo ?? null,
        rationale: i.rationale,
      });
    });
    return outcome(r);
  },
});

tool({
  name: "propose_replacement",
  title: "Propose correcting a posted entry",
  description:
    "Propose correcting a posted journal entry: the original is reversed and a corrected entry (the date, memo, and balanced lines you give, in the same format as create_manual_entry) is posted in its place. It is one review item: a person approves both halves together or neither, and nothing changes until then. Use get_entry first to see the original's lines. A line's contact_id sets its contact (copy the original's to keep it). The original's files are linked to the replacement unless keep_attachments is false, and a receipt booked to the original points at the replacement. Entries created by an invoice, bill, or payment are refused (for a payment's date, use propose_payment_date_change). An entry that is already reversed, or has a reversal or replacement waiting, is refused too.",
  write: true,
  money: true,
  input: z.object({
    entry_id: z.string(),
    date: IsoDate,
    memo: z.string().max(500).optional(),
    lines: EntryLines,
    keep_attachments: z
      .boolean()
      .default(true)
      .describe("Link the original's files (receipts) to the replacement. Default true."),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const lines = await entryLines(t, i.lines);
    const r = await t.scope.handle.write((tx) =>
      proposeReplacementTx(tx, t.scope.id, t.scope.actor, i.entry_id, {
        date: i.date,
        memo: i.memo ?? null,
        lines,
        rationale: i.rationale,
        keep_attachments: i.keep_attachments,
      }),
    );
    if (r.reviewItemId)
      return {
        status: "pending_review",
        review_item_id: r.reviewItemId,
        reversal_entry_id: null,
        replacement_entry_id: null,
        message:
          "Proposed. The reversal and the corrected entry wait in the review queue as one item; nothing changes until a person approves it.",
      };
    return {
      status: "posted",
      review_item_id: null,
      reversal_entry_id: r.reversal?.entry.id ?? null,
      replacement_entry_id: r.replacement?.entry.id ?? null,
      message:
        "Applied: a review policy approved it automatically, so the original is reversed and the correction posted.",
    };
  },
});

tool({
  name: "propose_payment_date_change",
  title: "Propose a new date for a payment",
  description:
    "Propose moving a recorded payment (to a vendor or from a customer) to a different date, typically to match the date the bank shows. Payment IDs come from list_bill_payments or list_invoice_payments, or from a journal entry's source_id when its source_type is bill_payment or invoice_payment. On approval the payment's entry is reversed on its original date and posted again on the new date; the bills or invoices it pays stay paid, and a matched bank transaction stays matched. It is one review item and changes nothing until a person approves it. Refuses a voided payment, one not yet posted, one in a completed bank reconciliation, or one with a date change already waiting.",
  write: true,
  money: false,
  input: z.object({ payment_id: z.string(), date: IsoDate, rationale: Rationale }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write((tx) =>
      proposePaymentRedateTx(tx, t.scope.id, t.scope.actor, i.payment_id, i.date, i.rationale),
    );
    if (r.reviewItemId)
      return {
        status: "pending_review",
        review_item_id: r.reviewItemId,
        entry_id: null,
        message:
          "Proposed. The date change waits in the review queue; nothing changes until a person approves it.",
      };
    return {
      status: "posted",
      review_item_id: null,
      entry_id: r.entry?.id ?? null,
      message: `Applied: a review policy approved it automatically, so the payment is now dated ${i.date}.`,
    };
  },
});

const TemplateLineArg = z.object({
  account: z.string().describe("Account ID or code"),
  description: z.string().max(1000).optional().describe("May use period placeholders such as {month}"),
  quantity: z.number().positive().optional().describe("Invoices: quantity, default 1"),
  unit_price: cents("Invoices: price per unit.").optional(),
  amount: cents("Bills: the line amount. Entries: debit positive, credit negative.").optional(),
  contact_id: z.string().optional().describe("Entries: a contact for this line"),
});

/** Template lines from tool input, shaped for the kind, with account codes resolved to IDs. */
async function templateLines(t: ToolCtx, kind: TemplateKind, lines: z.output<typeof TemplateLineArg>[]) {
  const out: TemplateLine[] = [];
  for (const l of lines) {
    const account_id = await accountId(t, l.account);
    if (kind === "invoice") {
      const price = l.unit_price ?? l.amount;
      if (price == null) throw unprocessable("Give each invoice line a unit_price.", "invalid_amount");
      out.push({
        description: l.description ?? null,
        quantity_milli: Math.round((l.quantity ?? 1) * 1000),
        unit_price: price,
        account_id,
      });
    } else if (kind === "bill") {
      const amount = l.amount ?? (l.unit_price != null ? Math.round(l.unit_price * (l.quantity ?? 1)) : null);
      if (amount == null) throw unprocessable("Give each bill line an amount.", "invalid_amount");
      out.push({ description: l.description ?? null, amount, account_id });
    } else {
      if (l.amount == null) throw unprocessable("Give each entry line an amount.", "invalid_amount");
      out.push({
        account_id,
        amount: l.amount,
        description: l.description ?? null,
        contact_id: l.contact_id ?? null,
      });
    }
  }
  return out;
}

/** Keep only the keys that were given, so an update changes just those fields. */
function given<T extends object>(o: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

tool({
  name: "propose_recurring_template",
  title: "Propose a recurring invoice, bill, or journal entry",
  description:
    "Propose a template that creates an invoice, bill, or balanced journal entry on a schedule, or propose changing, pausing, or resuming one (template IDs come from list_recurring_templates). Use it for things that repeat on a fixed schedule: a monthly software subscription or reimbursement, rent, a retainer invoice, or monthly amortization of a prepaid expense. For a single, one-off entry use create_manual_entry instead. Nothing runs or changes until a person approves it in the review queue. Schedule: unit day|week|month|year with interval (quarterly is month with interval 3); anchor_day 1-31 or -1 for the last day of the month (month and year only, defaults to the start date's day); start_date; end_date or max_occurrences, not both. Run mode: draft (default) creates drafts; post posts each one, still through the review threshold and policies; post_and_send (invoices only) also emails the customer and is always reviewed. Memo, terms, bill_number, and line descriptions may use {month}, {year}, {quarter}, {period}, {date}, with offsets like {month-1}, filled from each run's date. For update, pass only the fields to change; lines replace all lines. Accounts may be IDs or codes.",
  write: true,
  money: true,
  input: z.object({
    action: z.enum(["create", "update", "pause", "resume"]),
    template_id: z.string().optional().describe("Required for update, pause, and resume"),
    kind: z.enum(["invoice", "bill", "entry"]).optional().describe("Required for create"),
    name: z.string().trim().min(1).max(200).optional().describe("Required for create"),
    contact_id: z
      .string()
      .nullable()
      .optional()
      .describe("The customer (invoices) or vendor (bills); optional for entries"),
    run_mode: z.enum(["draft", "post", "post_and_send"]).optional().describe("Defaults to draft on create"),
    schedule: z
      .object({
        unit: z.enum(["day", "week", "month", "year"]).optional(),
        interval: z.number().int().min(1).max(1000).optional(),
        anchor_day: z.number().int().min(-1).max(31).nullable().optional(),
        start_date: IsoDate.optional(),
        end_date: IsoDate.nullable().optional(),
        max_occurrences: z.number().int().min(1).max(10_000).nullable().optional(),
      })
      .optional()
      .describe("Required for create (unit and start_date at least)"),
    memo: z.string().max(2000).nullable().optional(),
    terms: z
      .string()
      .max(100)
      .nullable()
      .optional()
      .describe(
        `Invoices: a preset (${TERM_PRESETS.join(", ")}) or custom text. A preset sets the due date, so leave due_days out or make it match (Net 30 needs 30); end-of-month presets can't have due_days; "On due date" needs due_days. Leave both out for the customer's or organization's default terms.`,
      ),
    due_days: z
      .number()
      .int()
      .min(0)
      .max(365)
      .nullable()
      .optional()
      .describe(
        "Invoices and bills: days until due. For an invoice with only due_days, the terms are derived from it",
      ),
    bill_number: z.string().max(60).nullable().optional(),
    lines: z.array(TemplateLineArg).min(1).max(200).optional().describe("Required for create"),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    let input: TemplateInput | undefined;
    if (i.action === "create") {
      if (!i.kind || !i.name || !i.lines || !i.schedule?.unit || !i.schedule.start_date)
        throw unprocessable(
          "To create a template give kind, name, schedule (unit and start_date at least), and lines.",
          "invalid_template",
        );
      input = {
        kind: i.kind,
        name: i.name,
        contact_id: i.contact_id ?? null,
        run_mode: i.run_mode ?? "draft",
        schedule: {
          unit: i.schedule.unit,
          interval: i.schedule.interval ?? 1,
          anchor_day: i.schedule.anchor_day ?? null,
          start_date: i.schedule.start_date,
          end_date: i.schedule.end_date ?? null,
          max_occurrences: i.schedule.max_occurrences ?? null,
        },
        template: {
          memo: i.memo ?? null,
          terms: i.terms ?? null,
          due_days: i.due_days ?? null,
          bill_number: i.bill_number ?? null,
          lines: await templateLines(t, i.kind, i.lines),
        },
      };
    } else if (!i.template_id) {
      throw unprocessable("Give the template_id to change.", "invalid_template");
    } else if (i.action === "update") {
      const cur = inputOf(await mustGetTemplate(t.scope.handle.db, i.template_id));
      input = {
        ...cur,
        ...given({ name: i.name, contact_id: i.contact_id, run_mode: i.run_mode }),
        schedule: { ...cur.schedule, ...given(i.schedule) },
        template: {
          ...cur.template,
          ...given({ memo: i.memo, terms: i.terms, due_days: i.due_days, bill_number: i.bill_number }),
          lines: i.lines ? await templateLines(t, cur.kind, i.lines) : cur.template.lines,
        },
      };
    }
    const r = await t.scope.handle.write((tx) =>
      proposeTemplateTx(tx, t.scope.id, t.scope.actor, {
        action: i.action,
        templateId: i.template_id,
        input,
        rationale: i.rationale,
      }),
    );
    // For a proposal, show the template as it will be once approved.
    const view = r.proposed ?? (await templateView(t.scope.handle.db, r.template));
    return {
      template_id: view.id,
      status: r.reviewItemId ? "pending_review" : view.status,
      review_item_id: r.reviewItemId,
      template: view,
      message: r.reviewItemId
        ? "Proposed. It waits in the review queue; nothing runs or changes until a person approves it."
        : "Applied: a review policy approved it automatically.",
    };
  },
});

tool({
  name: "append_note",
  title: "Record a bookkeeping note",
  description:
    'Record something durable you learned about how this business keeps its books, for example: "Payments from Acme are retainer billing, account 4010." Notes are dated, attributed to you, and read by future assistants (org://notes). Applies right away; it is not a proposal and does not go to the review queue. Never include secrets, passwords, or account numbers. For something specific to one write, put it in that tool\'s rationale instead of a note.',
  write: true,
  money: false,
  input: z.object({ note: z.string().min(3).max(10_000) }),
  async run(t, i) {
    requireWriter(t);
    const n = await t.scope.handle.write((tx) => appendNoteTx(tx, t.scope.id, t.scope.actor, i.note));
    return { note_id: n.id, created_at: n.created_at, message: "Noted." };
  },
});

const ForecastWindowArgs = {
  window: z
    .string()
    .optional()
    .describe("w13 (13 weeks, the default), m12 (12 months), or the ID of a saved window."),
  bucket: z.enum(["week", "month"]).optional().describe("With periods, a custom window starting today."),
  periods: z.number().int().min(1).max(104).optional(),
};
const ScenarioIdArg = z
  .string()
  .optional()
  .describe("A scenario from list_forecast_scenarios. Omit it for the baseline.");
const AssumptionsArg = z
  .object({
    collection_lag_days: z
      .number()
      .int()
      .min(-90)
      .max(365)
      .optional()
      .describe("Days customers pay after an invoice's due date (default 0); negative if they pay early."),
    bill_lag_days: z
      .number()
      .int()
      .min(-90)
      .max(365)
      .optional()
      .describe("Days the business pays a bill after its due date (default 0); negative if early."),
    min_cash_buffer: cents("Cash to keep on hand.", "nonnegative").optional(),
  })
  .describe("Assumptions this scenario changes; the rest use the baseline's.");

tool({
  name: "get_cash_forecast",
  title: "Get the cash forecast",
  description:
    "The cash forecast from today: opening cash (the cash accounts, not cards), buckets of expected inflows and outflows with their flows, the low point (the lowest balance and its date), and draw_capacity, which is how much the owner can draw now without cash dropping below the cash buffer. To recommend a draw, give draw_capacity.amount, then list draw_capacity.binding (the outflows that set the low point) and the drivers with how firm each is (booked, scheduled, pending, planned, draw), and surface every attention item so the person can correct stale information (a planned item past due, an overdue invoice, a stale bank feed). Open invoices count as coming in on their due date plus the scenario's collection lag (collection_lag_days, default 0), and open bills as going out on their due date plus bill_lag_days (default 0); invoice and bill flows carry due_date, which a shift override never moves. Flows with off_balance true are installments of a reserve the owner pays from personal accounts: they are listed (labeled \"paid personally\") but don't change the balance, the low point, or draw_capacity. draw_capacity.tax_share is the part of the capacity to keep for those taxes (what they owe to date that no set-aside or payment covers), and tax_share_items splits it by reserve part and tax year; when you give the capacity, say how much of it to keep for taxes. Reserve installments follow the scenario: actual net income to date plus the income and expense its flows project (each flow's pnl). Without scenario_id it is the baseline.",
  write: false,
  money: true,
  input: z.object({ scenario_id: ScenarioIdArg, ...ForecastWindowArgs }),
  async run(t, i) {
    return forecast(t.scope.handle.db, i);
  },
});

tool({
  name: "list_forecast_scenarios",
  title: "List forecast scenarios",
  description:
    "The baseline and the named scenarios (what-ifs on top of it), with their assumption overrides and who created them. You can change only scenarios your own connection created (created_by_client); the baseline is changed by a person.",
  write: false,
  money: true,
  input: z.object({}),
  async run(t) {
    return { data: await listScenarios(t.scope.handle.db) };
  },
});

tool({
  name: "list_planned_items",
  title: "List planned items",
  description:
    "The planned items (expected receipts and spending not yet in the books, and planned owner draws) of one scenario: its own items only, not the baseline's. Each has last_confirmed_at, which says when someone last said it still holds.",
  write: false,
  money: true,
  input: z.object({ scenario_id: ScenarioIdArg }),
  async run(t, i) {
    return { data: await listItems(t.scope.handle.db, i.scenario_id) };
  },
});

tool({
  name: "create_forecast_scenario",
  title: "Create a forecast scenario",
  description:
    "Create a named what-if on top of the baseline forecast, for example 'Lose the Acme retainer', optionally with assumption changes. It applies at once (it isn't a ledger record) and is owned by this connection: only it can add planned items and overrides to it. To make it the baseline, ask the person to promote it.",
  write: true,
  money: true,
  input: z.object({
    name: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    assumptions: AssumptionsArg.optional(),
  }),
  async run(t, i) {
    requireWriter(t);
    const row = await t.scope.handle.write((tx) =>
      createScenarioTx(tx, t.scope.id, t.scope.actor, {
        name: i.name,
        description: i.description ?? null,
        assumptions: i.assumptions,
      }),
    );
    return { scenario: scenarioView(row) };
  },
});

tool({
  name: "save_planned_item",
  title: "Add or change a planned item",
  description:
    "Add (or, with id, change) a planned item in a scenario this connection created: an expected receipt or spending that isn't in the books yet. A one-off has a date; a repeating item gives unit (day, week, month, year), interval, and optionally end_date or max_occurrences. kind 'draw' is a planned owner draw. Applies at once and is audited; it never touches the ledger. The baseline and other connections' scenarios are refused.",
  write: true,
  money: true,
  input: z.object({
    id: z.string().optional().describe("An existing planned item to change; omit to add one."),
    scenario_id: z.string().optional().describe("Required to add one: a scenario you created."),
    kind: z.enum(["planned", "draw"]).optional(),
    name: z.string().min(1).max(200).optional(),
    direction: z.enum(["in", "out"]).optional(),
    amount: cents("Positive.", "positive").optional(),
    date: IsoDate.optional().describe("A one-off's date, or the first date of a repeating item."),
    unit: z.enum(["day", "week", "month", "year"]).nullable().optional(),
    interval: z.number().int().min(1).max(1000).optional(),
    anchor_day: z
      .number()
      .int()
      .min(-1)
      .max(31)
      .nullable()
      .optional()
      .describe("Monthly or yearly: the day (-1 for the last day)."),
    end_date: IsoDate.nullable().optional(),
    max_occurrences: z.number().int().min(1).max(10_000).nullable().optional(),
    account_id: z.string().nullable().optional(),
    contact_id: z.string().nullable().optional(),
    bank_account_id: z.string().nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
  }),
  async run(t, i) {
    requireWriter(t);
    const row = await t.scope.handle.write(async (tx) => {
      if (i.id) {
        return updateItemTx(tx, t.scope.id, t.scope.actor, i.id, {
          kind: i.kind,
          name: i.name,
          direction: i.direction,
          amount: i.amount,
          start_date: i.date,
          unit: i.unit,
          interval: i.interval,
          anchor_day: i.anchor_day,
          end_date: i.end_date,
          max_occurrences: i.max_occurrences,
          account_id: i.account_id,
          contact_id: i.contact_id,
          bank_account_id: i.bank_account_id,
          notes: i.notes,
        });
      }
      if (!i.scenario_id)
        throw unprocessable(
          "Give scenario_id: a scenario you created with create_forecast_scenario. An assistant can't add to the baseline.",
          "scenario_required",
        );
      if (!i.name || !i.direction || !i.amount || !i.date)
        throw unprocessable("A new planned item needs name, direction, amount, and date.", "missing_fields");
      return createItemTx(tx, t.scope.id, t.scope.actor, {
        scenario_id: i.scenario_id,
        kind: i.kind,
        name: i.name,
        direction: i.direction,
        amount: i.amount,
        start_date: i.date,
        unit: i.unit,
        interval: i.interval,
        anchor_day: i.anchor_day,
        end_date: i.end_date,
        max_occurrences: i.max_occurrences,
        account_id: i.account_id,
        contact_id: i.contact_id,
        bank_account_id: i.bank_account_id,
        notes: i.notes,
      });
    });
    return { item: itemView(row) };
  },
});

tool({
  name: "archive_planned_item",
  title: "Archive a planned item",
  description:
    "Take a planned item out of the forecast (it is archived, not deleted). Only in a scenario this connection created.",
  write: true,
  money: true,
  input: z.object({ id: z.string() }),
  async run(t, i) {
    requireWriter(t);
    const row = await t.scope.handle.write((tx) => archiveItemTx(tx, t.scope.id, t.scope.actor, i.id));
    return { item: itemView(row) };
  },
});

tool({
  name: "set_forecast_override",
  title: "Exclude or shift something in a scenario",
  description:
    "In a scenario this connection created, exclude an open invoice, bill, recurring template, planned item, or reserve installment from the forecast, or shift it by a number of days (positive is later). For a reserve installment, target_id is the part (a reserve flow's target.id) and target_date its due date; without target_date it applies to every installment of the part. The same target again replaces the earlier override. Applies at once; the books don't change.",
  write: true,
  money: false,
  input: z.object({
    scenario_id: z.string(),
    target_type: z.enum(["invoice", "bill", "recurring_template", "forecast_item", "reserve_part"]),
    target_id: z.string(),
    target_date: IsoDate.optional().describe("reserve_part only: the installment's due date."),
    action: z.enum(["exclude", "shift"]),
    shift_days: z.number().int().min(-366).max(366).optional().describe("With action shift: days, not zero."),
  }),
  async run(t, i) {
    requireWriter(t);
    const row = await t.scope.handle.write((tx) =>
      setOverrideTx(tx, t.scope.id, t.scope.actor, {
        scenario_id: i.scenario_id,
        target_type: i.target_type as OverrideTarget,
        target_id: i.target_id,
        target_date: i.target_date ?? null,
        action: i.action,
        shift_days: i.shift_days ?? null,
      }),
    );
    return {
      override_id: row.id,
      scenario_id: row.scenarioId,
      action: row.action,
      shift_days: row.shiftDays,
    };
  },
});

tool({
  name: "propose_owner_draw",
  title: "Propose an owner draw",
  description:
    "Propose an owner draw: debit Owner Draw, credit the chosen bank account, on the date. It goes through the review policy like any entry (for an assistant, the review queue). The server computes the forecast itself and attaches it to the review item (capacity, low point, drivers), so the reviewer sees what the draw was judged against. A draw over draw_capacity is never refused: the result says exceeds_capacity, so tell the person. Pending, it counts as an outflow in the forecast. Call get_cash_forecast first and give the person the capacity. With include_true_ups, it also proposes a true-up of every book-mode reserve whose booked amount differs from its target (separate entries; all are returned in true_ups). With pay_reserves, part of the draw is paid out as reserve payments toward a part and tax year (from the bank account, on the draw's date), each its own entry as record_reserve_payment would record it; in book mode that clears tax money held for the owner in the part's liability account. With reimburse_owner, the draw also pays back expenses the owner covered personally, recorded against a liability such as Due to Owner (at most that account's balance): the same entry debits it, and Owner Draw for the rest. Only the remainder is an Owner Draw entry (none when the payments take the whole amount). The payments and the reimbursement may not add up to more than the amount. For reserves the owner pays from personal accounts, set_aside records how much of the draw the owner keeps for each part and tax year (the draw entry is still the whole amount: the cash leaves the business). Leave set_aside out to keep the catch-up tax share (what those reserves owe to date and isn't covered yet, at most what the draw leaves after payments and reimbursement; the forecast's draw_capacity.tax_share), which is what to do unless the person says otherwise; tell the person how much to keep. Pass an empty list to keep nothing. Rejecting the draw removes its set-asides.",
  write: true,
  money: true,
  input: z.object({
    date: IsoDate,
    amount: cents("Positive.", "positive"),
    bank_account_id: z.string().describe("A bank account ID from get_cash_snapshot."),
    memo: z.string().max(500).optional(),
    scenario_id: ScenarioIdArg.describe("The scenario the draw is judged against. Omit for the baseline."),
    ...ForecastWindowArgs,
    include_true_ups: z
      .boolean()
      .optional()
      .describe("Also propose true-ups of book-mode reserves that are off their target."),
    pay_reserves: z
      .array(
        z.object({
          part_id: z.string().describe("A reserve part from get_reserves."),
          tax_year: z.number().int().min(1900).max(9999).describe("The tax year the payment is for."),
          amount: cents("How much of the draw pays this part. Positive.", "positive"),
        }),
      )
      .max(50)
      .optional()
      .describe("Pay these amounts of the draw toward reserve parts; the rest is an ordinary owner draw."),
    reimburse_owner: z
      .object({
        account_id: z.string().describe("The Due to Owner liability account (from get_account_balances)."),
        amount: cents("How much of the draw pays the owner back. Positive.", "positive"),
      })
      .optional()
      .describe("Pay back out-of-pocket expenses recorded against this liability as part of the draw."),
    set_aside: z
      .array(
        z.object({
          part_id: z.string().describe("A part of a reserve paid personally (get_reserves)."),
          tax_year: z.number().int().min(1900).max(9999),
          amount: cents("How much of the draw to keep for this part. Positive.", "positive"),
        }),
      )
      .max(50)
      .optional()
      .describe(
        "What the owner keeps of the draw for reserves paid personally. Leave it out for the catch-up tax share; [] for none.",
      ),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const out = await t.scope.handle.write(async (tx) => {
      // Left out: the catch-up share of what the draw leaves after payments and the reimbursement.
      const left =
        i.amount -
        (i.pay_reserves ?? []).reduce((s, p) => s + p.amount, 0) -
        (i.reimburse_owner?.amount ?? 0);
      const keep =
        i.set_aside ??
        (left > 0
          ? (await drawTaxShare(tx, { date: i.date, amount: left, scenario_id: i.scenario_id })).items.map(
              (x) => ({ part_id: x.part_id, tax_year: x.tax_year, amount: x.amount }),
            )
          : []);
      return proposeOwnerDrawTx(tx, t.scope.id, t.scope.actor, {
        date: i.date,
        amount: i.amount,
        bank_account_id: i.bank_account_id,
        memo: i.memo ?? null,
        scenario_id: i.scenario_id,
        window: { window: i.window, bucket: i.bucket, periods: i.periods },
        rationale: i.rationale,
        include_true_ups: i.include_true_ups,
        pay_reserves: i.pay_reserves ?? null,
        reimburse_owner: i.reimburse_owner ?? null,
        set_aside: keep,
      });
    });
    // The draw entry, or the first payment's when the payments took the whole amount.
    const first = out.draw ?? out.payments.find((p) => p.result)?.result ?? null;
    return {
      draw: out.draw ? outcome(out.draw) : null,
      reserve_payments: out.payments.map((p) => ({
        payment: p.payment,
        ...(p.result ? outcome(p.result) : { status: "recorded", review_item_id: null, entry_id: null }),
      })),
      set_asides: out.set_asides,
      kept_for_taxes: out.set_asides.reduce((s, x) => s + x.amount, 0),
      forecast_snapshot: out.forecast_snapshot,
      exceeds_capacity: out.exceeds_capacity,
      true_ups: out.true_ups.map((x) => ({
        reserve_id: x.reserve_id,
        ...(x.result ? outcome(x.result) : { status: "skipped", message: x.skipped }),
      })),
      message: out.exceeds_capacity
        ? `Proposed, but the draw is more than the forecast's capacity (${(out.forecast_snapshot.draw_capacity.amount / 100).toFixed(2)}). Tell the person.`
        : first
          ? outcome(first).message
          : "Recorded.",
    };
  },
});

tool({
  name: "get_reserves",
  title: "Get reserves",
  description:
    "The reserves the person set up (money set aside as a rate of net income each tax year, such as tax on the owner's share of profit) and where each stands as of a date: per part, the target (rate × net income for the tax year to date, never below 0), paid (payments recorded for that tax year), remaining, the projected annual amount, and the next due date with its amount. The projected annual amount and next_due follow the baseline scenario (as of today): actual net income to date plus the income and expense its planned items, templates, and open documents project for the rest of the year; assumed_unassigned_items lists planned items with no account that were counted as income (money in) or expense (money out). In book mode also booked (true-ups posted or waiting in review), true_up_due (target − booked), and held (booked − paid). reserve.paid_from is business (installments come out of the business account) or personal (the owner pays from personal accounts, out of draws; track mode only): then set_aside is what draws kept for the tax year, held is set_aside − paid (never below 0), and uncovered is target − max(set_aside, paid), which the next draw's tax share catches up on. Cosimo doesn't compute tax: the rates and dates are the person's. You can't create a reserve or change its rates, due dates, or paid_from; the person does that in Cosimo.",
  write: false,
  money: true,
  input: z.object({
    as_of: IsoDate.optional().describe("Default today."),
    tax_year: z.number().int().min(1900).max(9999).optional().describe("Default: the year as_of falls in."),
  }),
  async run(t, i) {
    const data = await projectedReserveViews(t.scope.handle.db, {
      as_of: i.as_of ?? null,
      tax_year: i.tax_year ?? null,
    });
    return { data };
  },
});

tool({
  name: "propose_reserve_true_up",
  title: "Propose a reserve true-up",
  description:
    "For a reserve in book mode, propose one entry that books each part at its target as of the date: debit the charge account (Owner Draw unless the person chose another), credit the part's liability account, for target − booked (the other way when the target fell). It waits in the review queue. Refused while a true-up of the same reserve is already pending, and when nothing differs.",
  write: true,
  money: true,
  input: z.object({
    reserve_id: z.string().describe("A reserve from get_reserves."),
    as_of: IsoDate.optional().describe("The entry's date and the date net income runs to. Default today."),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const r = await t.scope.handle.write((tx) =>
      proposeReserveTrueUpTx(tx, t.scope.id, t.scope.actor, i.reserve_id, {
        as_of: i.as_of ?? null,
        rationale: i.rationale,
      }),
    );
    return outcome(r);
  },
});

tool({
  name: "record_reserve_payment",
  title: "Record a reserve payment",
  description:
    "Record a payment toward a reserve part, such as an estimated tax payment, for the tax year it belongs to (a January payment is often for the year before). With from_bank_account_id it proposes an entry: debit the part's liability account (book mode) or the reserve's charge account (track mode), credit the bank account. Without it (paid personally, out of a draw already taken): in track mode only the record is made, applied at once and audited; in book mode it proposes debit the part's liability account, credit the charge account (Owner Draw unless set), because the earlier draw settled the declared distribution. For a reserve paid personally (reserve.paid_from personal), leave out from_bank_account_id: the payment is assumed to come out of what draws set aside, so it counts against set_aside (covered is the larger of the two). A proposed entry waits in review, and rejecting it removes the payment.",
  write: true,
  money: true,
  input: z.object({
    part_id: z.string().describe("A reserve part from get_reserves."),
    tax_year: z.number().int().min(1900).max(9999),
    date: IsoDate,
    amount: cents("Positive.", "positive"),
    from_bank_account_id: z
      .string()
      .optional()
      .describe("The business bank account it was paid from, if any."),
    note: z.string().max(500).optional(),
    rationale: Rationale,
  }),
  async run(t, i) {
    requireWriter(t);
    const out = await t.scope.handle.write((tx) =>
      recordReservePaymentTx(tx, t.scope.id, t.scope.actor, {
        part_id: i.part_id,
        tax_year: i.tax_year,
        date: i.date,
        amount: i.amount,
        note: i.note ?? null,
        from_bank_account_id: i.from_bank_account_id ?? null,
        rationale: i.rationale,
      }),
    );
    return {
      payment: out.payment,
      ...(out.result
        ? outcome(out.result)
        : {
            status: "done",
            review_item_id: null,
            entry_id: null,
            message: "Recorded. No entry: it was paid outside the business accounts.",
          }),
    };
  },
});

export function listTools() {
  return tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: z.toJSONSchema(t.input, { io: "input" }),
    annotations: {
      title: t.title,
      readOnlyHint: !t.write,
      destructiveHint: false,
      idempotentHint: !t.write,
      openWorldHint: false,
    },
  }));
}

export function registerMcpTool<S extends z.ZodObject>(t: Tool<S>) {
  tool(t);
}

export class ToolInputError extends Error {}

export async function callTool(conn: McpConn, name: string, args: unknown) {
  const def = tools.find((x) => x.name === name);
  if (!def) return null;
  const parsed = def.input.safeParse(args ?? {});
  if (!parsed.success)
    throw new ToolInputError(
      parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
    );
  if (def.global) return def.run(conn, parsed.data);
  // The org comes from the call's org_id (or the default), and must be one the connection covers.
  const scope = await conn.scope((parsed.data as { org_id?: string }).org_id);
  return def.run({ ctx: conn.ctx, conn, scope }, parsed.data);
}
