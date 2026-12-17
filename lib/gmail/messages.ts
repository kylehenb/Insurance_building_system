import { getGmailClient } from './client'
import { gmail_v1 } from 'googleapis'
import { senderAuth } from '@/lib/email/sender-auth'

export type GmailMessage = gmail_v1.Schema$Message

export type MessageAttachment = {
  filename: string
  mimeType: string
  data: string  // standard base64 (not base64url); empty string if fetch failed
  size: number
}

export type ExtractedMessage = {
  subject: string
  from: string
  fromEmail: string
  fromName: string
  to: string
  bodyText: string
  bodyHtml: string
  attachments: MessageAttachment[]
  threadId: string
  messageId: string
  /** RFC 822 Message-ID header value, e.g. <CABcd1234@mail.gmail.com> */
  gmailMessageId: string
  receivedAt: string
  /** Gmail's SPF/DKIM/DMARC verdict says the From domain is genuine (lib/email/sender-auth.ts). Absent = not checked = not verified. */
  senderVerified?: boolean
  /** e.g. "dmarc=pass, dkim=pass, spf=pass" */
  senderAuth?: string
}

export async function getFullMessage(messageId: string): Promise<GmailMessage> {
  const gmail = getGmailClient()
  const res = await gmail.users.messages.get({
    userId: 'me',
    id: messageId,
    format: 'full',
  })
  return res.data
}

function decodeBase64(encoded: string): string {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(normalized, 'base64').toString('utf-8')
}

// Gmail uses base64url; Gemini inlineData expects standard base64
function toStandardBase64(base64url: string): string {
  return base64url.replace(/-/g, '+').replace(/_/g, '/')
}

function getHeader(message: GmailMessage, name: string): string {
  const header = message.payload?.headers?.find(
    h => h.name?.toLowerCase() === name.toLowerCase()
  )
  return header?.value ?? ''
}

function parseFromHeader(from: string): { email: string; name: string } {
  const match = from.match(/^(.*?)\s*<([^>]+)>$/)
  if (match) {
    return {
      name: match[1].trim().replace(/^["']|["']$/g, ''),
      email: match[2].trim(),
    }
  }
  const emailOnly = from.trim()
  return { name: '', email: emailOnly }
}

async function extractParts(
  part: gmail_v1.Schema$MessagePart,
  result: { bodyText: string; bodyHtml: string; attachments: MessageAttachment[] },
  messageId: string
): Promise<void> {
  const mimeType = part.mimeType ?? ''

  if (mimeType === 'text/plain' && part.body?.data) {
    result.bodyText += decodeBase64(part.body.data)
    return
  }

  if (mimeType === 'text/html' && part.body?.data) {
    result.bodyHtml += decodeBase64(part.body.data)
    return
  }

  if (part.filename && part.filename.length > 0) {
    let data = ''
    if (part.body?.data) {
      // Inline data present (small attachments embedded directly in the message)
      data = toStandardBase64(part.body.data)
    } else if (part.body?.attachmentId) {
      // Attachment bytes live in a separate resource — fetch them
      try {
        const gmail = getGmailClient()
        const res = await gmail.users.messages.attachments.get({
          userId: 'me',
          messageId,
          id: part.body.attachmentId,
        })
        data = res.data.data ? toStandardBase64(res.data.data) : ''
      } catch (err) {
        console.error(`[messages] failed to fetch attachment "${part.filename}" (messageId=${messageId}):`, err)
      }
    }
    result.attachments.push({
      filename: part.filename,
      mimeType,
      data,
      size: part.body?.size ?? 0,
    })
    return
  }

  if (part.parts) {
    for (const child of part.parts) {
      await extractParts(child, result, messageId)
    }
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export async function extractMessageParts(message: GmailMessage): Promise<ExtractedMessage> {
  const from = getHeader(message, 'From')
  const { email: fromEmail, name: fromName } = parseFromHeader(from)
  const to = getHeader(message, 'To')
  const subject = getHeader(message, 'Subject')
  const gmailMessageId = getHeader(message, 'Message-ID')
  const auth = senderAuth(message.payload?.headers, fromEmail)

  const internalDate = message.internalDate
    ? new Date(parseInt(message.internalDate, 10)).toISOString()
    : new Date().toISOString()

  const parts = { bodyText: '', bodyHtml: '', attachments: [] as MessageAttachment[] }
  const msgId = message.id ?? ''

  if (message.payload) {
    if (message.payload.mimeType === 'text/plain' && message.payload.body?.data) {
      parts.bodyText = decodeBase64(message.payload.body.data)
    } else if (message.payload.mimeType === 'text/html' && message.payload.body?.data) {
      parts.bodyHtml = decodeBase64(message.payload.body.data)
    } else if (message.payload.parts) {
      for (const part of message.payload.parts) {
        await extractParts(part, parts, msgId)
      }
    }
  }

  // Fall back to HTML-stripped text when there is no text/plain part
  const bodyText = parts.bodyText || stripHtml(parts.bodyHtml)

  return {
    subject,
    from,
    fromEmail,
    fromName,
    to,
    bodyText,
    bodyHtml: parts.bodyHtml,
    attachments: parts.attachments,
    threadId: message.threadId ?? '',
    messageId: msgId,
    gmailMessageId,
    receivedAt: internalDate,
    senderVerified: auth.verified,
    senderAuth: auth.summary,
  }
}
