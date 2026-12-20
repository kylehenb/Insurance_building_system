# Action cards that learn like a new employee: watch → try → on its own

Agreed with the owner on 20 Dec 2026. Built in stages and pushed as each one is done.

## The problem

Action cards proposed full step packages: the steps, their order, the email wording and the report or quote changes. Too much of that was wrong or too rigid. Asking for a change was slow, and it brought back another wrong set. Working by voice with Claude works because the owner says exactly what they want up front, and then only makes small tweaks. But that way the owner drives everything, so it doesn't move the office towards automation.

## The idea

IRC learns the way a new employee does:

1. **Watch.** The card shows only the situation: what's going on on the job, and what someone needs or what moves the job forward. It shows no suggestions. The owner works the card in the Claude app, by voice or typing. Behind the scenes, IRC makes a **private guess** of what it would have done. Once the owner has dealt with the card, IRC grades its guess against what actually happened.
2. **Try with supervision.** When IRC's guesses for a *type* of situation are good enough, IRC asks the owner whether it can start trying. From then on, cards of that type come with the work already prepared: the email word for word, the changes, the bookings. A notification goes out straight away. The owner checks it, then says yes or makes a tweak. Nothing is sent until the owner says OK.
3. **On its own.** After a solid run of supervised attempts going out untouched, IRC asks whether it can do that type by itself. Those cards then run on their own and appear in Done for you, where they can be undone. One card in ten is still held back for the owner to check.

Each type of situation moves up separately. Trade bookings can run alone long before insurer emails do.

## The owner's decisions (20 Dec 2026)

| Question | Decision |
|---|---|
| Who promotes a type? | The owner, every time, at both steps. IRC only asks. |
| The bar to start trying | Right or close in **2 of the last 3** graded guesses. |
| Anything never allowed alone? | Nothing hard-coded. The owner just won't promote what they don't want running alone. |
| Notifications | Straight away, not batched. |
| Model | Claude Haiku 5.5 to start (the planner already runs on it). |

## How it works

### Situation types (`lib/learning/stages.ts`)

The job planner gives each job card a type from a fixed list, so that cases can be counted and compared:

- new_order, book_inspection, report_quote, insurer_request, quote_decision
- paperwork_signed, book_trades, trade_update, insured_update, works_complete
- invoicing, trade_invoice, complaint, other

The planner also writes a **situation line**: what's going on and what's needed, *without* saying what to do. For example: "Homeowner signed and paid the excess; no trades booked yet." That is all a watch-stage card shows.

### Stages (`card_stages` table)

Each company has one row per type, holding its stage: watch (the default), supervised or alone. The row also records when the stage was offered or changed, and by whom.

### The private guess (`card_guesses` table)

- **The snapshot.** The job's card is rewritten in place every time the planner looks at the job. So when the office first does something on a job while that job has a card open, the card's steps are frozen as the guess at that moment (`observeAction`, `lib/learning/observed.ts`).
- **Grading.** Once the job has gone quiet (no office action for 30 minutes), the learning cron grades the guess against what the office actually did:
  - **Right:** the same actions, to the same people, with wording the owner would have sent.
  - **Close:** the right actions, with small wording or detail changes.
  - **Wrong:** wrong actions, the wrong person, or something missed.

  A cheap Haiku call does the grading. It sees both sides, including the email bodies and the owner's own words (`owner_said`).
- **Recording.** Each grade is saved as a learning case (feature `card_guess`): the situation, the guess, what was actually done, what the owner said, and the grade. The planner reads these cases next time, alongside the card cases. **This is how voice sessions become teaching examples:** the whole session becomes one case.

### Promotions and dropping back

- **Watch → supervised.** When at least 2 of the last 3 graded guesses for a type are right or close, IRC offers to promote it. The offer goes out as a push notification and is also mentioned in the briefing. The owner answers by voice (`decide_card_stage`) or in the app. A declined offer isn't repeated for 7 days.
- **Supervised → alone.** This uses the existing risk-based bars (`lib/learning/autonomy.ts`), counted over that type's supervised cards. A card sent untouched counts as right.
- **Back down.** A supervised type drops back to watch when fewer than 2 of its last 3 attempts went out right or with only a small tweak. An alone type drops back to supervised when the owner undoes one of its cards or changes a spot-checked card. IRC tells the owner when either happens.

### Notifications

The phone web app's push (`lib/phone/push.ts`) sends:

- "ready to check" for each supervised card, as soon as it's prepared
- the promotion offers

### Next-step triggers (`lib/plans/stalled.ts`, built)

The planner already looks at a job whenever something happens on it. Each morning, jobs that have been sitting on one of the office's own steps (book the trades, confirm the signing, invoice…) for longer than usual, with nothing open on them, are also handed to the planner. That way their next step comes up as a card.

## Build order

1. ✅ **Stalled jobs:** daily hand-over to the planner.
2. ✅ **Situation types, situation lines and stages:** the planner writes both; the `card_stages` table.
3. ✅ **Private guess and grading:** the snapshot, the grading, the learning cases, the planner reading them. Better `owner_said` from voice, so read-back tweaks are kept.
4. ✅ **Watch-stage cards:** situation only, in the app and through the connector, with a "what would IRC do?" escape hatch that is recorded when used.
5. ✅ **Promotions, notifications, supervised cards, alone and dropping back:** the push notifications, the `decide_card_stage` tool, the briefing lines, and type-based auto-confirm.
6. Later, if wanted: an iPhone widget showing what's waiting to be checked.
