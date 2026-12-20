import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ActionCardView, splitJobText } from '../ActionCardView'
import type { CardWithContext } from '@/lib/actions/cards'

// A job's card (tech spec §26) reads as the job: where, what's going on, what needs doing —
// with the office's own to-dos it has taken in shown inside it

const base = {
  tenant_id: 't1', job_id: 'j1', source_ref: 'j1:job', trigger_ref: null, priority: 50, category: 'other', starred_by: null, outcome: null,
  error_log: null, attempts: 1, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-18T00:00:00Z', due_at: null, ai_steps: null, situation: null,
  checked_at: null, reasoning: null, conversation: null, follow_up_for: null, changed_since: [],
  job: { id: 'j1', job_number: 'IRC1013', insured_name: 'Ian Dalby', property_address: '12 Massey Turn, Mundaring WA 6073' },
}
export const jobCard = {
  ...base, id: 'c1', source: 'plan', status: 'pending', follow_up: null, title: 'Send the completion check to the insured',
  description: 'Cabinets went in on 7 Dec and the plumber signed off on 10 Dec. Only the completion check is left.\n\nYours to do:\n- Finish the completion report',
  steps: [{ id: 's1', tool: 'send_email', kind: 'email', summary: 'Email Ian the completion check', args: {} }],
} as unknown as CardWithContext
export const todo = {
  ...base, id: 't1', source: 'followup', status: 'pending', title: 'Call insured about the splashback', description: null, steps: [],
  follow_up: { kind: 'todo', note: 'Call insured about the splashback', in_job_card: true, todo: { mode: 'remind' } },
} as unknown as CardWithContext

describe('the job\'s card', () => {
  it('splits what\'s going on from the owner\'s own work', () => {
    expect(splitJobText(jobCard.description)).toEqual({ brief: 'Cabinets went in on 7 Dec and the plumber signed off on 10 Dec. Only the completion check is left.', checks: [], desk: ['Finish the completion report'] })
    expect(splitJobText('Just a brief')).toEqual({ brief: 'Just a brief', checks: [], desk: [] })
    expect(splitJobText(null)).toEqual({ brief: '', checks: [], desk: [] })
  })

  it('leads with the address, then what\'s going on, then what needs doing with the steps, desk work and to-dos', () => {
    const html = renderToStaticMarkup(<ActionCardView card={jobCard} todos={[todo]} onChanged={() => {}} />)
    const at = (s: string) => html.indexOf(s)
    expect(at('12 Massey Turn, Mundaring WA 6073')).toBeGreaterThan(-1)
    expect(html).toContain('IRC1013</a> · Ian Dalby')
    expect(at('What&#x27;s going on')).toBeGreaterThan(at('12 Massey Turn'))
    expect(at('What needs doing')).toBeGreaterThan(at('Only the completion check is left.'))
    expect(at('Send the completion check to the insured')).toBeGreaterThan(at('What needs doing'))
    expect(at('Email Ian the completion check')).toBeGreaterThan(at('Send the completion check'))
    expect(html).toContain('Finish the completion report')
    expect(html).toContain('Your to-do')
    expect(html).toContain('Call insured about the splashback')
    expect(html).not.toContain('Yours to do:')
  })

  it('shows what IRC checked itself — confirmed or assumed — before what needs doing', () => {
    const description = 'Trufix moved the install to Fri.\n\nIRC checked:\n- [confirmed] Homeowner knows Friday — Trufix\'s email Thu 3 Dec\n- [assumed] Painter can follow on Mon — no reply yet; asked in step 2\n\nYours to do:\n- Be on site for the handover'
    expect(splitJobText(description)).toEqual({
      brief: 'Trufix moved the install to Fri.',
      checks: [
        { result: 'confirmed', text: 'Homeowner knows Friday — Trufix\'s email Thu 3 Dec' },
        { result: 'assumed', text: 'Painter can follow on Mon — no reply yet; asked in step 2' },
      ],
      desk: ['Be on site for the handover'],
    })
    const html = renderToStaticMarkup(<ActionCardView card={{ ...jobCard, description } as CardWithContext} onChanged={() => {}} />)
    expect(html).toContain('What IRC checked')
    expect(html).toContain('✓ Confirmed')
    expect(html).toContain('? Assumed')
    expect(html.indexOf('What IRC checked')).toBeLessThan(html.indexOf('What needs doing'))
    expect(html).not.toContain('IRC checked:')
  })

  it('leaves other cards as they were', () => {
    const html = renderToStaticMarkup(<ActionCardView card={{ ...jobCard, source: 'email', source_ref: 'th1' } as CardWithContext} onChanged={() => {}} />)
    expect(html).not.toContain('What needs doing')
    expect(html).toContain('ac-job')
  })

  it('shows only what\'s going on while IRC is watching, with a way to see its guess', () => {
    const watched = { ...jobCard, watching: true, stage: 'watch', situation: { type: 'works_complete', line: 'Works done; completion check not sent yet' } } as unknown as CardWithContext
    const html = renderToStaticMarkup(<ActionCardView card={watched} todos={[todo]} onChanged={() => {}} />)
    expect(html).toContain('Works done; completion check not sent yet')
    expect(html).toContain('IRC is learning this kind of job from you.')
    expect(html).toContain('Show what IRC would do')
    expect(html).not.toContain('Email Ian the completion check')
    expect(html).not.toContain('What needs doing')
    expect(html).not.toContain('Finish the completion report')
    expect(html).not.toContain('Do this step')
    // The office's own to-dos still show
    expect(html).toContain('Call insured about the splashback')
  })
})

