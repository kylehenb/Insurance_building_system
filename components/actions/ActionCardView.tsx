'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import type { CardWithContext } from '@/lib/actions/cards'
import { cardThreadId, THEN_TOOL } from '@/lib/actions/card-basics'
import { spokenDue } from '@/lib/actions/followup-dates'
import { EmailStep } from './EmailStep'
import { OriginalEmail } from './OriginalEmail'
import { StepPanel } from './StepPanel'
import { RemindMe } from './RemindMe'
import { GotIt, TellIRC, teachCard, type Told } from './TeachIRC'
import type { DebriefPoint } from '@/lib/learning/debrief'

// One action card: what the email
// says (and the email itself, opened in place), the AI's suggested steps —
// each can be unticked, opened to see exactly what it will do, and changed
// right there (an email's text too; its composer for more) — and Do steps /
// Skip, which first saves whatever is still being changed on the card. Doing runs
// the ticked steps through the user's own permissions (lib/actions/confirm.ts).
// Tell IRC is the card's one box for anything said about it, typed or
// dictated (lib/actions/tell.ts): news goes on the job, the card is closed
// when it's dealt with, steps or the whole card change where that's asked
// for, and it learns from all of it — several of these in one go. An
// unticked step is skipped when the others are done. Remind me sets a follow-up (lib/actions/followups.ts), and a
// follow-up that's due is a card like any other, saying what it was for.
// When the job has moved on since the card was written, it says what happened
// ("Since this was written"), and Do steps asks before anything runs; a card
// IRC closed because the job moved on can be put back (lib/actions/recheck.ts).

interface Props {
  card: CardWithContext
  /** In the conversation panel: no "open conversation" line, tighter */
  compact?: boolean
  onChanged(card: CardWithContext | null, message: string, error?: boolean): void
  onOpenConversation?(threadId: string): void
  /** A job's card: the office's own to-dos on the job it has taken in (shown inside it, not on their own) */
  todos?: CardWithContext[]
}

export type JobCheck = { result: 'confirmed' | 'assumed'; text: string }

const lines = (block: string | undefined) => (block ?? '').split('\n').map(l => l.replace(/^- /, '').trim()).filter(Boolean)

/**
 * A job's card text (lib/plans/apply.ts cardText): what's going on, what IRC
 * checked or decided itself ("IRC checked:" lines, each confirmed or assumed),
 * then what only the owner can do ("Yours to do:" lines).
 */
export function splitJobText(description: string | null): { brief: string; checks: JobCheck[]; desk: string[] } {
  const [head, rest] = (description ?? '').split(/\n\nYours to do:\n/)
  const [brief, checked] = head.split(/\n\nIRC checked:\n/)
  const checks = lines(checked).map(l => {
    const m = l.match(/^\[(confirmed|assumed)\]\s*(.*)$/)
    return m ? { result: m[1] as JobCheck['result'], text: m[2] } : { result: 'assumed' as const, text: l }
  })
  return { brief: brief.trim(), checks, desk: lines(rest) }
}

const STATUS_NOTE: Partial<Record<CardWithContext['status'], string>> = {
  queued: 'Waiting to be read…',
  generating: 'Reading the email and the job file…',
  running: 'Doing the steps…',
}

function ago(iso: string | null): string {
  if (!iso) return ''
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const h = Math.round(mins / 60)
  if (h < 24) return `${h} h ago`
  return `${Math.round(h / 24)} d ago`
}

/** "on 25 Oct" */
const setOn = (iso: string) => `on ${new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Perth', day: 'numeric', month: 'short' }).format(new Date(iso))}`

/** The job moved on since the card was written: what happened, to ask about before doing it */
class ChangedSince extends Error {
  constructor(message: string, readonly changes: string[]) { super(message) }
}

async function post(url: string, body?: unknown) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  const data = await res.json().catch(() => ({}))
  if (!res.ok && data.code === 'changed_since') throw new ChangedSince(data.error, Array.isArray(data.changes) ? data.changes : [])
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong')
  return data
}

/** Outcomes of cards IRC closed itself because the job moved on (lib/actions/recheck.ts) */
const LOOKS_DONE = ['Looks done: ', 'Same as another card: ']

export function ActionCardView({ card: given, compact, onChanged, onOpenConversation, todos = [] }: Props) {
  // Step changes saved on the card (a draft, an edited note) show straight
  // away; the next refresh brings the same from the server
  const [edited, setEdited] = useState<CardWithContext | null>(null)
  useEffect(() => { setEdited(null) }, [given])
  const card = edited ?? given
  // A job's card (§26) reads as the job: where, what's going on, what needs doing
  const isJobCard = card.source === 'plan' && !!card.job
  const jobText = splitJobText(card.description)
  // IRC is still watching this type of situation (§24.13): only what's going on shows; you say what to do
  const watching = isJobCard && !!card.watching

  const open = card.status === 'pending' || card.status === 'failed'
  const live = open || card.status === 'queued' || card.status === 'generating'
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(card.steps.filter(s => s.status !== 'done' && s.status !== 'skipped').map(s => s.id)))
  // Opened steps; the first email to send starts open
  const [shown, setShown] = useState<Set<string>>(() => new Set(card.steps.filter(s => s.kind === 'email' && s.status !== 'done').slice(0, 1).map(s => s.id)))
  const [composing, setComposing] = useState<string | null>(null)
  const [showWhy, setShowWhy] = useState(false)
  const [showEmail, setShowEmail] = useState(false)
  const [reminding, setReminding] = useState(false)
  // Tell IRC (§24.8): the card's one box — news for the job, changes, closing it, teaching; left in it with Do or Clear it only teaches. The takeaways show after
  const [teachText, setTeachText] = useState('')
  const [takeaways, setTakeaways] = useState<DebriefPoint[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  // Do steps found the job had moved on: what happened, waiting for "still do it"
  const [askChanged, setAskChanged] = useState<string[] | null>(null)
  const flushers = useRef(new Map<string, () => Promise<void>>())

  // New or remade steps (the card stays mounted as it changes): new ones
  // start ticked, the office's unticks are kept, done ones drop off
  const stepIds = card.steps.map(s => `${s.id}:${s.status ?? ''}`).join()
  const seen = useRef(new Set(card.steps.map(s => s.id)))
  useEffect(() => {
    const fresh = card.steps.filter(s => !seen.current.has(s.id))
    seen.current = new Set(card.steps.map(s => s.id))
    const todo = new Set(card.steps.filter(s => s.status !== 'done' && s.status !== 'skipped').map(s => s.id))
    setTicked(t => new Set([...t, ...fresh.map(s => s.id)].filter(id => todo.has(id))))
    // A remade card opens its first email, as a new one does
    if (fresh.length) setShown(x => {
      const kept = [...x].filter(id => seen.current.has(id))
      const email = fresh.find(s => s.kind === 'email')
      return new Set(email && !kept.length ? [...kept, email.id] : kept)
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the steps themselves change
  }, [stepIds])

  const registerFlush = useCallback((stepId: string, flush: (() => Promise<void>) | null) => {
    if (flush) flushers.current.set(stepId, flush)
    else flushers.current.delete(stepId)
  }, [])
  const toggleShown = (id: string) => setShown(x => { const n = new Set(x); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const message = useCallback((text: string, error?: boolean) => onChanged(null, text, error), [onChanged])

  /** "Show what IRC would do": the card's steps show from now on, and IRC knows its guess was seen */
  async function revealGuess() {
    setBusy('guess')
    try {
      const res = await fetch(`/api/actions/${card.id}/guess`, { method: 'POST' })
      const out = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(out.error || 'Couldn\'t show it')
      if (out.card) setEdited(out.card)
    } catch (err) {
      message(err instanceof Error ? err.message : 'Couldn\'t show it', true)
    } finally {
      setBusy(null)
    }
  }

  async function run(what: string, fn: () => Promise<void>) {
    setBusy(what)
    try {
      await fn()
    } catch (err) {
      onChanged(null, err instanceof Error ? err.message : 'Something went wrong', true)
    } finally {
      setBusy(null)
    }
  }

  const confirm = (stillDo = false) => run('confirm', async () => {
    // What's being written in a composer is saved first, so it's what goes
    for (const flush of flushers.current.values()) await flush()
    const steps = card.steps.filter(s => ticked.has(s.id) && s.status !== 'done').map(s => ({ id: s.id }))
    let updated: CardWithContext
    try {
      ({ card: updated } = await post(`/api/actions/${card.id}/confirm`, { steps, ...(stillDo ? { still_do: true } : {}) }))
    } catch (err) {
      if (err instanceof ChangedSince) { setAskChanged(err.changes); return }
      throw err
    }
    setAskChanged(null)
    const failed = (updated as CardWithContext).steps.find(s => s.status === 'failed')
    const learned = failed ? '' : await teachAlong()
    onChanged(updated, failed ? `Stopped: ${failed.summary} — ${failed.result ?? 'failed'}` : `${(updated as CardWithContext).outcome ?? 'Done.'}${learned}`, !!failed)
    if (!failed && updated.status === 'done') void whatsNext('done')
  })
  // Done or cleared isn't the end of the job (§26): it's looked at straight away, and its next card shows —
  // with the "Then:" steps said yes to prepared. After the card has moved on, so it doesn't hold anything up
  async function whatsNext(how: 'done' | 'cleared', reason?: string) {
    if (!card.job_id) return
    const place = card.job?.property_address || card.job?.job_number || 'the job'
    message(`Looking at what's next on ${place}…`)
    try {
      const out = await post(`/api/actions/${card.id}/next`, { how, ...(reason ? { reason } : {}) }) as { card: CardWithContext | null; planned: boolean; error: string | null }
      if (out.card) onChanged(out.card, `Next on ${place}: ${out.card.title}`)
      else if (out.error) message(`Couldn't work out what's next on ${place}: ${out.error}`, true)
      else if (out.planned) message(`Nothing else needs you on ${place} right now.`)
    } catch (err) {
      message(`Couldn't work out what's next on ${place}: ${err instanceof Error ? err.message : 'something went wrong'}`, true)
    }
  }
  // What was said in Tell IRC goes with Do or Skip: the takeaways show, and in the message as the card moves to Done
  async function teachAlong(): Promise<string> {
    if (!teachText.trim()) return ''
    const points = await teachCard(card.id, teachText).catch(() => [] as DebriefPoint[])
    setTeachText('')
    setTakeaways(points)
    return points.length ? ` Got it — ${points.map(p => p.lesson).join(' · ')}` : ''
  }
  // A card IRC ran by itself that shouldn't have: stop its held emails, count it as wrong, turn its switch off (§24.7)
  const ranAlone = card.status === 'done' && !!card.outcome?.startsWith('Auto-confirmed') && !card.outcome.includes('then undone')
  const undoAuto = () => run('undo', async () => {
    const out = await post(`/api/actions/${card.id}/undo-auto`) as { card: CardWithContext; stopped: string[]; alreadyDone: string[]; switchedOff: unknown[] }
    const parts = [
      out.stopped.length ? `Stopped before sending: ${out.stopped.join('; ')} (it's in Drafts).` : null,
      out.alreadyDone.length ? `Already done, so not undone: ${out.alreadyDone.join('; ')}.` : null,
      out.switchedOff.length ? 'IRC will propose these again instead of doing them by itself.' : null,
    ].filter(Boolean)
    onChanged({ ...card, ...out.card }, `Undone. ${parts.join(' ')}`)
  })
  const putBack = () => run('reopen', async () => {
    const { card: updated } = await post(`/api/actions/${card.id}/reopen`)
    onChanged(updated, 'Back on the list.')
  })
  // Clear (off the list, nothing more to do) asks in one tap: done, not needed, later (a day), or wrong
  const [skipping, setSkipping] = useState(false)
  const asksWhy = !watching && (card.steps.length > 0 || card.source === 'plan')
  const skip = (reason?: 'done_elsewhere' | 'not_needed' | 'wrong') => run('skip', async () => {
    setSkipping(false)
    await post(`/api/actions/${card.id}/skip`, reason ? { reason } : undefined)
    const learned = await teachAlong()
    onChanged({ ...card, status: 'skipped', outcome: 'Cleared' }, `Card cleared.${learned}`)
    void whatsNext('cleared', reason === 'done_elsewhere' ? 'done another way' : reason === 'not_needed' ? 'not needed' : reason === 'wrong' ? 'the AI got it wrong' : undefined)
  })
  // One of the office's own to-dos shown on this job's card: done, off the list
  const clearTodo = (t: CardWithContext) => run(`todo:${t.id}`, async () => {
    await post(`/api/actions/${t.id}/skip`)
    onChanged(null, `Done: ${t.title}`)
  })
  const retry = () => run('retry', async () => {
    const which = card.source === 'email' ? { threadId: card.source_ref } : { cardId: card.id }
    const { card: updated } = await post('/api/actions/suggest', which)
    onChanged(updated, 'Suggestions updated.')
  })
  // What Tell IRC did: the card as it is now, the takeaways, and what to say
  function told(t: Told) {
    setTakeaways(t.takeaways)
    const said = [
      t.noted ? `On the job: ${t.noted}` : null,
      t.change === 'closed' ? 'Card closed — dealt with.' : t.change === 'step' ? `Changed: ${t.step}.` : t.change === 'card' ? 'Card redone with what you said.' : null,
      t.note,
    ].filter(Boolean).join(' ')
    if (t.change === 'none') {
      message(said || (t.takeaways.length ? 'Got it.' : 'Noted against this card — nothing general to take from it.'))
      return
    }
    const updated = t.card as CardWithContext | null
    onChanged(updated, said)
    // Keep the changed step in view
    if (t.change === 'step' && updated) {
      const at = card.steps.findIndex(s => s.summary === t.step)
      const now = updated.steps[at]
      if (now) requestAnimationFrame(() => document.getElementById(`ac-step-${now.id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
    }
  }

  const toDo = card.steps.filter(s => ticked.has(s.id) && s.status !== 'done').length
  const thinking = (card.source === 'followup' || card.source === 'appointment') && card.status === 'generating' ? 'Checking where the job is at…' : STATUS_NOTE[card.status]
  const f = card.follow_up
  const thread = cardThreadId(card)
  // Email cards are remade from their conversation; a follow-up or appointment check-in while it's on the list
  // As redoable in lib/actions/tell.ts: a job's card is redone by its planner
  const redoable = card.source === 'email' ? !!card.source_ref : (card.source === 'followup' || card.source === 'appointment' || card.source === 'plan') && live

  return (
    <article id={`ac-${card.id}`} className={`ac${compact ? ' compact' : ''}${card.priority && card.priority >= 80 ? ' high' : ''} st-${card.status}`}>
      {isJobCard ? (
      <header className="ac-head">
        <div className="ac-titles">
          <div className="ac-place">
            {card.priority && card.priority >= 80 ? <span className="ac-urgent" title="Urgent">●</span> : null}
            {card.job?.property_address || card.job?.job_number || card.title}
          </div>
          {card.job && (
            <div className="ac-jobline">
              <Link href={`/dashboard/jobs/${card.job.id}`}>{card.job.job_number}</Link>{card.job.insured_name ? ` · ${card.job.insured_name}` : ''}
            </div>
          )}
        </div>
        <div className="ac-meta"><span className="ac-when">{ago(card.updated_at)}</span></div>
      </header>
      ) : (
      <header className="ac-head">
        <div className="ac-titles">
          <div className="ac-title">
            {card.priority && card.priority >= 80 ? <span className="ac-urgent" title="Urgent">●</span> : null}
            {thinking && card.title === 'Reading the email…' ? (card.conversation?.subject ?? 'New email') : card.title}
          </div>
          {!compact && card.conversation && (
            <button className="ac-source" onClick={() => thread && onOpenConversation?.(thread)}>
              {card.conversation.from ? `${card.conversation.from}: ` : ''}{card.conversation.subject ?? '(no subject)'}
            </button>
          )}
        </div>
        <div className="ac-meta">
          {card.job && <Link href={`/dashboard/jobs/${card.job.id}`} className="ac-job">{card.job.job_number}</Link>}
          <span className="ac-when">{ago(card.updated_at)}</span>
        </div>
      </header>
      )}

      {thinking ? (
        <div className="ac-thinking"><span className="ac-spin" aria-hidden /> {thinking}</div>
      ) : (
        <>
          {f?.waiting ? (
            <div className="ac-followup">
              ⏳ Waiting on {f.waiting.name} for <b>{f.waiting.asked}</b> since {setOn(f.waiting.sent_at)}{card.follow_up_for ? ` (for ${card.follow_up_for}${f.waiting.pinned === 'job_owner' ? ', the job owner' : ''})` : ''}. {f.waiting.on_behalf_of ? `${f.waiting.on_behalf_of}. ` : ''}{f.waiting.reason}
            </div>
          ) : f?.kind === 'todo' ? (
            <div className="ac-followup">
              📝 To-do {card.follow_up_for ? `${card.follow_up_for} added` : 'added'} {setOn(card.created_at)}{card.due_at && card.due_at > card.created_at ? ` for ${spokenDue(card.due_at)}` : ''}{f.todo?.mode === 'do' ? ' — IRC drafted the steps' : ''}
            </div>
          ) : f && (
            <div className="ac-followup">
              ⏰ Follow-up you set {setOn(card.created_at)}{card.due_at ? ` for ${spokenDue(card.due_at)}` : ''}{f.who ? `, with ${f.who}` : ''}: <b>{f.note}</b>
            </div>
          )}
          {watching ? (
            <>
              <div className="ac-sec">What&apos;s going on</div>
              <p className="ac-summary">{card.situation?.line || jobText.brief}</p>
              <div className="ac-watch">
                <b>IRC is learning this kind of job from you.</b> Say what you want done, in Claude or in the box below, and IRC will learn from how you handle it.
                <button type="button" className="ac-link" disabled={!!busy} onClick={revealGuess} title="See the steps IRC would take. It still learns from what you do">
                  {busy === 'guess' ? 'Showing…' : 'Show what IRC would do'}
                </button>
              </div>
            </>
          ) : isJobCard ? (
            <>
              {jobText.brief && (
                <>
                  <div className="ac-sec">What&apos;s going on</div>
                  <p className="ac-summary">{jobText.brief}</p>
                </>
              )}
              {jobText.checks.length > 0 && (
                <>
                  <div className="ac-sec">What IRC checked</div>
                  <ul className="ac-checks">
                    {jobText.checks.map(c => (
                      <li key={c.text} className={`r-${c.result}`}>
                        <span className="ac-check-tag" title={c.result === 'confirmed' ? 'The job file or emails show it' : 'No proof found — IRC made the call; correct it if it\'s wrong'}>
                          {c.result === 'confirmed' ? '✓ Confirmed' : '? Assumed'}
                        </span>
                        <span>{c.text}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <div className="ac-sec">What needs doing</div>
              <div className="ac-task">{card.title}</div>
            </>
          ) : card.description && <p className="ac-summary">{card.description}</p>}
          {open && !askChanged && card.changed_since?.length > 0 && (
            <div className="ac-since">
              <b>Since this was written</b> — check it&apos;s still to do:
              <ul>{card.changed_since.map(c => <li key={c.at + c.line}>{c.line}</li>)}</ul>
            </div>
          )}
          {!watching && <div className="ac-why">
            {card.reasoning && <button onClick={() => setShowWhy(w => !w)}>{showWhy ? 'Hide why' : 'Why?'}</button>}
            {!compact && thread && (
              <button onClick={() => setShowEmail(e => !e)}>{showEmail ? 'Hide the email' : 'Show the email'}</button>
            )}
            {showWhy && card.reasoning && <p>{card.reasoning}</p>}
          </div>}
          {showEmail && thread && <OriginalEmail threadId={thread} onOpenConversation={onOpenConversation} />}

          {!watching && card.steps.length > 0 && (
            <ol className="ac-steps">
              {card.steps.map(step => {
                const done = step.status === 'done' || step.status === 'waiting'
                const editable = open && !done
                // A "Then:" step: prepared once the steps above are done — nothing to open yet
                const later = step.tool === THEN_TOOL
                const isShown = !later && (shown.has(step.id) || composing === step.id)
                return (
                  <li key={step.id} id={`ac-step-${step.id}`} className={`ac-step k-${step.kind}${step.status ? ` s-${step.status}` : ''}`}>
                    <div className="ac-step-row">
                      <label className="ac-step-tick">
                        <input type="checkbox" disabled={!open || done} checked={done || ticked.has(step.id)}
                          onChange={e => setTicked(t => { const n = new Set(t); if (e.target.checked) n.add(step.id); else n.delete(step.id); return n })} />
                        <span className="ac-step-text">{step.summary}</span>
                      </label>
                      {step.draft && !done && <span className="ac-step-status">edited</span>}
                      {editable && !ticked.has(step.id) && <span className="ac-step-status">will be skipped</span>}
                      {later && editable && <span className="ac-step-status">prepared once the steps above are done</span>}
                      {step.status && <span className="ac-step-status">{step.status === 'waiting' ? 'waiting for approval' : later && step.status === 'done' ? 'being prepared next' : step.status}</span>}
                      <span className="ac-step-btns">
                        {!later && <button type="button" className="ac-link" onClick={() => { if (composing === step.id) setComposing(null); toggleShown(step.id) }}>
                          {isShown ? 'Hide' : editable ? 'Edit' : 'View'}
                        </button>}
                      </span>
                    </div>
                    {isShown && (step.kind === 'email' && step.tool === 'send_email' ? (
                      <EmailStep
                        card={card}
                        step={step}
                        editable={editable}
                        composing={composing === step.id}
                        onComposing={on => setComposing(on ? step.id : null)}
                        onCard={setEdited}
                        onRan={updated => onChanged(updated, updated.steps.find(s => s.id === step.id)?.result ?? 'Sent.')}
                        onError={text => message(text, true)}
                        registerFlush={registerFlush}
                      />
                    ) : (
                      <StepPanel card={card} step={step} editable={editable} onCard={setEdited} onMessage={message} registerFlush={registerFlush} />
                    ))}
                    {step.result && (step.status === 'failed' || done) && <div className="ac-result">{step.result}</div>}
                  </li>
                )
              })}
            </ol>
          )}

          {isJobCard && ((!watching && jobText.desk.length > 0) || todos.length > 0) && (
            <ul className="ac-desk">
              {!watching && jobText.desk.map(d => <li key={d}><span className="ac-desk-tag">Yours</span>{d}</li>)}
              {todos.map(t => (
                <li key={t.id}>
                  <span className="ac-desk-tag">Your {t.follow_up?.kind === 'todo' ? 'to-do' : 'reminder'}</span>
                  <span className="ac-desk-text">{t.title}{t.follow_up?.note && t.follow_up.note !== t.title ? ` — ${t.follow_up.note}` : ''}</span>
                  <button type="button" className="ac-link" disabled={!!busy} onClick={() => clearTodo(t)} title="Done, or not needed any more: take it off">Done</button>
                </li>
              ))}
            </ul>
          )}

          {card.status === 'failed' && card.error_log && <div className="ac-error">{card.error_log}</div>}
          {(card.status === 'done' || card.status === 'skipped' || card.status === 'no_action') && card.outcome && (
            <div className="ac-outcome">
              {LOOKS_DONE.some(p => card.outcome!.startsWith(p)) && <span className="ac-auto">Closed by IRC · </span>}
              {card.outcome}
            </div>
          )}

          {askChanged && (
            <div className="ac-since ask">
              <b>The job has moved on since this card was written:</b>
              <ul>{askChanged.map(line => <li key={line}>{line}</li>)}</ul>
              Is it still to do?
              <div className="ac-ask-btns">
                <button className="ac-btn primary" disabled={!!busy} onClick={() => confirm(true)}>{busy === 'confirm' ? 'Working…' : 'Yes, do it'}</button>
                <button className="ac-btn" disabled={!!busy} onClick={() => { setAskChanged(null); skip('done_elsewhere') }}>No — it&apos;s dealt with</button>
                <button className="ac-btn ghost" disabled={!!busy} onClick={() => setAskChanged(null)}>Cancel</button>
              </div>
            </div>
          )}

          {card.status !== 'running' && (
            <TellIRC
              cardId={card.id}
              value={teachText}
              onValue={setTeachText}
              busy={!!busy}
              open={open}
              onTold={told}
              onError={text => message(text, true)}
            />
          )}
          <GotIt points={takeaways} onChange={setTakeaways} />

          {reminding && (
            <RemindMe
              title="Later — bring it back on"
              note={f ? f.note : `Follow up: ${card.title}`}
              who={f ? f.who : card.conversation?.from ?? null}
              jobId={card.job_id}
              jobNumber={card.job?.job_number}
              threadId={thread}
              fromCardId={card.id}
              canClear={open}
              onDone={(text, cleared) => {
                setReminding(false)
                onChanged(cleared ? { ...card, status: 'done', outcome: text } : null, text)
              }}
              onError={text => message(text, true)}
              onCancel={() => setReminding(false)}
            />
          )}

          <footer className="ac-foot">
            {ranAlone && (
              <button className="ac-btn" disabled={!!busy} onClick={undoAuto} title="IRC shouldn't have done this by itself: stop any email still waiting to go, and go back to asking first">
                {busy === 'undo' ? 'Undoing…' : 'Undo — shouldn\'t have run'}
              </button>
            )}
            {(card.status === 'done' || card.status === 'skipped' || card.status === 'no_action') && (
              <button className="ac-btn" disabled={!!busy} onClick={putBack} title="It still needs doing: put it back on the to-do list">
                {busy === 'reopen' ? 'Putting back…' : 'Put back on the list'}
              </button>
            )}
            {open && !watching && card.steps.length > 0 && !askChanged && (
              <button className="ac-btn primary" disabled={!!busy || toDo === 0} onClick={() => confirm()}>
                {busy === 'confirm' ? 'Working…' : toDo === 1 ? 'Do this step' : `Do ${toDo} steps`}
              </button>
            )}
            {open && !skipping && <button className="ac-btn" disabled={!!busy} onClick={() => (asksWhy ? setSkipping(true) : skip(watching ? 'done_elsewhere' : undefined))} title={watching ? 'You dealt with it: take it off the list (IRC learns from what you did)' : 'Nothing more to do: take it off the list'}>{asksWhy ? 'Clear' : 'Done'}</button>}
            {open && skipping && (
              <span className="ac-skip">
                <span className="ac-skip-q">Is it…</span>
                <button className="ac-btn" disabled={!!busy} onClick={() => skip('done_elsewhere')} title="You dealt with it yourself — doesn't count against the AI">Done</button>
                <button className="ac-btn" disabled={!!busy} onClick={() => skip('not_needed')} title="It doesn't need doing. If the job still can't move on without it, IRC raises it again in two weeks">Not needed</button>
                <button className="ac-btn" disabled={!!busy} onClick={() => { setSkipping(false); setReminding(true) }} title="Off the list until a day you pick">Later</button>
                <button className="ac-btn" disabled={!!busy} onClick={() => skip('wrong')} title="The AI got it wrong">Wrong</button>
                <button className="ac-btn ghost" disabled={!!busy} onClick={() => setSkipping(false)}>Cancel</button>
              </span>
            )}
            {card.status !== 'running' && (
              <span className="ac-foot-right">
                {!reminding && (
                  <button className="ac-btn ghost" disabled={!!busy} onClick={() => setReminding(true)} title="Later: off the list until a day you pick, then back with the chase drafted">
                    ⏰ Later
                  </button>
                )}
                {/* Only when the AI stopped: anything else to change is said in the box */}
                {redoable && card.status === 'failed' && (
                  <button className="ac-btn ghost" disabled={!!busy} onClick={() => retry()} title="The AI stopped: have it read the job again">
                    {busy === 'retry' ? 'Reading…' : 'Try again'}
                  </button>
                )}
              </span>
            )}
          </footer>
        </>
      )}
      <style>{CARD_CSS}</style>
    </article>
  )
}

const CARD_CSS = `
  .ac { background: var(--paper); border: 0.5px solid var(--line-2); border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; font-size: 13px; color: var(--body); }
  .ac.high { border-left: 3px solid var(--danger); }
  .ac.compact { padding: 12px; margin-bottom: 0; }
  .ac.st-done, .ac.st-skipped, .ac.st-no_action { opacity: .75; }
  .ac-head { display: flex; gap: 8px; align-items: flex-start; }
  .ac-titles { min-width: 0; flex: 1; }
  .ac-title { font-size: 14px; font-weight: 600; color: var(--ink); line-height: 1.35; }
  .ac.compact .ac-title { font-size: 13px; }
  .ac-urgent { color: var(--danger); margin-right: 6px; font-size: 10px; vertical-align: 2px; }
  .ac-source { display: block; max-width: 100%; font: inherit; font-size: 12px; color: var(--subtle); background: none; border: none; padding: 0; margin-top: 2px; cursor: pointer; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ac-source:hover { color: var(--ink); text-decoration: underline; }
  .ac-meta { display: flex; gap: 8px; align-items: center; flex-shrink: 0; }
  .ac-job { font-size: 11px; font-weight: 700; color: var(--teal); background: var(--success-bg-2); border: 0.5px solid #cfe5d8; border-radius: 10px; padding: 1px 8px; text-decoration: none; }
  .ac-when { font-size: 11px; color: var(--faint); }
  .ac-thinking { display: flex; align-items: center; gap: 8px; color: var(--subtle); margin-top: 10px; }
  .ac-spin { width: 12px; height: 12px; border: 2px solid var(--line); border-top-color: var(--gold); border-radius: 50%; animation: ac-spin .8s linear infinite; }
  @keyframes ac-spin { to { transform: rotate(360deg); } }
  .ac-followup { margin: 8px 0 0; font-size: 12px; color: var(--grey-600); background: var(--surface-3); border-radius: 6px; padding: 6px 10px; line-height: 1.5; }
  .ac-followup b { color: var(--ink); font-weight: 600; }
  .ac-summary { margin: 8px 0 0; line-height: 1.5; }
  .ac-watch { margin: 10px 0 0; font-size: 12px; color: var(--grey-600); background: var(--surface-3); border-radius: 6px; padding: 8px 10px; line-height: 1.5; }
  .ac-watch b { color: var(--ink); font-weight: 600; }
  .ac-watch .ac-link { display: block; margin-top: 4px; }
  .ac-place { font-size: 15px; font-weight: 600; color: var(--ink); line-height: 1.3; }
  .ac-jobline { font-size: 12px; color: var(--subtle); margin-top: 2px; }
  .ac-jobline a { color: var(--teal); font-weight: 600; text-decoration: none; }
  .ac-sec { margin: 12px 0 0; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--subtle); }
  .ac-sec + .ac-summary { margin-top: 3px; }
  .ac-task { margin-top: 3px; font-weight: 600; color: var(--ink); line-height: 1.4; }
  .ac-checks { list-style: none; margin: 0 0 4px; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .ac-checks li { display: flex; gap: 8px; align-items: baseline; font-size: 12px; color: var(--body); line-height: 1.4; }
  .ac-check-tag { flex-shrink: 0; font-size: 10px; font-weight: 600; border-radius: 8px; padding: 0 6px; border: 0.5px solid var(--line-strong); }
  .ac-checks .r-confirmed .ac-check-tag { color: var(--success, #3a7d44); border-color: currentColor; }
  .ac-checks .r-assumed .ac-check-tag { color: var(--gold-dark, #8a6d1f); border-color: currentColor; background: var(--warn-bg, transparent); }
  .ac-desk { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .ac-desk li { display: flex; gap: 8px; align-items: baseline; font-size: 13px; color: var(--ink); line-height: 1.4; }
  .ac-desk-tag { flex-shrink: 0; font-size: 10px; font-weight: 600; color: var(--grey-600); border: 0.5px solid var(--line-strong); border-radius: 8px; padding: 0 6px; }
  .ac-desk-text { flex: 1; }
  .ac-why button { font: inherit; font-size: 12px; color: var(--grey-600); background: none; border: none; padding: 0; margin: 6px 14px 0 0; cursor: pointer; text-decoration: underline; }
  .ac-why p { margin: 4px 0 0; font-size: 12px; color: var(--subtle); line-height: 1.5; }
  .ac-steps { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .ac-step { border: 0.5px solid var(--line-faint); border-radius: 8px; padding: 7px 10px; background: var(--surface-3); }
  .ac-step.s-done { background: var(--success-bg-2); }
  .ac-step.s-failed { background: var(--danger-bg); }
  .ac-step-row { display: flex; align-items: center; gap: 8px; }
  .ac-step-tick { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; cursor: pointer; }
  .ac-step-tick input { accent-color: var(--ink); }
  .ac-step-btns { display: flex; gap: 12px; flex-shrink: 0; }
  .ac-step-text { flex: 1; min-width: 0; color: var(--ink); }
  .ac-step-status { font-size: 11px; color: var(--subtle); }
  .ac-link { font: inherit; font-size: 12px; color: var(--info); background: none; border: none; padding: 0; cursor: pointer; }
  .ac-ask { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; }
  .ac-ask textarea { font: inherit; font-size: 13px; line-height: 1.5; padding: 8px 10px; border: 0.5px solid var(--line-strong); border-radius: 6px; background: var(--paper); resize: vertical; }
  .ac-ask textarea:focus { outline: none; border-color: var(--gold); }
  .ac-ask-btns { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ac-ask-note { font-size: 11px; color: var(--faint); }
  .ac-result { font-size: 12px; color: var(--grey-600); margin-top: 4px; white-space: pre-wrap; }
  .ac-error { margin-top: 10px; font-size: 12px; color: var(--danger-dark); background: var(--danger-bg); border-radius: 6px; padding: 6px 10px; }
  .ac-outcome { margin-top: 10px; font-size: 12px; color: var(--subtle); }
  .ac-auto { font-weight: 600; color: var(--grey-600); }
  .ac-since { margin: 8px 0 0; font-size: 12px; color: var(--ink); background: var(--warning-bg); border: 0.5px solid var(--warning-soft); border-radius: 6px; padding: 6px 10px; line-height: 1.5; }
  .ac-since ul { margin: 4px 0 0; padding-left: 18px; }
  .ac-since.ask { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; }
  .ac-foot { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
  .ac-btn { font: inherit; font-size: 13px; color: var(--ink); background: var(--paper); border: 0.5px solid var(--line-strong); border-radius: 16px; padding: 6px 14px; cursor: pointer; }
  .ac-btn.primary { color: var(--cream); background: var(--ink); border-color: var(--ink); font-weight: 600; }
  .ac-btn.ghost { border-color: transparent; color: var(--grey-600); }
  .ac-foot-right { display: flex; flex-wrap: wrap; gap: 2px; margin-left: auto; }
  .ac-btn:disabled { opacity: .55; cursor: default; }
  .ac-skip { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .ac-skip-q { font-size: 12px; color: var(--subtle); }
`
