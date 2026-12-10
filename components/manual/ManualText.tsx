import { Fragment, type ReactNode } from 'react'

// A manual page's text as the office reads it (tech spec §27). The writer
// uses a little markdown — headings, numbered steps, bullets, **bold** — and
// this shows just that, as plain React (no HTML from the text is ever used).

function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4
      ? <strong key={i} className="font-semibold">{part.slice(2, -2)}</strong>
      : <Fragment key={i}>{part}</Fragment>)
}

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; items: { text: string; indent: boolean }[] }
  | { kind: 'para'; text: string }

export function parseManualText(text: string): Block[] {
  const blocks: Block[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length) blocks.push({ kind: 'para', text: para.join(' ') })
    para = []
  }
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    const heading = line.match(/^(#{1,4})\s+(.*)$/)
    const item = line.match(/^(\s*)([-*•]|\d+[.)])\s+(.*)$/)
    if (!line.trim()) { flush(); continue }
    if (heading) {
      flush()
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] })
    } else if (item) {
      flush()
      const ordered = /\d/.test(item[2])
      const last = blocks[blocks.length - 1]
      const entry = { text: item[3], indent: item[1].length >= 2 }
      if (last?.kind === 'list' && (last.ordered === ordered || entry.indent)) last.items.push(entry)
      else blocks.push({ kind: 'list', ordered, items: [entry] })
    } else {
      para.push(line.trim())
    }
  }
  flush()
  return blocks
}

export function ManualText({ text }: { text: string }) {
  return (
    <div className="space-y-3 text-sm text-ink leading-relaxed">
      {parseManualText(text).map((b, i) => {
        if (b.kind === 'heading') {
          return <div key={i} className={b.level <= 2 ? 'text-base font-semibold pt-2' : 'text-sm font-semibold pt-1'}>{inline(b.text)}</div>
        }
        if (b.kind === 'list') {
          const Tag = b.ordered ? 'ol' : 'ul'
          return (
            <Tag key={i} className={`${b.ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1`}>
              {b.items.map((it, j) => <li key={j} className={it.indent ? 'ml-5' : ''}>{inline(it.text)}</li>)}
            </Tag>
          )
        }
        return <p key={i}>{inline(b.text)}</p>
      })}
    </div>
  )
}
