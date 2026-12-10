# Self-improving office: plan

Status: plan, not built. Written December 2026. Once built, this becomes tech spec §27 and amends §24 (learning module), §10b (voice connector) and §26 (job cards).

## The goal

IRC learns how the office works the way a good new employee does. It watches what the owner does, listens to what he says, and asks only when it really matters. It keeps one readable manual of "how we do things" up to date by itself, with no maintenance from anyone.

The aim is to reach 19 out of 20 proposals confirmed untouched across all the work, not just action cards, and to get there in months, not years. Then more of it can run on auto-confirm.

### What this means in practice
- **No code words, no settings to keep up, no rules to write or approve.** The Brain and Teach mode stay retired (§22.4).
- **It learns from everything:** action cards, voice and chat, and work done by hand in the app.
- **It learns what to do from the owner, but not how slowly.** Timing comes from standards (insurer deadlines, "same day"), not from days the owner was busy.
- **The knowledge lives in IRC, not in the Claude app.** Every chat, card, nightly run and staff member reads the same manual.

---

## How the parts fit together

```
 Owner (voice in the Claude app / in-app chat / the app's screens)
   │                     │                          │
   │ says things          │ asks Claude to act       │ does things by hand
   ▼                     ▼                          ▼
 Claude app ──pass_on──▶ IRC ◀──tools + owner_said── Claude app        activity log
 (ears, first call,       │                                               │
  questions in the moment)│                                               │
                          ▼                                               ▼
                 learning events (decisions, instructions, observed actions)
                          │
            debrief (now) │  nightly review (every night)
                          ▼
                   THE OFFICE MANUAL  ── read by ──▶ job plans, action cards,
                   (pages)                          emails by voice/chat, briefing
```

| Claude app (owner's Pro subscription, no API cost) | IRC Master |
|---|---|
| Hears everything and makes the first call: nothing, a one-off, a rule, or a big change | Keeps everything learned, for good |
| Sends the owner's own words straight away, without waiting | Checks Claude's call against the manual and files it on the right page |
| Asks a question in the moment when IRC says it matters | Holds back questions that can wait for the morning briefing |
| Starts every chat knowing nothing | Gives each new chat the manual's main standards in the briefing |

---

## Phase 0: make sure the important moments are recorded — BUILT (Dec 2026)

What was found:
- **The job's phase moves already catch most workflow moments, by every path.** A database trigger flags the job when its quotes, reports, inspections, visits, invoices, signing or sign-off change, and the minute cron logs the move (`job.phase`): quote approved → "Awaiting signature · Send for signature", signed → "Signed — confirm it", trades booked → "Works under way", and so on. But they were kept as text only.
- **Approving or declining a quote on the Quotes tab left no entry at all.** It goes through `PATCH /api/quotes/[quoteId]`, which logged nothing.
- **The cost tracker was right.** Its low input figures are just how cached input is counted: cache reads and writes are recorded separately and priced. Nothing to fix. (It did show that job plans write about 14,000 tokens of cache on most calls, which is worth looking at for cost later.)

What was built (tech spec §6, "Activity log"):
1. **Structured fields on every entry** (migration `20261209_activity_facts.sql`):
   - `event`: what was done, named after the matching connector tool (`send_for_signature`, `approve_quote`, `reply_to_email`…), so hand, voice and card actions compare directly;
   - `facts`: the details as data;
   - `trigger_kind` / `trigger_ref`: a card or an email.
2. **Voice, chat and card actions** record the tool's name and arguments; steps run from a card (auto-confirm included) carry the card.
3. **Phase moves** keep `from` and `to` as data.
4. **Quote status changes in the app** are logged (`approve_quote` with the amount, or `update_quote`), with the status they came from.
5. **The app's main workflow routes** name their event: sending documents, work orders and signing requests, replies (with the email as trigger), bookings, invoices, excess, job details, notes, follow-ups, filing, lodging, closing and reopening jobs.
6. A test checks every event name is a real connector tool, a system event, or one of a few listed app-only ones.

Not done, left for Phase 3 if the learning needs it: separate entries for single milestones below the phase level (e.g. one trade of several booked by the trade itself).

---

## Phase 1: the office manual (the "files and folders")

**Built (Dec 2026).** What was built, and where it differs from the design below:
1. **`manual_pages` and `manual_page_versions`** (server only). The stage pages follow the job phases (`stages/1-new-order` … `stages/8-closing`), not the older stage list below. Evidence is kept by a watermark (`learning_reviews` feature `manual`), not per page.
2. **First draft** from the last 3 months (activity log, up to 120 sent emails, top senders and recipients, insurers, and the job-plan workflow), in two parallel AI calls. Midcity left out.
3. **Nightly update** (`/api/manual/nightly`, 2:43am Perth): merges only the lessons taught or retired since the last write; no call when nothing changed.
4. **Cards, job plans and the voice tools read it**: the matching stage page (plus the next one for job plans), the insurer's and people's pages, and anything taught since the last write. With no manual yet they read lessons as before. The job-plan prompt's built-in workflow stays for now.
5. **`get_office_memory`** reads the people, insurer and writing pages when there's a manual.
6. **`read_manual`** voice tool and **Settings → Office manual** (pages, history, Tell IRC, Write it now / Update now), separate from "What the AI has learned".
7. **Permission `manual.view`**: admins only by default.


### What it is

A set of plain-English pages, organised like a staff handbook:

```
stages/1-new-order        stages/5-quote-approved     people/<person or company>
stages/2-inspection       stages/6-repairs            insurers/<insurer>
stages/3-report           stages/7-completion         standards     (how fast things should happen)
stages/4-quote            stages/8-invoicing          writing       (how the office writes)
                                                      what-changed  (log of what IRC picked up)
```

Each stage page says:
- what normally happens next, in order;
- who is told;
- the exceptions, such as "Allianz: copy the assessor in" or "make safes: …";
- the standard time for each step.

It's written for a person to read, and the AI reads it the same way.

### Where it's kept

- **`manual_pages`** (server only, RLS on, no browser policies), with these columns:
  - `tenant_id`;
  - `path` (e.g. `stages/5-quote-approved`);
  - `title`;
  - `body` (markdown);
  - `version`;
  - `updated_by` (`seed` / `nightly` / `debrief` / `owner`);
  - `evidence` (lesson and event ids);
  - `updated_at`.
- **`manual_page_versions`** keeps every earlier version, so nothing is lost and "what changed" can be shown.
- It can be exported as real `.md` files (a folder per section) for anyone who wants them.

### Who writes it: IRC, not the owner

- **Seeding (once):** a one-off run reads the last few months of activity log, sent emails, quotes and job histories, plus today's lessons and office memory. It writes the first draft of every page, including how the office writes, taken from the owner's own sent emails. Cost: a few dollars, once. Midcity jobs are left out (`isFieldAppJob`).
- **The nightly review (§24.5) gets one more job**, in the same run with no second run. After it updates lessons, for each page with new evidence it rewrites the page:
  - It merges new lessons in, and removes what's been retired or contradicted.
  - It keeps the page short.
  - It writes one line per change in `what-changed`.
- The review's existing rules carry over. A pattern needs two real cases, or one instruction from the office. Contradicted lessons go. One edit isn't a pattern.
- **Straight away:** when the owner says something clear (Phase 2), the debrief updates the page at once, not just a lesson.
- **The office memory (feature `office`) is merged in.** Its people, style and "how we work" takeaways become the `people/`, `insurers/`, `writing` and `standards` pages. `officeMemory()` (latest 40 only) is retired.
- **The owner can read any page** (Settings → Office manual, which replaces "What the AI has learned") and can say "that's wrong" on a page. **He never has to**, and the manual needs no looking after.

### Who reads it

The rule is to read only the pages that apply:
- **Job plans** (`lib/plans/planner.ts`) read the page for the job's stage, its insurer's page, the people pages for who's involved, and `standards` and `writing`.
- **Action cards and other AI features** read the pages for their situation.
- **Voice and chat:** `get_office_memory` becomes `read_manual` (stage, person, insurer or topic). The old name is kept as an alias for a while.
- **The workflow parts of the planner's prompt move into the pages:** the order of trades, when to tell the homeowner and when to tell the insurer. The prompt keeps how to plan, not how IRC works. The seed copies today's wording in, so nothing is lost.

### What stays, changes or retires

| Today | After |
|---|---|
| Lessons and similar past cases (§24.2) | Stay, as the evidence behind the pages. Fewer lessons go straight into prompts |
| Office memory, latest 40 notes into every prompt | Retired, merged into pages |
| Nightly review checks lessons | Same run. It also rewrites the pages |
| Workflow knowledge written into the planner's code | Moves into the pages |
| "What the AI has learned" settings page | Becomes the Office manual page (stats and auto-confirm switches stay on it) |
| Auto-confirm, Tell IRC, debrief, health check | Stay. The health check gets slip figures (Phase 4) |

**Cost.** AI spend over the last 14 days was about $14, and job plans were $9.80 of it. Pages replace the office memory and loose lessons in every plan's prompt, so each plan reads less. Expect a modest saving there. The page rewrites add a little to the nightly review, which costs about $1.60 per fortnight now. Overall it should be about the same or a little less. The main gain is cards that need changing less often.

---

## Phase 2: Claude passes on what the owner says, and IRC sorts it

**Built (Dec 2026).** Where it differs from the design below:
1. **`pass_on` sorts while Claude waits** (a few seconds on the small model), so it can return the "Noted" line or `ask_now`. `owner_said` and the chat are sorted after the reply.
2. **The chat** doesn't offer `pass_on`: it sorts every typed message worth sorting itself.
3. **`update_manual`** (owner's decision): changes a page by voice or chat, or brings the manual up to date now.
4. **Provisional lessons** are a flag on the lesson (`provisional`), confirmed or retired by later things said or an answer. Unanswered briefing questions are asked again after two days and dropped after two weeks.
5. **The briefing** brings the questions, the `standards` page and the owner's standing rules (for people allowed to read the manual).

IRC never hears the conversation in the Claude app. It only receives tool calls. So Claude does the listening, and this is free on the owner's subscription.

### 2a. `pass_on`: a new connector tool

- **Inputs:**
  - `said`: the owner's own words, word for word, not a summary;
  - `claude_read`: Claude's first call, one of `one_off`, `situation`, `workflow`, `big` or `feedback`;
  - `about`: a person, company, insurer, job or stage, if clear;
  - `during`: what was going on (e.g. "replying to Dave's email on IRC1068").
- **It returns straight away** with a `queued` result. IRC sorts it in the background, so voice isn't slowed down.
- **What IRC does with it:** a cheap model (`claude-haiku-5-5`, `trackAi` feature `learning-sort`) checks Claude's call against the manual and decides one of:
  - **nothing:** it's recorded as a learning event only;
  - **a one-off:** it's recorded, and kept as a case but not as a lesson;
  - **a situation rule:** it becomes a lesson and goes on that page;
  - **a workflow change:** the page is rewritten;
  - **a big change:** the pages it touches are listed, and confirmation is needed (see 2c).
- **Permission:** `actions.review`, the same as `remember`. It's registered in `lib/mcp/tools/index.ts`, tested in `lib/mcp/__tests__/`, and added to the §10b table.
- **`remember` stays** as the explicit shortcut: saved at once and read back.

### 2b. `owner_said` on every tool that changes or sends something

- Every tool that changes or sends something takes an optional `owner_said`: what the owner said that led to this, word for word.
- **It's handled centrally in `callTool`:** taken out of the arguments before `run`, and kept on the activity entry and the learning event. So passing things on can't be forgotten just because Claude skipped `pass_on`.
- The connector instructions (`SERVER_INSTRUCTIONS`) and the in-app chat (`lib/ai/assistant.ts`) are reworded. They tell Claude to pass on, without being told, anything that matters for next time:
  - corrections ("no, that's wrong", "write it like this");
  - explanations of why;
  - preferences;
  - "always" and "never".

  They also say to pass things on as they happen, not at the end of a long chat.
- The in-app chat sees everything typed, so after each chat reply it can also run the same sorting on the owner's messages. No Claude-side judgement is needed there.

### 2c. When to ask: the good employee's rules

- **Mostly silent.**
- **One short "Noted: …" line** in Claude's normal reply, only when the manual actually changed. It isn't a question, and the owner can ignore it.
- **It asks only when getting it wrong would matter:**
  1. it can't tell "this time" from "always", and the difference matters;
  2. what was said contradicts the manual ("Last month you said …, has that changed?");
  3. it's a big change touching several pages ("That changes quotes, work orders and invoicing. Is that right?").
- **High stakes means asking:** money, insurers, or what goes out to homeowners. **Low stakes means deciding:** the lesson is marked provisional, and later cases confirm or drop it. Not objecting to a "Noted" line counts as support.
- **Never mid-flow, and no fixed number of questions: judgement, like a good employee.** (Owner's decision, Dec 2026.)
  - Most conversations need no questions at all. It never asks just because it can.
  - When something really needs asking, it asks, and if several things do, it asks them all, grouped at one natural pause (a card finished, a run of cards done) rather than one after another.
  - One question in a chat is the usual most; more only when each one would change what IRC does.
  - `pass_on`'s result carries `ask_now` only for cases 2 and 3 with high stakes. Anything that can wait goes in `learning_questions` and is asked in tomorrow's `get_briefing` ("Two things from yesterday I wasn't sure about").
- **It learns how the owner likes to be asked.** "Stop asking me that" becomes a lesson on the `standards` page.

### 2d. Starting each chat ready

`get_briefing` gives Claude the manual's `standards` and the owner's main preferences at the start of each chat. A fresh chat then starts knowing how the office works.

### 2e. The app's own memory (owner's decision, Dec 2026)

Claude's own memory stays on: it has useful things in it and is the easiest place to add to. **IRC's manual is the source of truth for how the office works, and wins when the two disagree.**
- The connector instructions say: for how the office works, the manual overrules your own memory.
- **Claude's memory feeds the manual.** When Claude remembers something about how the office works that isn't in the manual, or says it differently, it passes it on with `pass_on` (and says so in one line), and IRC files it or asks. So the owner can keep telling Claude things the easy way, and they end up in the one place everything reads.
- When Claude isn't sure, it checks the manual (`read_manual`) rather than its memory.
- Anything else in Claude's memory (personal, not about the office) is left alone.

---

## Phase 3: learn from everything, not just action cards

**Built (Dec 2026).** Where it differs from the design below:
1. **Observed actions are recorded as they happen** (after the reply), not nightly. That way the job's card can compare itself with the action before the planner rewrites the card.
2. **"Done another way"** means another send to the same person (for example a reply instead of the card's email). It sets the step aside and records nothing against the card.
3. **Misses** go on `action_card` with a new outcome, `missed`. The review learns from them, but auto-confirm and accuracy don't count them. Notes, edits and other housekeeping are never misses.
4. **The patterns** come straight from the who-did-what log (card steps included, phase moves too) and are counts only. The manual is rewritten when a pattern appears or goes.

Today, learning events are only recorded when someone decides on an AI proposal. Work done by voice outside a card, or by hand in the app, is logged but not learned from.

1. **Observed actions.** A new learning feature `office_action` records each meaningful thing the office does (from Phase 0's milestones and the voice and app sends):
   - what was done;
   - its situation: what set it off, the stage, the insurer, who it's to, how long after the trigger;
   - `owner_said` if spoken.

   Plain code builds these each night from the activity log, with no AI. Viewing and automatic system entries are filtered out. Midcity jobs are left out (`.neq('insurer', FIELD_APP_INSURER)`).
2. **The card compares itself with what was done.** When the office does something on a job by hand or by voice, IRC compares it with the job's open card:
   - **The card had the same step:** it counts toward that kind's 19-of-the-last-20, as a confirmation. This needs a care check: it only counts if the card was made before the action.
   - **The card missed it:** it's recorded as a miss, and the nightly review learns from it.
   - **The card had a step the office did another way:** the card closes as "Done another way", which doesn't count against it.
3. **The nightly review reads observed actions** next to card decisions. It writes "what normally happens next" into the stage pages, for example "quote approved → send for signature, 7 of 7 times".
4. **Nothing changes for the owner.** He keeps working however he likes.

**Cost:** with ~30 actions a day (thousands would be fine too), the counting is plain code. The model reads a page or two of patterns a night, not the raw log.

---

## Phase 4: improve the owner, don't copy him

**Built (Dec 2026).** What was built:
1. **Five measured steps** with standards in `office_standards`:
   - lodged → booked;
   - attended → report sent;
   - quote approved → sent for signature;
   - signed → work orders sent;
   - repairs finished → invoiced.

   The owner sets them just by saying them: IRC's sorting picks up "same day", "within two days". Otherwise the standard is "as soon as possible" (next day). The job's insurer deadline comes first where it has one.
2. **Slips** (average, late, waiting past it) are shown in the health panel, the voice health check, the written review and the briefing.
3. **Cards and job plans** read the owner's standards straight away. The manual's standards page is rewritten from them.
4. **Already true from earlier phases:** only "Not needed" or "Wrong" stops a suggestion. Auto-confirm counts done-by-hand confirmations (Phase 3).

- **Timing comes from standards, never from delays.** The `standards` page holds how fast each step should happen. It's seeded from insurer deadlines (KPIs in the job file), "as soon as possible" by default, and anything the owner says ("same day").
- **What's learned from watching is what happens next and in what order, never how long it took.**
- **A late step is a slip, not a rule.** The card for "send for signature" turns up the day the quote is approved. If it's left, `breaks_at` makes it more urgent in the briefing, and it never goes away on its own.
- **Only an explicit no teaches it to stop suggesting something:** Clear → "Not needed" or "Wrong". Next and Later never do.
- **Slip figures** go in the weekly health check and in the briefing when they're worth saying. For example: "Quotes approved to signature: average 2.4 days, target same day. 3 waiting now." Midcity is left out.
- **Auto-confirm takes the job off the owner.** When a kind reaches 19 of the last 20 (counting Phase 3's confirmations too), the existing banner offers to turn it on. Then it happens on time whether he's busy or not.

---

## Build order

1. **Phase 0 (built):** structured fields, quote decisions logged, events named after tools.
2. **Phase 1 (built):**
   - `manual_pages` and versions;
   - seed run;
   - nightly page rewrite;
   - planner and cards read pages;
   - office memory merged;
   - `read_manual`;
   - the settings page.
3. **Phase 2 (built):**
   - `pass_on`;
   - `owner_said` in `callTool`;
   - reworded connector and chat instructions;
   - `learning_questions` and the briefing;
   - the asking rules.
4. **Phase 3 (built):**
   - observed actions;
   - the card's self-compare;
   - the review reading both.
5. **Phase 4 (built):**
   - the standards page in use;
   - slip figures;
   - auto-confirm readiness from all work.

Each phase works on its own and can ship by itself.

## Following the project rules (AGENTS.md)

- **New tools** (`pass_on`, `read_manual`): registered, tested, in §10b, with `permission:`. Descriptions work typed as well as spoken.
- **New actions that change things** (seeding the manual, the owner correcting a page): a permission in `lib/permissions/catalogue.ts` and the SQL function, `permissionGate`, and `recordOperation` after success.
- **Every AI call through `trackAi`**: new features `learning-sort`, `manual-seed` and `manual-write`. Failures that would otherwise be silent go to `logError`.
- **The seed is a one-off script.** If page rewriting is ever moved off the nightly review, its cron uses `withCronRun` and goes in `lib/cron-routes.ts`.
- **Midcity is left out everywhere:** seed, observed actions, slip figures and pages.
- **Tenant comes from the session**, never the request.

## Risks to watch

- **Claude in the app doesn't pass things on reliably.** Covered by `owner_said` on every changing tool. Measure it by how many voice actions carry `owner_said`.
- **One-offs turning into rules.** Covered by the provisional status, "this time" against "always", and the nightly review's two-case rule.
- **Pages growing long or contradicting themselves.** The rewrite keeps each page short and merges rather than adding. Earlier versions are kept.
- **Learning bad timing.** Timing only ever comes from `standards`.
- **Too many questions, or too few.** Judgement, not a count: ask only when getting it wrong would matter, group questions at a pause, hold what can wait for the briefing, and the owner's "stop asking" becomes a lesson.

## The owner's decisions (Dec 2026)

1. **Who can read the manual:** only people at the top permission level. A new permission, "Read the office manual" (`manual.view`, group Admin), is allowed for the Admin role and not allowed for Office and Inspector by default; it can be changed per role or person in Settings → Users & Permissions. The settings page and `read_manual` check it. (The AI reads the manual whoever it's working for.)
2. **Questions:** no fixed limit. Judgement, as in 2c.
3. **First draft:** reads the last 3 months.
4. **Claude's own memory:** stays on. The manual is the source of truth and wins; Claude's memory feeds it (2e).
