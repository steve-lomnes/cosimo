/**
 * Fixes for booked bank transactions the bank later changed or removed (SPEC §7.1). The sync marks
 * the row (`provider_change`); a person proposes a fix from Categorize, which becomes one
 * `bank_change` review item (or applies at once when the review policy auto-approves it). Approving
 * a change replaces the entry with one on the bank's date and amount and moves the row to them;
 * approving a removal reverses the entry and excludes the row. Rejecting changes nothing, so the
 * notice and its actions stay. A person may also dismiss the notice and keep the entry as booked.
 */
import { decide } from "@cosimo/core";
import { newId, type OrgTx, org } from "@cosimo/db";
import { and, eq } from "drizzle-orm";
import { conflict, forbidden } from "../http/errors.ts";
import type { ActorInfo } from "./actor.ts";
import { appendAudit } from "./audit.ts";
import {
  bankTxnView,
  mustGetBankAccount,
  mustGetBankTxn,
  type ProviderChange,
  parseProviderChange,
  providerChangeFix,
} from "./banking.ts";
import { mustGetEntry, policyRules, replaceEntryTx, reverseEntryTx, settingsRow } from "./ledger.ts";
import { matchForReceiptTx, releaseReceiptsForTxnTx } from "./receipts.ts";
import { finishReviewTx, registerReviewHandler } from "./review.ts";

type BankTxnRow = typeof org.bankTransactions.$inferSelect;

/** The replacement as stored in the review item's payload (snake_case, like EntryView lines). */
interface StoredReplacement {
  date: string;
  memo: string | null;
  lines: { account_id: string; amount: number; description: string | null; contact_id: string | null }[];
}

async function pendingFix(tx: OrgTx, txnId: string) {
  return tx
    .select({ id: org.reviewItems.id })
    .from(org.reviewItems)
    .where(
      and(
        eq(org.reviewItems.itemType, "bank_change"),
        eq(org.reviewItems.itemId, txnId),
        eq(org.reviewItems.status, "pending"),
      ),
    )
    .get();
}

async function assertNoPendingFix(tx: OrgTx, txnId: string) {
  const pending = await pendingFix(tx, txnId);
  if (pending)
    throw conflict(
      `A fix for this bank change is already waiting for review (${pending.id}).`,
      "already_pending",
    );
}

/** The row's notice and the fix it allows, or a conflict explaining why there is none. */
async function fixable(tx: OrgTx, txnId: string) {
  const t = await mustGetBankTxn(tx, txnId);
  const change = parseProviderChange(t);
  if (!change) throw conflict("The bank has not changed this transaction.", "no_provider_change");
  const { fix, blocked_reason } = await providerChangeFix(tx, t);
  if (!fix) throw conflict(blocked_reason ?? "This bank change can't be fixed here.", "not_fixable");
  const e = await mustGetEntry(tx, t.matchedEntryId!);
  return { t, change, fix, e };
}

/** The corrected entry for a `modified` change: the bank line moves to the new amount, the other line follows. */
async function replacementFor(
  tx: OrgTx,
  t: BankTxnRow,
  change: Extract<ProviderChange, { kind: "modified" }>,
): Promise<StoredReplacement> {
  const e = await mustGetEntry(tx, t.matchedEntryId!);
  const bank = await mustGetBankAccount(tx, t.bankAccountId);
  return {
    date: change.date,
    memo: e.memo,
    lines: e.lines.map((l) => ({
      account_id: l.account_id,
      amount: l.account_id === bank.ledgerAccountId ? change.amount : -change.amount,
      description: l.description,
      contact_id: l.contact_id,
    })),
  };
}

/**
 * Propose the fix for a bank transaction's provider change. Returns the review item ID, or, when a
 * review policy auto-approves it, null after applying the fix.
 */
export async function proposeBankChangeFixTx(
  tx: OrgTx,
  orgId: string,
  a: ActorInfo,
  txnId: string,
  input: { rationale?: string | null; lock_override_note?: string | null },
) {
  const { t, change, e } = await fixable(tx, txnId);
  await assertNoPendingFix(tx, txnId);
  const rationale = input.rationale ?? null;
  const amount = Math.max(Math.abs(t.amount), change.kind === "modified" ? Math.abs(change.amount) : 0);
  const s = await settingsRow(tx);
  const decision = decide(
    { actor: a.actor, itemType: "bank_change", amount, proposeOnly: a.proposeOnly },
    await policyRules(tx),
    s.reviewThreshold,
  );
  if (decision.action === "auto_approve") {
    await applyBankChangeFixTx(tx, orgId, a, txnId, change, {
      rationale,
      lockOverrideNote: input.lock_override_note ?? null,
    });
    return { reviewItemId: null };
  }
  const id = newId();
  const replacement = change.kind === "modified" ? await replacementFor(tx, t, change) : undefined;
  const payload = JSON.stringify({
    bank_transaction: bankTxnView(t),
    kind: change.kind,
    change,
    original: e,
    ...(replacement ? { replacement } : {}),
  });
  await tx.insert(org.reviewItems).values({
    id,
    itemType: "bank_change",
    itemId: txnId,
    proposedByActor: a.actor,
    proposedById: a.userId ?? a.apiTokenId ?? a.oauthClientId ?? null,
    reason: decision.reason,
    rationale,
    payloadJson: payload,
    originalPayloadJson: payload,
    amount,
  });
  await appendAudit(tx, orgId, a, {
    action: "bank_txn.propose_fix",
    targetType: "bank_transaction",
    targetId: txnId,
    after: { review_item_id: id, reason: decision.reason, rationale, change },
  });
  return { reviewItemId: id };
}

/**
 * Apply the fix: replace the entry and move the row to the bank's date and amount (modified), or
 * reverse the entry and exclude the row (removed). `expected` is the notice the fix was proposed
 * for; if the bank changed the row again since, the fix no longer applies.
 */
export async function applyBankChangeFixTx(
  tx: OrgTx,
  orgId: string,
  a: ActorInfo,
  txnId: string,
  expected: ProviderChange,
  opts: { rationale?: string | null; lockOverrideNote?: string | null },
) {
  const { t, change, e } = await fixable(tx, txnId);
  const same =
    change.kind === expected.kind &&
    (change.kind !== "modified" ||
      (expected.kind === "modified" && change.date === expected.date && change.amount === expected.amount));
  if (!same)
    throw conflict(
      "The bank changed this transaction again after the fix was proposed. Reject this and propose a new fix.",
      "provider_change_moved",
    );
  const lockOverrideNote = opts.lockOverrideNote ?? null;
  const rationale = opts.rationale ?? null;
  const before = {
    date: t.date,
    amount: t.amount,
    status: t.status,
    entry_id: e.id,
    provider_change: change,
  };
  if (change.kind === "modified") {
    const r = await replacementFor(tx, t, change);
    const { reversal, replacement } = await replaceEntryTx(
      tx,
      orgId,
      a,
      e.id,
      {
        date: r.date,
        memo: r.memo,
        lines: r.lines.map((l) => ({
          accountId: l.account_id,
          amount: l.amount,
          description: l.description,
          contactId: l.contact_id,
        })),
        sourceType: "bank_transaction",
        sourceId: t.id,
        rationale,
        lockOverrideNote,
      },
      { forcePost: true, keepAttachments: true },
    );
    await tx
      .update(org.bankTransactions)
      .set({
        date: change.date,
        amount: change.amount,
        matchedEntryId: replacement.entry.id,
        providerChange: null,
      })
      .where(eq(org.bankTransactions.id, t.id));
    await appendAudit(tx, orgId, a, {
      action: "bank_txn.provider_change_fixed",
      targetType: "bank_transaction",
      targetId: t.id,
      before,
      after: {
        date: change.date,
        amount: change.amount,
        entry_id: replacement.entry.id,
        reversal_entry_id: reversal.entry.id,
      },
    });
    return { reversal: reversal.entry, entry: replacement.entry };
  }
  const reversal = await reverseEntryTx(
    tx,
    orgId,
    a,
    e.id,
    { lockOverrideNote, rationale },
    { forcePost: true },
  );
  await tx
    .update(org.bankTransactions)
    .set({ status: "excluded", matchedEntryId: null, reviewItemId: null, ruleId: null, providerChange: null })
    .where(eq(org.bankTransactions.id, t.id));
  // An excluded transaction can't carry a receipt or a payout: release them to match elsewhere.
  for (const id of await releaseReceiptsForTxnTx(tx, orgId, a, t.id))
    await matchForReceiptTx(tx, orgId, a, id);
  await tx
    .update(org.providerPayouts)
    .set({ bankTxnId: null, entryId: null })
    .where(eq(org.providerPayouts.bankTxnId, t.id));
  await appendAudit(tx, orgId, a, {
    action: "bank_txn.provider_change_fixed",
    targetType: "bank_transaction",
    targetId: t.id,
    before,
    after: { status: "excluded", entry_id: null, reversal_entry_id: reversal.entry.id },
  });
  return { reversal: reversal.entry, entry: null };
}

/** Keep the entry as booked and clear the notice. People and full-access API tokens only. */
export async function dismissProviderChangeTx(tx: OrgTx, orgId: string, a: ActorInfo, txnId: string) {
  if (a.actor === "mcp" || a.proposeOnly) {
    // Dismissing settles the notice without review, so only people and full API tokens may do it.
    throw forbidden("Dismissing a bank change requires a person or a full-access API token.");
  }
  const t = await mustGetBankTxn(tx, txnId);
  const change = parseProviderChange(t);
  if (!change) throw conflict("The bank has not changed this transaction.", "no_provider_change");
  await assertNoPendingFix(tx, txnId);
  await tx
    .update(org.bankTransactions)
    .set({ providerChange: null })
    .where(eq(org.bankTransactions.id, txnId));
  await appendAudit(tx, orgId, a, {
    action: "bank_txn.provider_change_dismissed",
    targetType: "bank_transaction",
    targetId: txnId,
    before: { provider_change: change },
  });
}

registerReviewHandler("bank_change", {
  async approve(tx, orgId, a, item, input) {
    const { change } = JSON.parse(item.payloadJson ?? "{}") as { change: ProviderChange };
    const result = await applyBankChangeFixTx(tx, orgId, a, item.itemId, change, {
      rationale: item.rationale,
      lockOverrideNote: input.lock_override_note ?? null,
    });
    await finishReviewTx(tx, orgId, a, item, "approved", input.note ?? null);
    return result;
  },
  async reject(tx, orgId, a, item, note) {
    // Nothing changed while the proposal waited; the notice stays so the fix can be proposed again.
    await finishReviewTx(tx, orgId, a, item, "rejected", note);
  },
});
