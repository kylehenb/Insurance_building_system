# Bank reconciliation: plan

Status: draft for the owner to review, 2026-12-31. Nothing here is built.

The office exports a CSV of bank transactions from NAB and uploads it to IRC.
IRC ties every line to what it already knows (insurer payments, excesses,
payment runs, everyday spending) and shows the few it can't. QuickBooks gets a
clean, checked copy once a quarter.

## 1. The rules everything follows

| Question | Who decides |
|---|---|
| What's owed, to whom, for which job | IRC |
| Whether money moved, how much and when | The bank statement |
| Tax, GST, BAS and the formal books | QuickBooks |

1. **Paid means it's in the bank.** A remittance is a promise and "mark paid" on a payment run means sent. Neither is proof.
2. **Every bank line ends up explained**: matched, or tagged as something that isn't a job.
3. **Each transaction has one way into QuickBooks** (§7). That's what stops doubles and gaps.
4. **Nothing is silently changed.** Every match shows why it was made, can be undone, and is in the activity log.
5. **No action cards for this.** The owner keeps payments off the cards. What needs a person is on the Reconcile screen only.

## 2. What's there today

- **Paid comes from QuickBooks.** A daily check marks an invoice paid when its QuickBooks balance is $0, dated the day of the check rather than the day the money came. As QuickBooks is only touched each quarter, IRC is months behind.
- **"Paid" drives other things.** A finished job closes once its invoices are paid, and job money and the health check count it. So what closes a job has to be right before the bank sets paid (§8a).
- **Remittance emails are saved but not read.** The main insurer's give the claim number, the amount and usually the invoice number, though often mistyped or missing, and one can cover several invoices.
- **Trade bills and payment runs never go to QuickBooks.**
- **The daily check asks QuickBooks about trade bills as if they were customer invoices**, so it would never find one paid. It does no harm yet because no bills are sent.
- **Two QuickBooks set-up problems to settle first:**
  - A quoted-amounts invoice goes across without its excess deduction, and the excess goes across as its own invoice, so income looks overstated by the excess.
  - Trade costs are mapped to the same item as income.

## 3. Uploading a statement

**Screen:** Accounts → Reconcile, "Upload bank CSV". Also on the phone.

- **When:** with each payment run, or weekly. Any date range works.
- **Accounts:** the business has one account for everything, so there's one CSV and nothing is missed on a card.
- **Overlaps are safe.** Lines already loaded are skipped. Two identical lines on one day are told apart by the running balance.
- **Gap check.** The new file must carry on from the last balance. If it doesn't: "Something is missing between 3 and 9 January. Export those days too."
- **A wrong file is refused** before anything is saved: not a NAB export, or a different account.
- **Pending transactions are left out** until the bank has settled them.

The column layout is settled from a real NAB export before building. If it has no running balance, the gap check uses opening and closing balances typed in at upload.

## 4. Matching

Rules first, AI only for reading messy text. **Exact** matches are ticked off automatically. **Likely** ones wait for one tap. The rest are **unknown**.

### Money in: insurers
1. Read each remittance email when it arrives and record a promise: invoices, amount, date. The invoice shows "Remittance received".
2. When the deposit lands, match it to the promise, or straight to invoices by number, claim number, amount and payer.
3. Clean up references first, so "1010-3", "INVIRC1010- 3" and "IRC 1010-3" are all the same invoice. A reference that names no invoice falls back to claim number plus amount.

- **Exact:** the invoice or remittance is identified and the amount is the same to the cent.
- **Several invoices in one deposit:** exact when the remittance lists them or they add up only one way. Otherwise likely.
- **Short or over:** never ticked off by itself. Choose: leave the rest owing, accept the difference, or it's for something else.
- **A voided invoice's number on a payment:** always goes to a person.

Amounts are compared with what the invoice asks for after deductions.

### Money in: excesses
Homeowners pay from personal accounts with any reference, and several jobs share the same excess amount. An amount alone is never exact. It's exact only with the job or invoice number, or the insured's surname and a single open excess of that amount. Otherwise IRC offers the best guesses.

### Money out: trades
- Match by payment run. NAB may show a run as one total or as a line per trade, and both are handled. The sample will show which.
- A matched run goes from "paid" to **"cleared"**, with the bank's date.
- **Money that comes back** (closed account, wrong BSB) is matched to the trade's payment. Those bills go back to unpaid and the trade shows as needing attention.
- **A payment to a trade that isn't in any run** is shown, and can be tied to a bill. It's how double payments get caught.

### Everything else
See §5.

### Learning
A person's match or correction is recorded with `recordLearning`, so the same payer or wording is recognised next time. Money matches still need the rules above to tick themselves off. Learning improves the guesses and doesn't loosen the rules.

## 5. General business payments

Worth tracking lightly, not worth bookkeeping. Each line gets one tag:

| Tag | Examples | What it's used for |
|---|---|---|
| Job cost | Materials bought by card | Added to the job's costs and margin |
| Overhead | Software, fuel, phone, insurance, rent | Monthly overheads and real profit |
| Wages, tax and super | Payroll, ATO, super | Cash flow |
| Transfer or personal | Between accounts, drawings | Left out of everything |
| Ask me | Not recognised | Waits on the Reconcile screen |

- **Tag a payee once.** IRC remembers and tags the next one. Hardware stores always ask, because each purchase may be a different job.
- **Job costs without counting twice.** If the supplier's invoice is already in Bills, the line is matched to it. Otherwise it adds a simple cost to the job.
- **Worth pointing out, on the screen only:** a regular charge that went up, a new regular charge, the same charge twice.
- **Left to QuickBooks:** GST codes, account categories, receipts for tax.

## 6. The Reconcile screen

- **Top line:** "Reconciled to 9 January. 41 of 46 lines done, 5 need you."
- **Needs you:** likely matches with a one-tap yes, short payments, unknown lines.
- **Promised, not arrived:** remittances with no deposit after 5 business days.
- **Sent, not cleared:** payment runs not seen leaving the bank.
- **Done:** everything matched, why, and an undo.
- **This month:** in, out to trades, overheads, left over.

On an invoice: *sent → remittance received → paid*, with the bank date. The page's own "mark paid" button stays for cash or odd cases, asks for a reason, and shows as "marked by hand" until a bank line backs it up.

**Voice and chat tools (to confirm with the owner):** what's outstanding, what needs you, match this line, tag this payee. Uploading stays on the screen.

## 7. QuickBooks

### One way in

| Transaction | Gets into QuickBooks by |
|---|---|
| Invoices to insurers and homeowners | IRC, when sent (as now) |
| Insurer and excess payments | IRC, quarterly, once in the bank |
| Trade bills and their payments | IRC, quarterly, once cleared |
| Everything else, including card materials | QuickBooks' own bank feed. **IRC never sends these.** |

### The quarterly push
One "Prepare the quarter" screen, run by the owner:
1. **Ready?** Every bank line to the end of the quarter is explained, and no gaps.
2. **Preview.** What will be sent, with totals. Nothing goes until confirmed.
3. **Send.** Payments are dated the day the bank shows, into the NAB account in QuickBooks. A payment covering several invoices goes as one payment, so it matches one bank line.
4. **Compare.** IRC reads the quarter back and lists anything that differs.

In QuickBooks, the bank feed then offers to match those lines. **Click Match, never Add.** Adding one that IRC sent counts it twice.

### Stopping doubles
- Everything sent keeps its QuickBooks id. A retry checks for that id first and uses a QuickBooks request id, so a dropped connection can't send it twice.
- Before sending a payment, IRC checks the invoice's balance there. If it's already paid, IRC links to it and doesn't send another.
- Before sending a bill, IRC looks for the same supplier and invoice number.
- **Start date:** nothing dated on or before the last day already reconciled in QuickBooks is ever sent.

### The daily check changes
It stops marking invoices paid. It only reports differences: paid there but not here, voided, or a different amount.

### Undoing
- **Not sent yet:** undo freely in IRC. That's the main reason for sending quarterly.
- **Already sent:** IRC removes the payment in QuickBooks, unless it falls in a finished BAS quarter. Then it's flagged for the bookkeeper.

## 8. Catching up

1. Upload CSVs from the last reconciled date to now.
2. Read the saved remittance emails to create the promises.
3. Show all matches for review the first time, with nothing ticked off automatically.
4. The earlier invoices all share one paid date, the day the daily check saw them. If the owner uploads older statements, IRC can correct those dates. It's optional and sends nothing to QuickBooks.

## 8a. Payment never closes a job by itself

Owner, 2026-12-31: a paid inspection invoice must not close a job. Only jobs whose repairs were done, and are actually complete, close as complete.

Two separate questions: **is the work over?** and **is the money in?** The bank only answers the second.

| Job | When its invoices are paid |
|---|---|
| Inspected, quote with the insurer | Stays awaiting a decision (as now) |
| Report sent, no quote | Stays open as awaiting a decision (today it closes as complete) |
| Approved, repairs not finished | Stays in repair, even if everything invoiced so far is paid (today it closes) |
| Repairs finished, everything invoiced, homeowner's OK recorded | Closes as complete |
| Declined, cancelled, or no decision after the insurer's wait (180 days) | Closes under that name, never "complete" (as now) |

In `computePhase` (`lib/jobs/phase.ts`): check for work still out and the clearance certificate before "all paid" closes an approved job, and send a paid report-only job to awaiting a decision so the usual lapse ends it. Jobs invoiced before the certificate counted (`TCC_COUNTS_FROM`) still don't wait for one. None of this makes action cards.

This comes before phase 2, as the daily QuickBooks check can close a job this way today.

## 9. Build order

| Phase | What | How we know it works |
|---|---|---|
| **1. Statements** | Upload, duplicates, gap check, list of lines | Loading the same file twice adds nothing; removing a day is noticed |
| **2. Money in and trades** | Remittance reading, matching, payment runs cleared, Reconcile screen; QuickBooks stops setting paid | The catch-up from §8 checked line by line with the owner |
| **3. General payments** | Tags, payee memory, job costs, monthly picture | A month's overheads agree with the statement |
| **4. QuickBooks** | Fix the excess and trade cost set-up, quarterly push, compare | One invoice payment and one trade bill tried first, then checked in QuickBooks |
| **5. Extras** | Voice tools, phone polish; perhaps a live bank feed instead of CSVs | |

Phases 1 and 2 give most of the value. Phase 4 is last because it writes to the real books, and it waits for the bookkeeper's answers. QuickBooks keeps working as it does now until then, except that from phase 2 it no longer sets paid.

## 10. For the build

- **Tables** (server only, no browser access): `bank_accounts`, `bank_imports`, `bank_transactions`, `bank_matches` (a line to an invoice, payment run, run line, bill or job cost, with the amount, reason and who; several per line and several lines per invoice), `payment_promises` (from remittances), `payee_rules`.
- **Invoices:** `paid_date` becomes the bank's date. The amount paid comes from the matches, so part payments work. `status` is `paid` only when it's paid in full.
- **Code:** one shared `lib/reconcile`, used by the screens, voice tools and QuickBooks push. Anything that sets an invoice paid goes through it.
- **Permissions:** a new `bank.reconcile` (see statements, match, tag), off for office and inspector like `bills.pay`. The QuickBooks push is its own permission.
- **Privacy:** the full CSV isn't kept once loaded. Account numbers are masked on screen. No real statement goes into the repository, tests or AI logs. Only the text of an unknown line goes to the AI, through `trackAi`.
- **Midcity:** its jobs are never offered as matches (`isFieldAppJob`).
- **Tests:** made-up statements covering duplicates, gaps, part payments, one deposit for several invoices, returned payments and undo.

## 11. Needed from the owner

**Before phase 1**
1. A sample NAB CSV: an ordinary export of the account's transactions, over dates that include a payment to trades and an insurer deposit. It shows the columns and how NAB words each kind of line. Send it privately, never through GitHub.
2. ~~Which accounts and cards the business spends from.~~ One account for everything.

**Before phase 2**
3. The date QuickBooks is reconciled up to.
4. Are small differences ever written off, say under $1? The plan assumes never without asking.

**Before phase 4, from the bookkeeper**
5. Is GST reported on a cash or accrual basis? On cash, the bank date decides the quarter.
6. How should the excess be recorded, so income isn't counted twice?
7. Which QuickBooks account should trade costs go to?
8. Were trade bills since the start date entered in QuickBooks by hand?
