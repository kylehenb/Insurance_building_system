# Trade & supplier invoices (bills to pay) — plan

Status: agreed with the owner 2026-12-19. Phases 1–4 built (tech spec §28), apart from the QuickBooks copy in phase 3. Phase 4: auto-approve per trade (§28.10), statements (§28.11), and voice tools throughout; matching already files invoices by itself (§28.2).

IRC Master is where trade and supplier invoices are received, filed, checked,
approved, paid and remitted. QuickBooks is only for tax time: it gets a copy of
what happened in the background and nobody works in it.

## Owner's rules

- **Nothing over allocation passes without the owner's approval.** No tolerance.
- **When approving an invoice that's over allocation, show anything on the job that agreed to more**: emails, notes, variations, an extra quote. Quote the relevant lines and link to them.
- **Only the owner approves for now.** These are admin permissions, so others can be given them later in Users & Permissions.
- **Pay within 14 days of receipt at most, whatever the invoice says.** 30-day terms, "due in 3 days": the target is still received + 14 days, and earlier is fine. The invoice's own due date is shown for information only.
- **Deposits are the exception.** They're due straight away, go into the next payment run, and are marked "Deposit" in the list.
- **Bank:** NAB, with an ABA batch upload. Direct entry isn't set up yet; the owner will set it up.
- **Not wanted:** retentions/holdbacks, deposit rules per trade, a trade scorecard, starring in Gmail (the owner stars by hand while changing over).
- **Bank details are protected.** New details and changed details need the owner's approval. A change seen on an invoice blocks payment. This scam has happened to the business before.

## What exists already

- The `invoices` table can hold incoming invoices (`direction='inbound'`, `invoice_type='trade_invoice'`, `trade_invoice_number`, `trade_abn`, `trade_pdf_storage_path`, statuses `received | under_review | approved | rejected`). Nothing writes to it yet.
- Work orders carry the allocated amount: `agreed_amount`, or else the total of their placed scope lines (the figure on the work order PDF). There's also a `status` of `invoice_received` and an invoice progress chain on the Work Orders tab.
- The Gmail feed (`lib/communications/inbound-email.ts`) saves attachments and links emails to jobs.
- `lib/accounting/mappers/ap-bill.ts` maps a trade invoice to a QuickBooks bill.
- `lib/attachments/read.ts` reads PDFs for the AI.

## 1. Intake (automatic)

1. When an email arrives, the AI decides whether it's a trade or supplier invoice: sender, PDF, "tax invoice", "deposit", "progress claim".
2. It reads the PDF: trade, ABN, invoice number and date, amounts before and after GST, lines, the reference given (WO/job number, address), the kind (deposit / progress / final), and **the BSB and account number printed on it**.
3. It matches the invoice to a job and work order: WO/job reference → sender email or ABN to the trade, plus their open work orders on IRC's jobs → site address. Two or more possible work orders → **Needs matching**, with the best guesses offered.
4. It files the invoice: PDF to the job's files, email to the job's comms log, work order to `invoice_received`. The same intake also runs for "forward to invoices@" and the trade portal upload.
5. Every step goes through `trackAi`. Reading that fails goes to `logError`, and the invoice is still saved as needs review, never dropped. Midcity jobs are left out (`isFieldAppJob`).

## 2. Checks (shown as flags)

| Check | Rule |
|---|---|
| Over allocation | Everything invoiced on the work order (deposits + progress + final, not declined or voided) > allocated amount. Shows $ and % over, plus anything on the job that agreed to more (see §3). |
| Duplicate | Same trade + same invoice number; same PDF (stored file hash); same trade + amount + job within 30 days. A duplicate is never added to a payment run. |
| Deposit not deducted | A final invoice for the full amount after a deposit was already paid. |
| ABN / GST | ABN differs from the trade's record; GST charged by a trade that isn't GST-registered. |
| **Bank details** | The details on the invoice differ from the saved ones. **Payment is blocked** until the owner approves the change (§5). |
| Works not complete | A final invoice before the work order's visits are complete. |
| Arithmetic | The lines and GST don't add up. |
| No work order | The trade has no work order on the job (suppliers instead get a job and a cost type). |

## 3. Approve / Decline / Edit

- **Approve.** Status `approved`, target pay date = received + 14 days (deposit: next run), joins the next payment run.
- **Over allocation.** Approval needs a reason: variation / scope change / we wear it. The approval screen shows **what's on the job that supports it**: the AI searches the job's emails, notes, approved variation quotes and work order changes for that trade and that amount, quotes the matching lines with links, and says plainly when nothing is found. "Variation" can raise a card to claim it from the insurer.
- **Decline.** Pick a reason. A reply to the trade is drafted for the owner to check before sending.
- **Edit.** Correct anything that was read wrongly, change the amount to pay, put it on hold. The AI's original reading is kept next to the edit.
- Every decision is recorded with `recordLearning` (with the AI's original kept), so matching and reading get better (§8).

## 4. Job costs and margin

A panel on each job:
- **Money in:** the approved insurer quote, what's been invoiced to the insurer, what's been paid.
- **Money out per work order:** allocated / invoiced / approved / paid, and the difference (over or under).
- **Margin:** expected margin (quote − allocations) against actual margin (invoiced − actual costs).

Later, the same figures by insurer and by month. Midcity jobs are left out.

## 5. Trade bank details assistant

New columns on `trades`: `bank_bsb`, `bank_account_number`, `bank_account_name`, `bank_details_status` (`none | pending | verified`), `bank_verified_at`, `bank_verified_by`. Plus a `trade_bank_changes` log: old, new, source (invoice / email / manual), who approved it and how it was checked. That log is never deleted.

- **Trade with no saved details.** When an invoice shows a BSB and account, the assistant fills them in as **pending**. It checks the format (6-digit BSB, 5–9 digit account), names the bank from the BSB, and the owner sees one card: "Save NAB 083-xxx / 12345678 for Dave's Plumbing? From invoice 1043, 12 Dec." Approve → verified.
- **Entering existing trades.** A one-off sweep goes through each active trade's past invoice emails in Gmail and pre-fills pending details from the most recent ones. It flags any trade whose details differ between invoices. The owner works through the cards; nothing counts as verified until the owner approves it.
- **Change seen on an invoice.** Payment is blocked, with a red flag and a warning ("Bank details differ from saved — call the trade on the number on file, not the one on the invoice"). Approving needs a tick: "I confirmed this by phone with [name]". The change is logged. A change made by hand in the trade screen goes through the same approval.
- Only **verified** details can go into an ABA file.
- New permission `approve_trade_bank_details`, admin-only by default.

## 6. Bills to pay screen (Accounts)

- **Tabs:** Needs matching · Needs approval · Approved · Scheduled (in a run) · Paid · Declined.
- **Columns:** trade, job/address, invoice number, deposit/final, amount, allocated, over/under, flags, received, pay-by (received + 14), the invoice's own due date (shown faded), days left.
- **Totals:** due this week, past 14 days, total approved and waiting to pay.
- **Bulk:** approve the selected invoices (only ones with no flags), add to a payment run.

## 7. Payment runs, NAB ABA file, remittances

1. **Create a run.** Pick approved invoices (defaults to everything with pay-by ≤ the run date, plus deposits). Grouped as one line per trade. Any blocked line is shown and left out.
2. **ABA export.** Standard 120-character Cemtex/ABA file for NAB Connect. It needs the tenant's settings: NAB direct entry user ID (APCA number), user name, the BSB and account paid from, and a self-balancing record if NAB asks for one. The trade's reference on the statement is "IRC " + run number. A CSV export as a backup.
3. **Mark run paid** (with the date) → invoices `paid`, work orders updated, logged.
4. **Remittances.** One email per trade with a PDF: invoice numbers, job/address, amounts, total, payment date. Sent from the office mailbox, either confirmed per run or switched on to send automatically when the run is marked paid.
5. **QuickBooks (background only).** When a run is marked paid, each invoice is pushed as a bill plus a bill payment, so the books are complete at tax time with no work. It can be switched off in Accounting settings.

## 8. Learning → automation

Matching, reading and the approval decision all record through `lib/learning`. Once matching is reliably right for a trade, invoices file themselves. Auto-approve (a trusted trade, under allocation, no flags, works complete) is a later per-trade switch shown as "Done for you", with undo. **Never for over allocation or bank detail changes.**

## Permissions (admin-only defaults)

`approve_trade_invoice`, `create_payment_run` (ABA export / mark paid), `send_remittance`, `approve_trade_bank_details`. Each goes in `PERMISSION_ACTIONS` and `BUILT_IN_DEFAULTS`, plus the SQL `user_can` function, checked with `permissionGate` in routes, and recorded with `recordOperation`.

## Voice / assistant tools (to confirm with the owner)

`list_bills` ("what needs approving / what's due Friday"), `get_bill`, `decide_bill` (approve/decline/edit). Paying and bank details stay in the app, and at most a read-only "what's in this week's run".

## Other agreed extras

- Ask the trade for anything missing (ABN, WO number, not a tax invoice) with a ready-to-send email.
- Supplier bills without a work order (pick the job and a cost type), still counted in the job's P&L.
- Monthly supplier statement check against recorded bills.
- When the last trade invoice on a job is approved, offer to create the final insurer invoice.

## Build order

1. **Phase 1:** Intake, reading and matching, checks, the Bills to pay screen, approve/decline/edit with what's on the job that supports more, the bank details assistant and its protection.
2. **Phase 2:** Job costs and margin panel, variation-to-insurer card.
3. **Phase 3:** Payment runs, NAB ABA export, mark paid, remittances, QuickBooks background push.
4. **Phase 4:** Learning-based auto-filing and auto-approve, voice tools, supplier statements.
