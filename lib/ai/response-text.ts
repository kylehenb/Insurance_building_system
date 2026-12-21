import type Anthropic from '@anthropic-ai/sdk'

/**
 * True when an answer asked for in a fixed JSON form never matched it: the 5.6
 * models end these with their own stop reason, and what's there is cut-off JSON.
 */
export function offSchema(message: { stop_reason: string | null }): boolean {
  return message.stop_reason === 'schema_enforcement_failed'
}

/**
 * The text of a Claude response. Newer models can return thinking blocks before the
 * text, so read by block type rather than content[0]. Throws on a refusal.
 */
export function getResponseText(message: Anthropic.Message): string {
  if (message.stop_reason === 'refusal') {
    throw new Error('The AI model declined to process this request')
  }
  return message.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map(b => b.text)
    .join('')
}
