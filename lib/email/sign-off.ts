// Every email from the office mailbox gets the company signature added
// automatically (Settings → Email Templates → Signature). So the text an AI
// writes — or a body given to send_email — must never end with its own
// sign-off ("Kind regards, IRC"): the email would carry two. This takes a
// trailing sign-off off a plain-text body. Client-safe.

/** A line that closes an email: "Kind regards,", "Cheers", "Thanks," … */
const CLOSING = /^(kind(est)? regards|warm(est)? regards|best regards|regards|many thanks|thanks( again| so much)?|thank you( again)?|cheers|sincerely|yours sincerely|yours faithfully|yours truly|best wishes|all the best|best|talk soon|speak soon)\s*[,.!]*\s*$/i

/** Lines that only ever sit in a sign-off: the company, a name, a phone or email line */
const SIGNATURE_LINE = /^(insurance repair co(mpany)?|irc( master)?( team| office)?|the (irc )?team|the office|[a-z][a-z'.-]+( [a-z][a-z'.-]+){0,3}|(ph|phone|mob|mobile|m|p|e|email|w|web)\s*[:.]?.*|[\d\s()+-]{8,}|\S+@\S+\.\S+|(https?:\/\/|www\.)\S+)$/i

/** How many lines after the closing can still be its name, company and contact lines */
const MAX_TAIL = 6
const MAX_TAIL_LINE = 60

/**
 * The body without a sign-off at its end. Only a closing line followed by
 * nothing but short name / company / contact lines is taken off, so a
 * sentence like "Thanks for your patience." stays. A lone "Thanks!" ending
 * the text is kept too — it reads as part of the message.
 */
export function stripSignOff(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  let end = lines.length
  while (end > 0 && !lines[end - 1].trim()) end--
  if (!end) return body

  for (let i = end - 1; i >= Math.max(0, end - 1 - MAX_TAIL); i--) {
    const line = lines[i].trim()
    if (!line) continue
    if (CLOSING.test(line)) {
      const tail = lines.slice(i + 1, end).map(l => l.trim()).filter(Boolean)
      const bare = /^(thanks|thank you|cheers)/i.test(line) && !/,\s*$/.test(line)
      // "Thanks!" or "Cheers." on its own as the last line is the message talking, not a sign-off
      if (!tail.length && bare) return body
      if (!tail.every(l => l.length <= MAX_TAIL_LINE && SIGNATURE_LINE.test(l))) return body
      return lines.slice(0, i).join('\n').replace(/\s+$/, '')
    }
    // Still in what could be the name and contact lines: keep looking up for the closing
    if (line.length > MAX_TAIL_LINE || !SIGNATURE_LINE.test(line)) return body
  }
  return body
}
