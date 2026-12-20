// What a person can see and change on an action card step, read from its
// tool's input schema: the step's details as a form (lib/actions/steps.ts,
// components/actions/StepPanel.tsx), and which of them a change may set when
// the step runs (lib/actions/confirm.ts). Pure — safe for client code.

export type StepFieldType = 'text' | 'textarea' | 'select' | 'number' | 'checkbox' | 'list'

export type StepField = {
  key: string
  label: string
  type: StepFieldType
  options?: string[]
  hint?: string
  value: string | number | boolean | null
}

type Schema = { type?: string; enum?: unknown[]; description?: string; items?: { type?: string }; properties?: Record<string, Schema> }

/** Never changed by hand: which conversation or message, and the tools' own "are you sure" switches */
const FIXED = new Set(['conversation_id', 'message_id', 'draft_only', 'draft_id', 'send_anyway', 'resend'])
/** Record ids (work_order_id, quote_ids…) — the preview shows what they are */
const ID_KEY = /_ids?$/

const LONG = new Set(['body', 'note', 'special_instructions', 'reason'])

const LABELS: Record<string, string> = {
  to: 'To', cc: 'Cc', bcc: 'Bcc', send_at: 'Send at (Perth time)', job_number: 'Job number', wo_type: 'Work type',
  include_photos: 'Attach the photos PDF', excess_building: 'Excess (building)', insured_email: 'Insured email',
  insured_phone: 'Insured phone', insured_name: 'Insured name', move_job_to_awaiting_stage: 'Move the job to Awaiting sign-off',
}

const label = (key: string) => LABELS[key] ?? key.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())

function fieldType(prop: Schema): StepFieldType | null {
  if (prop.type === 'string') return prop.enum ? 'select' : 'text'
  if (prop.type === 'number' || prop.type === 'integer') return 'number'
  if (prop.type === 'boolean') return 'checkbox'
  if (prop.type === 'array' && prop.items?.type === 'string') return 'list'
  return null // objects (documents, excess): shown in the preview, set by the AI
}

const properties = (schema: Record<string, unknown>) => (schema.properties ?? {}) as Record<string, Schema>

/** An object made only of text (a report's fields): each one is a field of its own, "fields.cause_of_damage" */
const isTextGroup = (prop: Schema | undefined) =>
  prop?.type === 'object' && !!prop.properties && Object.values(prop.properties).length > 0 && Object.values(prop.properties).every(p => p.type === 'string' && !p.enum)

/** Short text in a group (dates, names, numbers) is a line; the rest is a box */
const SHORT_SUB = /date|time|name|number|address|type|template/

/** A field's schema, including one inside a text group ("fields.conclusion") */
function propFor(props: Record<string, Schema>, key: string): Schema | undefined {
  const [top, sub] = key.split('.', 2)
  return sub === undefined ? props[top] : isTextGroup(props[top]) ? props[top].properties![sub] : undefined
}

/**
 * The step's details a person may change, as a form. A text group shows only
 * the parts the step sets (a report step's fields it writes), unless every
 * part is asked for (allGroups, for what a change may set).
 */
export function stepFields(schema: Record<string, unknown>, args: Record<string, unknown>, { allGroups = false }: { allGroups?: boolean } = {}): StepField[] {
  const fields: StepField[] = []
  for (const [key, prop] of Object.entries(properties(schema))) {
    if (FIXED.has(key) || ID_KEY.test(key)) continue
    if (isTextGroup(prop)) {
      const given = args[key] && typeof args[key] === 'object' ? args[key] as Record<string, unknown> : {}
      for (const [sub, p] of Object.entries(prop.properties!)) {
        if (!allGroups && typeof given[sub] !== 'string') continue
        fields.push({
          key: `${key}.${sub}`,
          label: p.description ?? label(sub),
          type: SHORT_SUB.test(sub) ? 'text' : 'textarea',
          value: typeof given[sub] === 'string' ? given[sub] as string : null,
        })
      }
      continue
    }
    let type = fieldType(prop)
    if (!type) continue
    if (type === 'text' && LONG.has(key)) type = 'textarea'
    const v = args[key]
    fields.push({
      key,
      label: label(key),
      type,
      ...(prop.enum ? { options: prop.enum.map(String) } : {}),
      ...(prop.description ? { hint: prop.description } : {}),
      value: Array.isArray(v) ? v.map(String).join(', ') : typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : null,
    })
  }
  return fields
}

/** Names of the arguments a change may set */
export function editableKeys(schema: Record<string, unknown>): string[] {
  return stepFields(schema, {}, { allGroups: true }).map(f => f.key)
}

/**
 * Keeps only the changes a person may make, as the tool expects them
 * (numbers, yes/no, lists). An empty value clears the argument (null), so
 * the tool uses its default.
 */
export function cleanEdits(schema: Record<string, unknown>, edits: Record<string, unknown> | undefined): Record<string, unknown> {
  const props = properties(schema)
  const out: Record<string, unknown> = {}
  for (const key of editableKeys(schema)) {
    if (!edits || !(key in edits)) continue
    const v = edits[key]
    const type = fieldType(propFor(props, key) ?? {})
    if (v === null || v === '' || v === undefined) { out[key] = null; continue }
    if (type === 'number') {
      const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''))
      if (Number.isFinite(n)) out[key] = n
    } else if (type === 'checkbox') {
      out[key] = v === true || v === 'true'
    } else if (type === 'list') {
      out[key] = (Array.isArray(v) ? v.map(String) : String(v).split(',')).map(s => s.trim()).filter(Boolean)
    } else if (typeof v === 'string') {
      out[key] = v
    }
  }
  return out
}

/** The step's arguments with those changes made (cleared ones taken out) */
export function applyEdits(args: Record<string, unknown>, cleaned: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...args }
  for (const [k, v] of Object.entries(cleaned)) {
    const [top, sub] = k.split('.', 2)
    if (sub === undefined) {
      if (v === null) delete next[top]
      else next[top] = v
      continue
    }
    // A part of a text group (a report field): set or cleared within it
    const group = { ...(next[top] && typeof next[top] === 'object' ? next[top] as Record<string, unknown> : {}) }
    if (v === null) delete group[sub]
    else group[sub] = v
    if (Object.keys(group).length) next[top] = group
    else delete next[top]
  }
  return next
}
