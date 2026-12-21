import { describe, it, expect, vi, beforeEach } from 'vitest'

// Action card tools: they use the Action cards view's own functions
// (lib/actions), say what each card will do, pass edits through, and log
// voice-run steps as voice.

const CARD_ID = '11111111-2222-3333-4444-555555555555'
const card = (o: Record<string, unknown> = {}) => ({
  id: CARD_ID, tenant_id: 't1', job_id: 'j1', source: 'email', source_ref: 'abc1', trigger_ref: 'm1',
  title: 'Reply to Casey — confirm Thursday access', description: 'Casey asks about Thursday.', reasoning: 'Inspection is booked Thursday.',
  status: 'pending', category: 'attend_submit', starred_by: null, priority: 90, outcome: null, error_log: null, attempts: 1,
  created_at: '2026-10-23T00:00:00Z', updated_at: '2026-10-23T00:00:00Z',
  steps: [
    { id: 's1', tool: 'send_email', kind: 'email', summary: 'Reply to casey@gmail.com', args: { mode: 'reply', conversation_id: 'abc1', to: 'casey@gmail.com', subject: 'Re: Access', body: 'Hi Casey, Thursday works.' } },
    { id: 's2', tool: 'add_job_note', kind: 'change', summary: 'Add job note — Access Thursday', args: { job_number: 'IRC1001', note: 'Access Thursday' } },
  ] as { id: string; tool: string; kind: string; summary: string; args: Record<string, unknown> }[],
  job: { id: 'j1', job_number: 'IRC1001', insured_name: 'Casey Smith' },
  conversation: { subject: 'Access Thursday?', from: 'Casey Smith', last_message_at: '2026-10-23T00:00:00Z', unread: true },
  ...o,
})

let stored: ReturnType<typeof card> | null
const listCards = vi.fn(async () => (stored ? [stored] : []))
const skipCard = vi.fn(async () => stored?.status === 'pending')
let starredNow: string[] = []
const starThread = vi.fn(async (_db: unknown, _t: string, id: string, category: string | null) => (category ? { id: 'k', status: 'queued', title: `Email ${id}`, category } : null))
const confirmCard = vi.fn(async (_t: string, _u: string, _id: string, choices: { id: string; args?: Record<string, unknown> }[]) => ({
  ...stored!, status: 'done', outcome: `${choices.length} steps done`,
  steps: stored!.steps.map(s => (choices.some(c => c.id === s.id) ? { ...s, status: 'done', result: 'Done.' } : { ...s, status: 'skipped' })),
}))
vi.mock('@/lib/actions/cards', () => ({
  listCards: (...a: unknown[]) => (listCards as (...x: unknown[]) => unknown)(...a),
  getCard: async (_db: unknown, _t: string, id: string) => (stored && id === stored.id ? stored : null),
  cardForThread: async (_db: unknown, _t: string, id: string) => (stored && id === stored.source_ref ? stored : null),
  withContext: async (_db: unknown, _t: string, cards: unknown[]) => cards,
  skipCard: (...a: unknown[]) => (skipCard as (...x: unknown[]) => unknown)(...a),
  starThread: (...a: unknown[]) => (starThread as (...x: unknown[]) => unknown)(...a),
  cardsForThreads: async (_db: unknown, _t: string, ids: string[]) => Object.fromEntries(ids.filter(id => starredNow.includes(id)).map(id => [id, { id: 'k', status: 'pending', title: `Card ${id}`, category: 'other' }])),
  isCategory: (v: unknown) => ['invoice', 'attend_submit', 'other'].includes(v as string),
  updateCardText: (...a: unknown[]) => (updateCardText as (...x: unknown[]) => unknown)(...a),
  markCardDone: (...a: unknown[]) => (markCardDone as (...x: unknown[]) => unknown)(...a),
  reopenCard: (...a: unknown[]) => (reopenCard as (...x: unknown[]) => unknown)(...a),
  setCardCategory: async () => true,
  CATEGORIES: [{ key: 'invoice', label: 'Invoices to pay' }, { key: 'attend_submit', label: 'Attend and Submit' }, { key: 'other', label: 'Everything else' }],
}))
const updateCardText = vi.fn(async (_db: unknown, _t: string, _id: string, o: { title?: string }) => (stored = { ...stored!, ...(o.title ? { title: o.title } : {}) }))
const markCardDone = vi.fn(async () => stored?.status === 'pending')
const reopenCard = vi.fn(async () => (stored = { ...stored!, status: 'pending' }))
const removeSteps = vi.fn(async (_t: string, _id: string, ids: string[]) => (stored = { ...stored!, steps: stored!.steps.filter(x => !ids.includes(x.id)) }))
const saveStepEdits = vi.fn(async (_t: string, _id: string, stepId: string, edits: Record<string, unknown>) =>
  (stored = { ...stored!, steps: stored!.steps.map(x => (x.id === stepId ? { ...x, args: { ...x.args, ...edits }, summary: `Add job note — ${edits.note}` } : x)) }))
const addStep = vi.fn(async (_t: string, _id: string, tool: string, args: Record<string, unknown>) => {
  if (tool === 'get_job_summary') throw new (await import('@/lib/actions/confirm')).CardError('"get_job_summary" can\'t be a step')
  return (stored = { ...stored!, steps: [...stored!.steps, { id: 's3', tool, kind: 'change', summary: `Add job note — ${args.note}`, args }] })
})
const resuggestCard = vi.fn(async (_db: unknown, _t: string, _target: unknown, feedback: string) => (stored = { ...stored!, title: `Redone: ${feedback}`, steps: [] }))
vi.mock('@/lib/actions/steps', () => ({
  removeSteps: (...a: unknown[]) => (removeSteps as (...x: unknown[]) => unknown)(...a),
  saveStepEdits: (...a: unknown[]) => (saveStepEdits as (...x: unknown[]) => unknown)(...a),
  addStep: (...a: unknown[]) => (addStep as (...x: unknown[]) => unknown)(...a),
}))
const resuggestStep = vi.fn(async (_db: unknown, _t: string, _card: string, stepId: string, feedback: string) => (stored = { ...stored!, steps: stored!.steps.map(s => (s.id === stepId ? { ...s, id: 's9', summary: `Changed: ${feedback}` } : s)) }))
vi.mock('@/lib/actions/propose', () => ({
  resuggestCard: (...a: unknown[]) => (resuggestCard as (...x: unknown[]) => unknown)(...a),
  resuggestStep: (...a: unknown[]) => (resuggestStep as (...x: unknown[]) => unknown)(...a),
}))
vi.mock('@/lib/actions/confirm', () => {
  class CardError extends Error {
    constructor(message: string, readonly status = 400, readonly code?: string, readonly changes?: string[]) { super(message) }
  }
  return { CardError, confirmCard: (...a: unknown[]) => (confirmCard as (...x: unknown[]) => unknown)(...a) }
})

// Undoing what IRC did by itself (§24.7): the same function as the card's Undo button
const undoAutoCard = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ card: stored, stopped: ['Reply to casey@gmail.com'], alreadyDone: ['Add job note — Access Thursday'], switchedOff: [{ feature: 'action_step', kind: 'send_email:other' }] }))
vi.mock('@/lib/actions/undo-auto', () => ({ undoAutoCard: (...a: unknown[]) => undoAutoCard(...a) }))

// Job cards (§26): off unless a test turns them on
const nextAfterCard = vi.fn(async (..._a: unknown[]): Promise<unknown> => null)
vi.mock('@/lib/plans/run', () => ({ nextAfterCard: (...a: unknown[]) => nextAfterCard(...a) }))

const revealGuess = vi.fn(async () => true)
vi.mock('@/lib/learning/guesses', () => ({ revealGuess: (...a: unknown[]) => (revealGuess as (...x: unknown[]) => unknown)(...a) }))
const ctx = { supabase: {} as never, tenantId: 't1', userId: 'u1', voiceKeyId: 'k9' }
const { listActionCards, readActionCard, confirmActionCard, skipActionCard, starEmail, undoAutoActionCard, updateActionCard } = await import('../tools/action-cards')

beforeEach(() => {
  stored = card()
  for (const f of [listCards, skipCard, confirmCard, starThread, updateCardText, markCardDone, reopenCard, removeSteps, saveStepEdits, addStep, resuggestCard, resuggestStep]) f.mockClear()
  starredNow = []
})

describe('list_action_cards', () => {
  it('lists what needs doing, with the job, sender and steps', async () => {
    const out = await listActionCards.run({}, ctx)
    expect(listCards).toHaveBeenCalledWith(ctx.supabase, 't1', 'pending', { category: null })
    expect(out.text).toBe('1 action card needs you:\n1. Reply to Casey — confirm Thursday access (IRC1001, Casey Smith: "Access Thursday?") [Attend and Submit, urgent]. Steps: Reply to casey@gmail.com; Add job note — Access Thursday.')
    expect((out.data!.cards as { card_id: string }[])[0].card_id).toBe(CARD_ID)
  })

  it('says when nothing needs doing', async () => {
    stored = null
    expect((await listActionCards.run({ category: 'invoice' }, ctx)).text).toBe('No Invoices to pay cards need you right now.')
    expect(listCards).toHaveBeenCalledWith(ctx.supabase, 't1', 'pending', { category: 'invoice' })
  })
})

describe('read_action_card', () => {
  it('reads the steps exactly, including the draft email', async () => {
    const out = await readActionCard.run({ card_id: CARD_ID }, ctx)
    expect(out.text).toContain('Why: Inspection is booked Thursday.')
    expect(out.text).toContain('Step 1: Reply to casey@gmail.com.\nTo: casey@gmail.com\nSubject: Re: Access\nBody:\nHi Casey, Thursday works.')
    expect(out.text).toContain('Step 2: Add job note — Access Thursday.\nNote: Access Thursday')
  })

  it('reads an email edited in the app as its draft says', async () => {
    stored = card()
    stored.steps[0] = { ...stored.steps[0], draft: { id: 'r-1', to: 'casey@gmail.com', cc: 'jo@insurer.com', bcc: '', subject: 'Re: Access', html: '<p>Hi Casey,</p><p>Friday instead.</p>' } } as never
    const out = await readActionCard.run({ card_id: CARD_ID }, ctx)
    expect(out.text).toContain('Edited in the app. To: casey@gmail.com, cc jo@insurer.com\nSubject: Re: Access\nBody:\nHi Casey,\nFriday instead.')
    expect(out.text).not.toContain('Thursday works')
  })

  it('finds a card by its conversation, and refuses unknown ones', async () => {
    expect((await readActionCard.run({ conversation_id: 'abc1' }, ctx)).isError).toBeUndefined()
    expect(await readActionCard.run({ conversation_id: 'zzz9' }, ctx)).toMatchObject({ isError: true, text: 'That conversation has no action card.' })
    expect((await readActionCard.run({ card_id: 'nope' }, ctx)).isError).toBe(true)
    expect((await readActionCard.run({}, ctx)).isError).toBe(true)
  })
})

describe('confirm_action_card', () => {
  it('does every step not done yet, logged as voice', async () => {
    const out = await confirmActionCard.run({ card_id: CARD_ID }, ctx)
    expect(confirmCard.mock.calls[0].slice(0, 4)).toEqual(['t1', 'u1', CARD_ID, [{ id: 's1', args: undefined }, { id: 's2', args: undefined }]])
    expect((confirmCard.mock.calls[0] as unknown[])[4]).toMatchObject({ via: 'voice', voiceKeyId: 'k9' })
    expect(out.text).toBe('2 steps done.\n- Reply to casey@gmail.com: done\n- Add job note — Access Thursday: done')
  })

  it('with job cards on, says what\'s next on the job straight away', async () => {
    nextAfterCard.mockResolvedValueOnce({ result: { job: 'IRC1001' }, card: { id: 'c9', title: 'Tell the plumber Thursday', description: null, steps: [{ id: 'x', summary: 'Email Ace Plumbing' }] } })
    const out = await confirmActionCard.run({ card_id: CARD_ID }, ctx)
    expect(nextAfterCard).toHaveBeenCalledWith(ctx.supabase, 't1', expect.objectContaining({ id: CARD_ID, status: 'done' }), 'done', { reason: undefined })
    expect(out.text.split('\n').pop()).toBe('Next on IRC1001: Tell the plumber Thursday. Suggested: Email Ace Plumbing. Do all that? (card c9)')
  })

  it('does only the chosen steps, with changes, and logs chat as the app', async () => {
    await confirmActionCard.run({ card_id: CARD_ID, step_ids: ['s1'], changes: [{ step_id: 's1', body: 'Hi Casey, 10am instead.', mode: 'forward' }] }, { ...ctx, via: 'chat' })
    expect(confirmCard.mock.calls[0][3]).toEqual([{ id: 's1', args: { body: 'Hi Casey, 10am instead.' } }])
    expect((confirmCard.mock.calls[0] as unknown[])[4]).toMatchObject({ via: 'chat' })
  })

  it('stops when the job moved on since the card was written, and goes ahead with still_do', async () => {
    const { CardError } = await import('@/lib/actions/confirm')
    confirmCard.mockImplementationOnce(async () => { throw new (CardError as unknown as new (...a: unknown[]) => Error)('Since this card was written: Thu 6 Nov — Kyle: Sent the BAR. Is it still to do?', 409, 'changed_since', ['Thu 6 Nov — Kyle: Sent the BAR']) })
    const out = await confirmActionCard.run({ card_id: CARD_ID }, ctx)
    expect(out.isError).toBe(true)
    expect(out.text).toContain('Sent the BAR')
    expect(out.text).toContain('still_do')
    expect(out.data).toMatchObject({ changed_since: ['Thu 6 Nov — Kyle: Sent the BAR'] })
    await confirmActionCard.run({ card_id: CARD_ID, still_do: true }, ctx)
    expect((confirmCard.mock.calls[1] as unknown[])[4]).toMatchObject({ stillDo: true })
  })

  it('reads out what has happened since the card was written', async () => {
    stored = card({ changed_since: [{ at: '2026-11-06T06:00:00Z', line: 'Thu 6 Nov — Kyle: Sent the BAR' }] })
    expect((await readActionCard.run({ card_id: CARD_ID }, ctx)).text).toContain('Since this was written (check it\'s still to do): Thu 6 Nov — Kyle: Sent the BAR')
  })

  it('refuses steps that are not on the card, or a card with none', async () => {
    expect((await confirmActionCard.run({ card_id: CARD_ID, step_ids: ['s9'] }, ctx)).isError).toBe(true)
    stored = card({ steps: [] })
    expect((await confirmActionCard.run({ card_id: CARD_ID }, ctx)).isError).toBe(true)
    expect(confirmCard).not.toHaveBeenCalled()
  })
})

describe('clear_action_card', () => {
  it('skips a card that can still change', async () => {
    expect((await skipActionCard.run({ card_id: CARD_ID }, ctx)).text).toBe('Cleared "Reply to Casey — confirm Thursday access".')
    expect(skipCard).toHaveBeenCalledWith(ctx.supabase, 't1', CARD_ID, 'u1', undefined)
    await skipActionCard.run({ card_id: CARD_ID, reason: 'done_elsewhere' }, ctx)
    expect(skipCard).toHaveBeenLastCalledWith(ctx.supabase, 't1', CARD_ID, 'u1', 'done_elsewhere')
    stored = card({ status: 'done' })
    expect(await skipActionCard.run({ card_id: CARD_ID }, ctx)).toMatchObject({ isError: true, text: "That card is done — it can't be cleared now." })
  })

  it('with job cards on, says what\'s next on the job once it\'s cleared', async () => {
    nextAfterCard.mockResolvedValueOnce({ result: { job: 'IRC1001' }, card: null })
    const out = await skipActionCard.run({ card_id: CARD_ID, reason: 'not_needed' }, ctx)
    expect(nextAfterCard).toHaveBeenLastCalledWith(ctx.supabase, 't1', expect.objectContaining({ id: CARD_ID }), 'cleared', { reason: 'not_needed' })
    expect(out.text).toBe('Cleared "Reply to Casey — confirm Thursday access".\nNothing else needs you on IRC1001 right now.')
  })
})

describe('undo_auto_card', () => {
  it('undoes a card IRC ran by itself with the app\'s own function, without logging it twice, and reads back what happened', async () => {
    stored = card({ status: 'done', outcome: 'Auto-confirmed: 2 steps done' })
    const out = await undoAutoActionCard.run({ card_id: CARD_ID }, ctx)
    expect(undoAutoCard).toHaveBeenLastCalledWith(ctx.supabase, 't1', 'u1', CARD_ID, null, { log: false })
    expect(out.text).toBe([
      'Undone "Reply to Casey — confirm Thursday access".',
      'Stopped before it went: Reply to casey@gmail.com — it\'s in Drafts.',
      'Already done, so not undone: Add job note — Access Thursday.',
      'IRC will ask first for this kind again.',
    ].join('\n'))
    expect(undoAutoActionCard.permission).toBe('actions.review')
  })

  it('says why when the card can\'t be undone', async () => {
    const { CardError } = await import('@/lib/actions/confirm')
    undoAutoCard.mockImplementationOnce(async () => { throw new CardError('Only a card IRC ran by itself can be undone', 409) })
    expect(await undoAutoActionCard.run({ card_id: CARD_ID }, ctx)).toMatchObject({ isError: true, text: 'Only a card IRC ran by itself can be undone' })
  })
})

describe('star_email', () => {
  it('stars conversations under a star, as the user', async () => {
    const out = await starEmail.run({ conversation_ids: ['abc1'], star: 'invoice' }, ctx)
    expect(starThread.mock.calls[0].slice(1)).toEqual(['t1', 'abc1', 'invoice', 'u1'])
    expect(out.text).toBe('Starred 1 email as Invoices to pay ("Email abc1").')
  })

  it('takes stars off only where there is one', async () => {
    starredNow = ['abc1']
    const out = await starEmail.run({ conversation_ids: ['abc1', 'def2'], star: 'none' }, ctx)
    expect(starThread.mock.calls.map(c => c.slice(2, 4))).toEqual([['abc1', null]])
    expect(out.text).toBe('Took the star off 1 email.')
    starredNow = []
    expect((await starEmail.run({ conversation_ids: ['abc1'], star: 'none' }, ctx)).text).toBe('None of those were starred.')
  })

  it('refuses an unknown star or no conversations', async () => {
    expect((await starEmail.run({ conversation_ids: ['abc1'], star: 'gold' }, ctx)).isError).toBe(true)
    expect((await starEmail.run({ conversation_ids: ['not an id'], star: 'other' }, ctx)).isError).toBe(true)
    expect(starThread).not.toHaveBeenCalled()
  })
})

describe('update_action_card', () => {
  it('retitles a card and fixes its steps without doing them', async () => {
    const out = await updateActionCard.run({
      card_id: CARD_ID, title: 'Reply to Casey — Friday instead',
      remove_steps: ['s1'], change_steps: [{ step_id: 's2', args: { note: 'Access Friday' } }],
      add_steps: [{ tool: 'add_job_note', args: { job_number: 'IRC1001', note: 'Key under mat' } }],
    }, ctx)
    expect(out.isError).toBeFalsy()
    expect(removeSteps).toHaveBeenCalledWith('t1', CARD_ID, ['s1'], { db: ctx.supabase })
    expect(saveStepEdits).toHaveBeenCalledWith('t1', CARD_ID, 's2', { note: 'Access Friday' }, { db: ctx.supabase })
    expect(addStep).toHaveBeenCalledWith('t1', CARD_ID, 'add_job_note', { job_number: 'IRC1001', note: 'Key under mat' }, { db: ctx.supabase })
    expect(out.text).toContain('removed "Reply to casey@gmail.com", changed "Add job note — Access Friday", added "Add job note — Key under mat", retitled it "Reply to Casey — Friday instead"')
    expect(out.text).toContain('Steps: Add job note — Access Friday; Add job note — Key under mat.')
    expect(confirmCard).not.toHaveBeenCalled()
  })

  it('has the AI redo the card from what the user says', async () => {
    const before = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'k'
    const out = await updateActionCard.run({ card_id: CARD_ID, redo_with: 'they want a quote' }, ctx)
    process.env.ANTHROPIC_API_KEY = before
    expect(resuggestCard).toHaveBeenCalledWith(ctx.supabase, 't1', { cardId: CARD_ID }, 'they want a quote', 'u1')
    expect(out.text).toContain('had the AI redo it')
    expect((await updateActionCard.run({ card_id: CARD_ID, redo_with: 'x', remove_steps: ['s1'] }, ctx)).isError).toBe(true)
  })

  it('has the AI change one step, leaving the others', async () => {
    const before = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'k'
    const step = stored!.steps[0]
    const out = await updateActionCard.run({ card_id: CARD_ID, redo_step: { step_id: step.id, with: 'make it shorter' } }, ctx)
    process.env.ANTHROPIC_API_KEY = before
    expect(resuggestStep).toHaveBeenCalledWith(ctx.supabase, 't1', CARD_ID, step.id, 'make it shorter', 'u1')
    expect(out.text).toContain(`had the AI change "${step.summary}"`)
    expect(out.text).toContain('Changed: make it shorter')
    expect((await updateActionCard.run({ card_id: CARD_ID, redo_step: { step_id: step.id, with: '' } }, ctx)).isError).toBe(true)
    expect((await updateActionCard.run({ card_id: CARD_ID, redo_with: 'x', redo_step: { step_id: step.id, with: 'y' } }, ctx)).isError).toBe(true)
  })

  it('marks a card done, or puts a done one back on the list', async () => {
    expect((await updateActionCard.run({ card_id: CARD_ID, status: 'done' }, ctx)).text).toContain('marked it done')
    expect(markCardDone).toHaveBeenCalledWith(ctx.supabase, 't1', CARD_ID, 'u1')
    stored = card({ status: 'skipped' })
    expect((await updateActionCard.run({ card_id: CARD_ID, status: 'pending' }, ctx)).text).toContain('put it back on the list')
    expect(reopenCard).toHaveBeenCalled()
  })

  it('says what went wrong, and what was already done', async () => {
    const out = await updateActionCard.run({ card_id: CARD_ID, remove_steps: ['s1'], add_steps: [{ tool: 'get_job_summary', args: {} }] }, ctx)
    expect(out).toMatchObject({ isError: true })
    expect(out.text).toBe('"get_job_summary" can\'t be a step. Before that: removed "Reply to casey@gmail.com".')
    expect((await updateActionCard.run({ card_id: CARD_ID }, ctx)).isError).toBe(true)
  })
})

describe('a job card IRC is watching (§24.13)', () => {
  const watched = () => card({
    source: 'plan', source_ref: 'j1:job', title: 'Send the work orders', description: 'Signed. IRC would send the work orders.',
    situation: { type: 'paperwork_signed', line: 'Signed and paid; no trades booked yet' }, watching: true, stage: 'watch',
    job: { id: 'j1', job_number: 'IRC1001', insured_name: 'Casey Smith', property_address: '1 Main St' }, conversation: null,
  })

  it('lists and reads as what\'s going on, with IRC\'s guess kept back', async () => {
    stored = watched()
    const list = await listActionCards.run({}, ctx)
    expect(list.text).toContain('1. Signed and paid; no trades booked yet (IRC1001, 1 Main St) [IRC watching, urgent].')
    expect(list.text).toContain('ask the owner what they want done')
    expect(list.text).not.toContain('Reply to casey')
    expect((list.data as { cards: { steps: unknown[]; watching: boolean }[] }).cards[0]).toMatchObject({ steps: [], watching: true })
    const read = await readActionCard.run({ card_id: CARD_ID }, ctx)
    expect(read.text).toContain('IRC1001, 1 Main St: Signed and paid; no trades booked yet.')
    expect(read.text).not.toContain('Hi Casey')
    expect(revealGuess).not.toHaveBeenCalled()
  })

  it('shows the guess when the owner asks, and IRC notes it was seen', async () => {
    stored = watched()
    const read = await readActionCard.run({ card_id: CARD_ID, show_guess: true }, ctx)
    expect(revealGuess).toHaveBeenCalledWith(ctx.supabase, 't1', CARD_ID)
    expect(read.text).toContain('Body:\nHi Casey, Thursday works.')
  })
})
