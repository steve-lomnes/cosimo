/**
 * Credit memos (SPEC §8.1, #149): an action on one invoice that lowers what the customer owes
 * without cash coming in, such as a short payment the owner accepts or a price adjustment. A memo
 * posts Dr its account (4050 Refunds and Allowances by default) / Cr Accounts Receivable, as a
 * `credit_memo` entry through the posting pipeline, so it may wait in the review queue. It counts
 * against the invoice (`invoices.amount_credited`) only once that entry posts. Removing one
 * reverses its entry (or rejects it while pending); the row stays, with `voided_at`, for history.
 * There is no standalone customer credit and no memo across several invoices.
 */
import { newId, type OrgDb, type OrgTx, org } from "@cosimo/db";
import { and, asc, eq, type SQL } from "drizzle-orm";
import { conflict, notFound, unprocessable } from "../http/errors.ts";
import { ensureRefundsAccountTx } from "./accounts.ts";
import type { ActorInfo } from "./actor.ts";
import { appendAudit } from "./audit.ts";
import {
  canReverseDocuments,
  entryStatus,
  mustGetInvoice,
  openBalance,
  recomputeDocTx,
  reversalOpts,
} from "./documents.ts";
import {
  accountMap,
  getEntry,
  onEntryApproving,
  onEntryPosted,
  onEntryRejected,
  rejectEntryTx,
  reverseEntryTx,
  submitEntryTx,
  systemAccountId,
} from "./ledger.ts";

type Reader = OrgDb | OrgTx;

const fmt = (cents: number) => (cents / 100).toFixed(2);

async function memoViews(db: Reader, where: SQL) {
  const rows = await db
    .select({
      m: org.creditMemos,
      invoiceNumber: org.invoices.number,
      customerName: org.contacts.name,
      accountName: org.accounts.name,
      entryStatus: org.journalEntries.status,
    })
    .from(org.creditMemos)
    .innerJoin(org.invoices, eq(org.invoices.id, org.creditMemos.invoiceId))
    .innerJoin(org.contacts, eq(org.contacts.id, org.invoices.customerId))
    .innerJoin(org.accounts, eq(org.accounts.id, org.creditMemos.accountId))
    .leftJoin(org.journalEntries, eq(org.journalEntries.id, org.creditMemos.entryId))
    .where(where)
    .orderBy(asc(org.creditMemos.date), asc(org.creditMemos.createdAt), asc(org.creditMemos.id))
    .all();
  return rows.map((r) => ({
    id: r.m.id,
    invoice_id: r.m.invoiceId,
    invoice_number: r.invoiceNumber,
    customer_name: r.customerName,
    date: r.m.date,
    amount: r.m.amount,
    account_id: r.m.accountId,
    account_name: r.accountName,
    reason: r.m.reason,
    entry_id: r.m.entryId,
    entry_status: r.entryStatus ?? null,
    created_by_actor: r.m.createdByActor,
    created_at: r.m.createdAt,
    voided_at: r.m.voidedAt,
  }));
}
export type CreditMemoView = Awaited<ReturnType<typeof memoViews>>[number];

/** Every credit memo on an invoice, oldest first, removed ones included (they show `voided_at`). */
export function listCreditMemos(db: Reader, invoiceId: string) {
  return memoViews(db, eq(org.creditMemos.invoiceId, invoiceId));
}

export async function creditMemoView(db: Reader, id: string) {
  const [v] = await memoViews(db, eq(org.creditMemos.id, id));
  if (!v) throw notFound("Credit memo");
  return v;
}

async function mustGetCreditMemo(db: Reader, id: string) {
  const m = await db.select().from(org.creditMemos).where(eq(org.creditMemos.id, id)).get();
  if (!m) throw notFound("Credit memo");
  return m;
}

export interface CreditMemoInput {
  date: string;
  amount: number;
  /** An active income or expense account; Refunds and Allowances (found or created) when omitted. */
  account_id?: string | null;
  /** Printed on the invoice next to the credit. */
  reason?: string | null;
  lock_override_note?: string | null;
}

/**
 * Issue a credit memo on a posted invoice, for at most its open balance. With `countPending`
 * (assistants), payments and credit memos waiting in review count against that balance too.
 */
export async function issueCreditMemoTx(
  tx: OrgTx,
  orgId: string,
  a: ActorInfo,
  invoiceId: string,
  input: CreditMemoInput,
  opts: { requireReview?: string; rationale?: string | null; countPending?: boolean } = {},
) {
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0)
    throw unprocessable("The credit amount must be positive.", "invalid_amount");
  const inv = await mustGetInvoice(tx, invoiceId);
  if (inv.voidedAt || (await entryStatus(tx, inv.entryId)) !== "posted")
    throw unprocessable(`Invoice ${inv.number} is not open.`, "document_not_open");
  if (input.date < inv.issueDate)
    throw unprocessable("A credit memo can't be dated before its invoice.", "invalid_date");
  const { open: postedOpen } = await openBalance(tx, "invoice", inv.id);
  const open = opts.countPending ? (await openBalance(tx, "invoice", inv.id, true)).open : postedOpen;
  if (input.amount > open) {
    throw unprocessable(
      open < postedOpen
        ? `Invoice ${inv.number} has ${fmt(Math.max(0, open))} open, because ${fmt(postedOpen - open)} more is already waiting in review. A person must approve or reject that first (an assistant can withdraw its own with withdraw_proposal).`
        : `That is more than the ${fmt(Math.max(0, open))} still open on invoice ${inv.number}.`,
      "over_applied",
    );
  }
  let accountId = input.account_id ?? null;
  if (accountId) {
    const acct = (await accountMap(tx)).get(accountId);
    if (!acct?.isActive || (acct.type !== "income" && acct.type !== "expense"))
      throw unprocessable("Credit a customer to an active income or expense account.", "invalid_account");
  } else accountId = await ensureRefundsAccountTx(tx, orgId, a);
  const reason = input.reason?.trim() || null;

  const id = newId();
  await tx.insert(org.creditMemos).values({
    id,
    invoiceId: inv.id,
    date: input.date,
    amount: input.amount,
    accountId,
    reason,
    createdBy: a.userId,
    createdByActor: a.actor,
  });
  const ar = await systemAccountId(tx, "ar");
  const description = `Credit memo on ${inv.number}`;
  const r = await submitEntryTx(
    tx,
    orgId,
    a,
    {
      date: input.date,
      memo: reason ? `${description} · ${reason}` : description,
      lines: [
        { accountId, amount: input.amount, contactId: inv.customerId, description: reason },
        { accountId: ar, amount: -input.amount, contactId: inv.customerId, description },
      ],
      sourceType: "credit_memo",
      sourceId: id,
      lockOverrideNote: input.lock_override_note ?? null,
      rationale: opts.rationale ?? null,
    },
    {
      requireReview: opts.requireReview,
      // The review page renders this as a credit memo card.
      reviewContext: { credit_memo: await creditMemoView(tx, id) },
    },
  );
  await tx.update(org.creditMemos).set({ entryId: r.entry.id }).where(eq(org.creditMemos.id, id));
  await recomputeDocTx(tx, "invoice", inv.id);
  const view = await creditMemoView(tx, id);
  await appendAudit(tx, orgId, a, {
    action: "credit_memo.create",
    targetType: "credit_memo",
    targetId: id,
    after: { ...view, entry_status: r.entry.status },
  });
  return { memo: view, result: r };
}

/**
 * Remove a credit memo (people only, like voiding a payment): a posted entry is reversed on `date`
 * (lock dates apply), one waiting in review is rejected. The invoice's balance reopens.
 */
export async function removeCreditMemoTx(
  tx: OrgTx,
  orgId: string,
  a: ActorInfo,
  id: string,
  date?: string | null,
) {
  canReverseDocuments(a, "Removing a credit memo");
  const m = await mustGetCreditMemo(tx, id);
  if (m.voidedAt) throw conflict("This credit memo is already removed.", "invalid_state");
  const es = await entryStatus(tx, m.entryId);
  if (es === "posted") {
    const e = (await getEntry(tx, m.entryId!))!;
    if (!e.reversed_by_entry_id) {
      await reverseEntryTx(
        tx,
        orgId,
        a,
        e.id,
        { date: date ?? undefined, allowDocument: true, memo: `Remove ${e.memo ?? "credit memo"}` },
        reversalOpts(a),
      );
    }
  } else if (es === "pending_review") {
    await rejectEntryTx(tx, orgId, a, m.entryId!, "Credit memo removed");
    await tx
      .update(org.reviewItems)
      .set({
        status: "rejected",
        decidedBy: a.userId,
        decidedAt: new Date().toISOString(),
        decisionNote: "Credit memo removed",
      })
      .where(and(eq(org.reviewItems.itemId, m.entryId!), eq(org.reviewItems.status, "pending")));
  }
  await tx
    .update(org.creditMemos)
    .set({ voidedAt: new Date().toISOString() })
    .where(eq(org.creditMemos.id, id));
  await recomputeDocTx(tx, "invoice", m.invoiceId);
  await appendAudit(tx, orgId, a, {
    action: "credit_memo.void",
    targetType: "credit_memo",
    targetId: id,
    after: { date: date ?? null },
  });
  return creditMemoView(tx, id);
}

// ----------------------------------------------------------------------------- hooks

async function onMemoEntry(tx: OrgTx, entryId: string, sourceId: string | null, rejected: boolean) {
  if (!sourceId) return;
  const m = await tx.select().from(org.creditMemos).where(eq(org.creditMemos.id, sourceId)).get();
  if (!m) return;
  if (rejected && !m.voidedAt)
    await tx
      .update(org.creditMemos)
      .set({ voidedAt: new Date().toISOString() })
      .where(eq(org.creditMemos.id, m.id));
  if (!rejected && !m.entryId)
    await tx.update(org.creditMemos).set({ entryId }).where(eq(org.creditMemos.id, m.id));
  await recomputeDocTx(tx, "invoice", m.invoiceId);
}

/**
 * Approving a memo from the review queue re-checks that it still fits: a payment or another memo
 * may have used up the open balance, or the invoice may have been voided, since it was proposed.
 */
async function assertMemoStillFits(tx: OrgTx, e: { source_id: string | null }) {
  if (!e.source_id) return;
  const m = await tx.select().from(org.creditMemos).where(eq(org.creditMemos.id, e.source_id)).get();
  if (!m) return;
  const inv = await mustGetInvoice(tx, m.invoiceId);
  if (inv.voidedAt || (await entryStatus(tx, inv.entryId)) !== "posted")
    throw conflict(
      `Invoice ${inv.number} is no longer open (it was voided or is not posted). Reject this credit memo.`,
      "over_applied",
    );
  const { open } = await openBalance(tx, "invoice", inv.id);
  if (m.amount > open)
    throw conflict(
      `Invoice ${inv.number} now has $${fmt(Math.max(0, open))} open; a payment or credit was recorded after this credit memo was proposed. Reject it, or remove what was recorded first.`,
      "over_applied",
    );
}

// Reversals carry the memo's source type; they don't change the memo (removing it does that).
onEntryPosted("credit_memo", (tx, _o, e) =>
  e.reverses_entry_id ? Promise.resolve() : onMemoEntry(tx, e.id, e.source_id, false),
);
onEntryRejected("credit_memo", (tx, _o, e) =>
  e.reverses_entry_id ? Promise.resolve() : onMemoEntry(tx, e.id, e.source_id, true),
);
onEntryApproving("credit_memo", (tx, _o, e) =>
  e.reverses_entry_id ? Promise.resolve() : assertMemoStillFits(tx, e),
);
