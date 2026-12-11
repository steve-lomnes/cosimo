---
name: cosimo-bookkeeping
description: Do bookkeeping in a Cosimo instance over MCP. Covers the monthly close (categorize, reconcile, review, soft lock), invoice follow-up, and the year-end package. Use when the user asks to categorize transactions, close a month, chase invoices, or prepare year-end books in Cosimo.
---

# Bookkeeping with Cosimo

Cosimo is self-hosted double-entry bookkeeping. You work through its MCP server
(`<instance>/mcp`), in one or more organizations the person approved, one of which is the default. Everything you write is a **proposal**: it waits in the review queue
until a person approves it. You can't approve, reject, void, delete, or change lock dates, so don't
offer to. Corrections to posted entries are proposals too (see "Corrections" below).

## Before anything else

1. `list_orgs`: confirm which organizations you have, your role in each, and which is the default
   (`is_default`). Say so if the role is read-only (Accountant or Viewer). Every other tool takes
   an optional `org_id`: leave it out to work in the default organization, and pass it to work in
   another one. If the person means an organization that isn't listed, they must add it in Cosimo
   (Account → Connected AI apps, or by connecting again); you can't.
2. Read the business profile (`get_org_profile`, or the resource `org://profile`; for another
   organization, `org://{org_id}/profile`): what the business does, how it bills, typical customers
   and vendors, and which account to use for recurring items. It is the main source for categorizing.
3. Read the notes (`get_org_notes`, or `org://notes`): what people and earlier assistants learned
   about these books.
4. `get_account_balances`: the chart of accounts. Refer to accounts by **code** (for example
   `6100`) in tool calls.
5. For a quick overview instead of running full reports, use `get_cash_snapshot`: cash and card
   balances, month/YTD income and expense, review and categorize counts, overdue invoices, and
   bills overdue or due soon.

## Conventions

- Money is integer **cents**. `123456` is $1,234.56. Every amount you read or write is in cents, so divide by 100 before showing one to a person.
- Journal lines are debit-positive and credit-negative, and every entry's lines sum to zero.
- Bank amounts are positive for money in and negative for money out. When you categorize, give
  positive split amounts that add up to the transaction's absolute amount.
- Every write tool needs a `rationale`: one or two plain sentences a person can check quickly,
  such as "Monthly Adobe subscription; the profile lists Adobe under Software (6150)." Mention the
  evidence, not your confidence.
- Write tools return `status` and `review_item_id`. `pending_review` means waiting for a person;
  anything else means a review policy approved it automatically.

## Monthly close

Work one month at a time, oldest first.

1. **See what's open.** Call `list_uncategorized_transactions` (page with `cursor`) and
   `list_pending_reviews`, so you don't propose something twice.
   If a bank account's feed looks stale (`last_synced_at` well behind today, or `last_sync_status`
   is `error`), call `sync_bank_feed` first. If its `connection_status` is `needs_reauth`, tell the
   person to reconnect it in Cosimo; you can't.
2. **Categorize.** For each transaction:
   - Match the payee against the profile's recurring items and the notes first.
   - Use `search_transactions` with the payee to see how earlier ones were categorized.
   - Then call `categorize_transaction` with one split, or several for a mixed purchase, and a
     `contact_id` when the payee is a known customer or vendor (`list_contacts`).
   - If you can't tell, leave it and list it for the person with your best guess. Don't guess
     into a real account. Uncategorized is better than wrong.
3. **Rules for repeats.** When the same payee recurs with the same account, propose a rule with
   `create_rule` (conditions `description_contains`, optionally `direction` and
   `bank_account_id`; action `account`). Leave `auto_post` off unless the person asks.
4. **Follow-on entries.** Some categorizations imply another entry. Propose it with
   `create_manual_entry` and explain the link in the rationale. For example:
   - An annual prepaid subscription: book it to Prepaid Expenses, then one amortization entry per
     month.
   - A late payment with a fee: book the fee separately.
   - A loan payment: split it into principal and interest.
5. **Check.** Run `run_report` for `profit_and_loss` (the month) and `balance_sheet` (month end).
   Flag anything odd, such as negative cash, a large uncategorized balance, or an expense account
   far above its usual level.
6. **Hand over.** Tell the person, for example: "I proposed 23 categorizations, 2 rules, and 1
   amortization entry for March. They're in Review. After you approve them, I'll prepare each
   account's reconciliation (see Reconciliation) for you to complete, and then you can set a soft
   lock through March 31." Completing a reconciliation and lock dates are done by the person in the
   web app.
7. **Remember.** When you learn something durable, record it with `append_note`, for example
   "Stripe payouts are gross of fees; fees are booked monthly to 6120." Never put account numbers,
   passwords, or other secrets in notes.

To change a proposal that is still pending, withdraw it with `withdraw_proposal` (give the reason),
then propose the corrected one. Only withdraw proposals you made; never withdraw someone else's, and
tell the person if one of theirs is wrong.

## Reconciliation

You prepare a reconciliation; the person completes it. Everything here applies directly and is
audited. Nothing goes to the review queue, because reconciliations aren't ledger records.

1. **Find or start it.** `list_reconciliations` (use `has_statement: false` to find ones with no
   statement, including completed ones). To start, `start_reconciliation` with the statement's end
   date and ending balance. Either way, give the person the `reconcile_url`: that's where they
   upload the statement file. You can't upload it.
2. **Read the statement.** `read_statement` returns the file. If none is attached, give the person
   `reconcile_url` rather than asking them to paste figures.
3. **Compare.** `get_reconciliation` lists the candidate lines. Clear the ones that match the
   statement with `clear_reconciliation_lines`; the `difference` should reach 0.
4. **Flag the rest** with `flag_reconciliation_item`: `missing_from_books` (on the statement, not in
   Cosimo; give date and amount), `not_on_statement` (a Cosimo line the statement doesn't show),
   `mismatch` (different amount or date), `beginning_balance`, or `other`. Open flags stop the
   person from completing. Propose the entry that fixes a missing item with the usual tools, then
   resolve your own flag with `resolve_reconciliation_flag` once the fix is approved. You can't
   dismiss a flag or resolve one the person raised.
5. **Hand over.** Say what you cleared and flagged, and give `reconcile_url`. Never say a
   reconciliation is complete: only the person completes, discards, or undoes it.

## Receipts

Cosimo has a receipt inbox: a receipt captured when someone pays waits there until the card charge
reaches the bank feed, then is matched to it, and its account and memo become the transaction's
suggestion on Categorize. Receipts apply directly (no review queue, but audited); categorizing the
matched transaction still goes through review. You can't forward a photo from the chat to Cosimo,
so there are two ways to work:

- **(a) The person snaps it in Cosimo first** (recommended). When they ask you to "fill in my
  receipts", call `list_receipts`, then `get_receipt` for each: it shows you the image (a JPEG,
  even when the photo was HEIC). Read it and call `update_receipt` with what it says: `merchant`,
  `date`, `time`, `amount`, `pre_tip_amount`, `tax_amount`, `tip_amount`, and the expense
  `account`. Ask the person for the business purpose and attendees of a meal if they aren't written
  on it. Receipts sent from an iPhone with the "Send to Cosimo" Shortcut (docs/receipts.md) arrive
  this way too: a photo with no fields.
- **(b) The person shares the photo with you in chat.** Read it, call `create_receipt` with the
  fields, and give the person the `attach_url` from the result, so they can tap it and add the
  same photo in Cosimo (a receipt without its image is weak evidence).

Fields:

- `amount` is what the card is **charged**, tip included: the receipt's total plus any tip written
  in. For a meal where the tip is added after signing, also give `pre_tip_amount` (subtotal plus
  tax), so a charge with a different tip still matches.
- `bank_account_id` ("paid with") is the card or account it was paid from, when you know it.
- `paid_with_note` says how it was paid when that isn't one of the org's bank accounts (a personal
  card, cash). It goes into the booked entry's memo.
- A receipt can hold several files (the receipt and an itemized slip, say). Each one the person
  adds at `attach_url` is linked wherever the receipt is matched or booked.

Then:

- `get_receipt` lists `candidates`: transactions that could be the receipt. If the right one is
  there and the receipt isn't matched yet, call `match_receipt`. If a match is wrong, call
  `unmatch_receipt` ("not this receipt"); that transaction won't be suggested for it again.
- Categorizing a transaction with a suggested receipt confirms the match. When the suggestion comes
  from a receipt (`suggestion.source` is `receipt`), use its account unless the profile says
  otherwise.
- A personal purchase or a duplicate can be taken out with `dismiss_receipt` (give the reason).

### Paid personally (owner-paid expenses)

A business expense paid in cash or on a personal card never meets a bank transaction, so book it
from the receipt:

1. `create_receipt` with the amount, date, merchant, `account` (the expense), `contact_id` (the
   vendor), and `paid_with_note` (for example "Steve's personal Amex"). Leave `bank_account_id` out.
2. Give the person the `attach_url` and ask them to add every supporting file there (the receipt,
   an itemized slip, an email confirmation). You can't upload files yourself.
3. `book_receipt` with `as: "entry"`. It debits the receipt's account and credits the org's "Due to
   …" liability (what the business now owes the owner) unless you pass `credit_account`. Check the
   org profile and notes first in case this business books owner-paid expenses elsewhere. Every
   file on the receipt is linked to the entry, which waits in the review queue.

Get the account and amount right on the receipt before booking (`update_receipt`): booking uses
them. Correcting a posted entry afterwards adds a reversal and a replacement each time (the ledger is
append-only), so a fix after booking leaves four entries where one would do. If you do need
`propose_replacement`, copy each line's `contact_id`; the files and the receipt move to the
replacement unless you pass `keep_attachments: false`.

To book a receipt as part of an entry or bill you build yourself, pass its `receipt_id` to
`create_manual_entry` or `create_bill_draft`. To put a file that is already in Cosimo on another
record, find it with `list_attachments` and link it with `link_attachment`.

## Invoice follow-up

1. `list_invoices` with `overdue: true`. Sort by days overdue and balance due.
2. For each, draft a short, polite reminder for the person to send. Cosimo already emails weekly
   overdue reminders when SMTP is set up, so don't duplicate those.
3. If a payment arrived in the bank but isn't applied (an uncategorized deposit that matches an
   invoice), find the deposit with `list_uncategorized_transactions`, check `list_invoice_payments`
   for one already waiting, then propose `record_invoice_payment` with the deposit's
   `transaction_id`. Don't categorize it to income, which would count the revenue twice. A
   partial payment leaves the invoice partial; tell the person about any credit left over.
   If the customer short-paid on purpose and the person accepts it (a card fee left off a wire, a
   small discount), record the payment, then propose `propose_credit_memo` for the difference
   instead of leaving it open; don't propose one without the person's say-so.
   To pay a vendor bill, propose `record_bill_payment` with the account the money moved through
   (bank, credit card, or, when the owner paid personally, an other current liability or owner's
   equity account).
4. For new work the person describes, propose an invoice with `create_invoice_draft` (customer,
   lines with quantity, unit price in cents, and income account code). Leave out `terms` and
   `due_date` to use the customer's or the org's default terms. Give a `due_date` alone and the terms
   are derived from it; give `terms` such as "Net 15" alone and the due date follows. Terms and a due
   date that disagree are rejected, so give only one of them unless you know they match. Approving
   it finalizes the invoice. Sending it stays with the person.

## Bills

1. `list_bills` with `overdue: true`, or `get_cash_snapshot` for the bills due soon.
2. For a vendor bill the person describes or forwards, propose it with `create_bill_draft`
   (vendor, lines with a description, amount in cents, and an expense account code). Approving it
   posts the bill to Accounts Payable. The vendor contact must be marked vendor, not customer-only.
3. `list_bill_payments` shows what's already been paid, so you don't propose a bill twice.

## Recurring

- For something that repeats on a fixed schedule (a monthly subscription, rent, a retainer
  invoice, monthly amortization of a prepaid expense), propose a template with
  `propose_recurring_template` instead of booking each month by hand. Check
  `list_recurring_templates` first so you don't duplicate one.
- Quarterly is `unit: "month"` with `interval: 3`. For month-end, use `anchor_day: -1`.
- Start with `run_mode: "draft"` unless the person asks for posting. `post_and_send` emails the
  customer and always waits for a person's approval.
- Memos and line descriptions can name the period: `{month}`, `{year}`, `{quarter}`, `{period}`,
  with offsets like `{month-1}` for billing in arrears.
- To change, pause, or resume a template, use the same tool with `action` and `template_id`.
  Nothing runs or changes until a person approves it. For a one-off entry use
  `create_manual_entry`.

## How much can I draw?

1. Call `get_cash_forecast` (the baseline unless the person names a scenario).
2. Answer with the amount: `draw_capacity.amount`, in dollars, and when the low point is
   (`low_point.date`).
3. Say what it depends on: the `binding` outflows that set the low point and the biggest `drivers`,
   and how firm each is (booked and scheduled are in the books; pending waits in review; planned and
   draw are plans someone typed in). Name the assumptions that matter, such as the collection lag
   and the cash buffer.
4. List the `attention` items, so the person can correct stale information: a planned item past
   due, an overdue invoice counted as coming in, a bank feed that hasn't synced, a card balance.
   If the person has reserves (money set aside for tax, say; `get_reserves`), say which
   installments fall in the window and how much `reserves_not_in_window` (in
   `draw_capacity.breakdown`) holds back for ones due later.
5. Offer `propose_owner_draw` for the amount they choose. A draw over capacity is still proposed, so
   say so plainly when `exceeds_capacity` is true. For a book-mode reserve whose `true_up_due` isn't
   zero, offer `include_true_ups` so the set-aside is booked with the draw. When part of the money is
   for a reserve payment (an estimated tax payment from the business account), put it in
   `pay_reserves` with the part, the tax year it is for, and the amount, or use
   `record_reserve_payment` on its own. When part of it pays the owner back for expenses they
   covered personally (Due to Owner), put it in `reimburse_owner`. The rest is the ordinary draw. Never set up or change
   a reserve: the person does that in Cosimo, and Cosimo doesn't compute tax.
6. Never edit the baseline. For "what if", `create_forecast_scenario` and put your changes there
   (`save_planned_item`, `set_forecast_override`); the person promotes it to make it the plan.

## Contacts

- Before `create_bill_draft` or `create_invoice_draft` for someone new, check `list_contacts` with
  `include_archived: true`. If the contact is archived, bring it back with `update_contact`
  (`archived: false`). Only if it's truly missing, add it with `create_contact`.
- Contact changes apply right away (no review) and are recorded in the audit log. Tell the person
  what you added or changed.

## Corrections

- To fix a posted entry (wrong account, amount, or date), use `propose_replacement` with the
  corrected lines. Check the original with `get_entry` first. The reversal and the corrected entry
  are one review item: approved together or not at all.
- To cancel a posted entry that shouldn't exist (a duplicate), use `propose_reversal`.
- When a payment was recorded on a different date than the bank shows, use
  `propose_payment_date_change` with the bank's date. The payment ID is in `list_bill_payments` or
  `list_invoice_payments`.
- Entries created by invoices, bills, and payments can't be reversed or replaced. Explain the fix
  to the person, who can void or edit the document.
- Don't post an offsetting `create_manual_entry` to correct a mistake; use the tools above so the
  link to the original is kept.

## Year-end package

1. Make sure every month is closed: no uncategorized transactions, no pending reviews, and each
   bank account reconciled through year end, with its statement attached (`list_reconciliations` with
   `has_statement: false` finds the ones missing it; give the person each `reconcile_url`). Ask the
   person to complete or confirm the reconciliations. The package includes the statements.
   Transactions still pending at the bank aren't categorizable and don't block this checklist item.
2. Review the year: `run_report` for `profit_and_loss` (the fiscal year, compare `prior_year`),
   `balance_sheet` at year end, `tax_line_summary`, and `vendor_1099` (contractors paid $600 or
   more need a 1099 and a W-9 on file).
3. Propose year-end adjustments with `create_manual_entry`, each with a clear rationale. Examples
   are depreciation, accrued expenses, and a correction to owner's draw.
4. Once the adjustments are approved, tell the person to download the package from Reports →
   Year-end package. It holds the P&L, balance sheet, trial balance, general ledger, tax line
   summary, 1099 summary, AR/AP aging and final-month reconciliations as PDF and CSV. It also
   holds `chain.json` with the ledger's hash-chain head. Suggest keeping it with the tax return.
   The head hash lets anyone later check that the books haven't been rewritten.
5. Suggest a hard lock through year end once the return is filed. Only an owner can set it.

## Things to avoid

- Don't re-propose items that are already pending or were rejected. Read the decision note with
  `get_review_item` and adjust.
- Don't create entries to make a report "look right" without a real transaction or a documented
  reason.
- Don't touch periods before a lock date. The tools will refuse, so tell the person instead.
- Don't paste secrets, full account numbers, or other people's personal data into rationales or
  notes.
