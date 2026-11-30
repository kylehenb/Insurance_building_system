import type { Database } from '@/lib/supabase/database.types'
import { groupScopeItemsAcrossQuotes, combinedQuoteRefLabel } from './scope-grouping'
import { fieldMarkerHtml } from '@/lib/pdf/field-markers'

type Quote = Database['public']['Tables']['quotes']['Row']
type ScopeItem = Database['public']['Tables']['scope_items']['Row']
type Job = Database['public']['Tables']['jobs']['Row']
type Tenant = Database['public']['Tables']['tenants']['Row']

/**
 * Optional settings for rendering to PDF (lib/documents/scope-of-works-pdf.ts).
 * Without them the output is unchanged.
 */
export interface SowRenderOptions {
  /** Header logo. Default '/logo-alt.png' (a data: URI when rendering to PDF) */
  logoSrc?: string
  /** Footer tenant logo. Default: the tenant's public tenant-assets URL */
  footerLogoSrc?: string | null
  /** IRC authorised signatory's signature image, shown in the builder block */
  contractorSignatureSrc?: string | null
  /** Add invisible e-signing field markers (lib/pdf/field-markers.ts) to the owner's blanks */
  signingMarkers?: boolean
}

// Wording shared with the e-signing reading view (lib/signing/documents),
// so the phone view and the PDF say the same thing.
export const SOW_AGREEMENT =
  'Insurance Repair Co Pty Ltd (ACN 686 067 881, Builder Licence BC105884, hereinafter referred to as "IRC") '
  + 'agrees to carry out the repair works described below at the property listed above. These works have been '
  + 'approved by your insurer in relation to the claim referenced above. This document constitutes your authority '
  + 'for works to proceed and must be signed prior to commencement.'

export const SOW_CONDITIONS = [
    'Works will be carried out by tradespeople engaged by IRC. All works are covered by a workmanship warranty from date of completion as stipulated by general consumer laws and the Building Services (Complaint Resolution and Administration) Act.',
    'The scope above reflects works approved by your insurer. Any additional works identified on site will be referred back to your insurer for approval before proceeding.',
    'Access to the property must be provided at agreed times. To avoid rescheduling delays, please ensure access can be obtained at those agreed times.',
    'Your policy excess (if applicable) is payable directly to IRC and must be paid before trades can be allocated and before works can begin. IRC will issue a tax invoice for this amount.',
    'Matching of existing materials (tiles, paint, flooring) is not guaranteed. IRC will make every reasonable effort to match existing finishes.',

]

export const SOW_DECLARATION =
  'By signing below, the owner/occupant confirms they have read and understood the scope of works and conditions '
  + 'above, authorise IRC to proceed with the approved works, and acknowledge that they have had the opportunity '
  + 'to seek independent advice prior to signing.'

/** Field marker names used when signingMarkers is on. */
export const SOW_MARKERS = {
  ownerSignature: 'sow_owner_signature',
  ownerName: 'sow_owner_name',
  ownerDate: 'sow_owner_date',
} as const

export function generateSowHtml(params: {
  quotes: Quote[]
  job: Job
  scopeItems: ScopeItem[]
  tenant: Tenant & {
    building_licence_number?: string | null
  }
  render?: SowRenderOptions
}): string {
  const { quotes, job, scopeItems, tenant, render = {} } = params
  const logoSrc = render.logoSrc ?? '/logo-alt.png'
  const footerLogoSrc = render.footerLogoSrc !== undefined
    ? render.footerLogoSrc
    : tenant.logo_storage_path
      ? `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/tenant-assets/${tenant.logo_storage_path}`
      : null
  const marker = (name: string) => (render.signingMarkers ? fieldMarkerHtml(name) : '')
  const isMultiQuote = quotes.length > 1
  const sowReference = isMultiQuote ? `${job.job_number}-SOW` : `${quotes[0].quote_ref}-SOW`
  const quoteRefLabel = combinedQuoteRefLabel(quotes)

  const formatDate = (date: string | null) => {
    if (!date) return ''
    // Perth date, not the server's (Vercel runs in UTC: before 8am Perth
    // that would be yesterday)
    return new Date(date).toLocaleDateString('en-AU', {
      day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Australia/Perth',
    })
  }

  const fmt = (v: number | null | undefined) => {
    if (v == null) return '$0.00'
    return new Intl.NumberFormat('en-AU', {
      style: 'currency', currency: 'AUD',
    }).format(v)
  }

  const excessValue = job.excess != null && job.excess !== 0 ? fmt(job.excess) : 'N/A'
  const docDateDisplay = formatDate(new Date().toISOString())

  // Group and sort items — identical logic to page.tsx
  const { groupedByRoom, sortedRooms, quoteRefById } = groupScopeItemsAcrossQuotes(quotes, scopeItems)

  // Build scope rows HTML
  let globalCounter = 0
  const scopeRowsHtml = sortedRooms.map(room => {
    const roomItems = groupedByRoom[room]
    const itemWithDimensions = roomItems.find(
      item => item.room_length != null || item.room_width != null || item.room_height != null
    )
    const roomLength = itemWithDimensions?.room_length
    const roomWidth = itemWithDimensions?.room_width
    const roomHeight = itemWithDimensions?.room_height
    const hasDimensions = roomLength != null || roomWidth != null || roomHeight != null
    const roomSizeStr = hasDimensions
      ? `${roomLength ?? '—'} × ${roomWidth ?? '—'} × ${roomHeight ?? '—'} m`
      : ''

    const roomHeaderHtml = `
    <tr>
      <td colspan="${isMultiQuote ? 6 : 5}" style="padding:4px 12px;background:#f5f2ee;
        border-bottom:1px solid #e0dbd4;border-top:6px solid white;">
        <span style="font-weight:700;color:#3a3530;font-size:12px;
          text-transform:uppercase;">${room}</span>
        ${hasDimensions ? `<span style="font-size:12px;color:#9e998f;
          font-family:monospace;margin-left:8px;">${roomSizeStr}</span>` : ''}
      </td>
    </tr>`

    const rowsHtml = roomItems.map(item => {
      globalCounter++
      return `
      <tr style="border-bottom:1px solid #f0ece6;">
        <td style="width:28px;padding:6px 4px;text-align:center;
          font-family:monospace;font-size:10px;color:#3a3530;">${globalCounter}</td>
        <td style="padding:6px 8px;font-size:10px;color:#3a3530;
          line-height:1.5;">${item.item_description || '-'}</td>
        <td style="width:44px;padding:6px 4px;text-align:center;
          font-size:10px;color:#3a3530;">${item.qty ?? '-'}</td>
        <td style="width:44px;padding:6px 4px;text-align:center;
          font-size:10px;color:#3a3530;">${item.unit || '-'}</td>
        <td style="width:80px;padding:6px 8px;font-size:10px;
          color:#3a3530;">${item.trade || '-'}</td>
        ${isMultiQuote ? `<td style="width:70px;padding:6px 8px;font-size:10px;
          color:#9e998f;font-family:monospace;">${quoteRefById.get(item.quote_id) || '-'}</td>` : ''}
      </tr>`
    }).join('')

    return roomHeaderHtml + rowsHtml
  }).join('')

  const conditions = SOW_CONDITIONS

  const conditionsHtml = conditions.map((text, idx) => `
  <div style="display:flex;gap:8px;font-size:10px;color:#3a3530;line-height:1.65;
    margin-bottom:${idx < 4 ? '6px' : '0'};">
    <span style="color:#b0a89e;font-family:monospace;flex-shrink:0;">${idx + 1}.</span>
    <span>${text}</span>
  </div>`).join('')

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Arial, Helvetica, sans-serif; background: white; }
  table { border-collapse: collapse; width: 100%; table-layout: fixed; }
</style>
</head>
<body>
<div style="max-width:860px;margin:0 auto;background:white;">

  <!-- HEADER -->
  <div style="display:flex;align-items:stretch;background:white;">
    <div style="width:148px;min-width:148px;padding:14px 8px 14px 20px;
      border-right:1px solid #e0dbd4;">
      <img src="${logoSrc}" alt="IRC Logo" style="width:100%;height:auto;display:block;margin-bottom:5px;" />
      <div style="font-size:6.5px;letter-spacing:1.8px;text-transform:uppercase;
        color:#9e998f;font-weight:700;white-space:nowrap;">INSURANCE REPAIR CO</div>
    </div>
    <div style="flex:1;padding:14px 10px;border-right:1px solid #e0dbd4;">
      <div style="font-size:11.5px;letter-spacing:1.5px;text-transform:uppercase;
        color:#b0a89e;font-weight:700;margin-bottom:7px;">SOW DETAILS</div>
      <div style="display:flex;gap:12px;align-items:center;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="font-size:11px;color:#9e998f;">SOW Reference: </span>
          <span style="font-size:14px;font-weight:600;color:#1a1a1a;">
            ${sowReference}</span>
        </div>
        <div style="display:flex;align-items:center;gap:4px;">
          <span style="font-size:11px;color:#9e998f;">Authorised for: </span>
          <span style="font-size:14px;font-weight:600;color:#1a1a1a;">
            ${job.insured_name || '—'}</span>
        </div>
      </div>
      <div style="display:flex;flex-wrap:wrap;font-size:12px;margin-top:6px;">
        ${[
          { label: 'Doc Date', value: docDateDisplay },
          { label: isMultiQuote ? 'Quote Refs' : 'Quote Ref', value: quoteRefLabel },
        ].filter(f => f.value).map((field, i, arr) => `
          <span style="padding-right:8px;margin-right:8px;
            border-right:${i < arr.length - 1 ? '1px solid #e0dbd4' : 'none'};">
            <span style="color:#b0a89e;">${field.label}: </span>
            <span style="color:#3a3530;">${field.value || '—'}</span>
          </span>`).join('')}
      </div>
      <div style="font-size:11.5px;letter-spacing:1.5px;text-transform:uppercase;
        color:#b0a89e;font-weight:700;margin-top:12px;margin-bottom:7px;">JOB DETAILS</div>
      <div style="display:flex;flex-wrap:wrap;font-size:12px;">
        ${[
          { label: 'Insurer', value: job.insurer },
          { label: 'Property Address', value: job.property_address },
          { label: 'Insured', value: job.insured_name },
          { label: 'Claim #', value: job.claim_number },
          { label: 'Job #', value: job.job_number },
        ].filter(f => f.value).map((field, i, arr) => `
          <span style="padding-right:8px;margin-right:8px;
            border-right:${i < arr.length - 1 ? '1px solid #e0dbd4' : 'none'};">
            <span style="color:#b0a89e;">${field.label}: </span>
            <span style="color:#3a3530;">${field.value || '—'}</span>
          </span>`).join('')}
      </div>
    </div>
    <div style="width:184px;min-width:184px;padding:14px 26px 14px 10px;">
      <div style="font-size:9.5px;letter-spacing:1.3px;text-transform:uppercase;
        color:#b0a89e;font-weight:700;margin-bottom:7px;">INSURANCE REPAIR CO</div>
      <div style="font-size:10px;color:#3a3530;margin-bottom:3px;">${tenant.address || '—'}</div>
      <div style="font-size:10px;color:#3a3530;margin-bottom:3px;">${tenant.contact_email || '—'}</div>
      <div style="font-size:10px;color:#3a3530;">${tenant.contact_phone || '—'}</div>
    </div>
  </div>

  <!-- FORM BAND -->
  <div style="border-top:1px solid #e0dbd4;border-bottom:1px solid #e0dbd4;
    padding:12px 20px;display:flex;align-items:center;justify-content:center;position:relative;margin-bottom:14px;">
    <span style="font-size:28px;font-weight:700;color:#9e998f;text-transform:uppercase;
      letter-spacing:2px;white-space:nowrap;">SCOPE OF WORKS</span>
  </div>

  <!-- BODY -->
  <div style="padding:14px 20px 0;">

    <!-- Agreement -->
    <div style="margin-bottom:14px;">
      <div style="font-size:11.5px;letter-spacing:1.5px;text-transform:uppercase;
        color:#b0a89e;font-weight:700;margin-bottom:6px;">AGREEMENT</div>
      <p style="font-size:11px;color:#3a3530;line-height:1.7;margin-bottom:12px;">
        Insurance Repair Co Pty Ltd (ACN 686 067 881, Builder Licence BC105884,
        hereinafter referred to as <strong style="font-weight:600;color:#1a1a1a;">
        &quot;IRC&quot;</strong>) agrees to carry out the repair works described
        below at the property listed above. These works have been approved by your
        insurer in relation to the claim referenced above. This document constitutes
        your authority for works to proceed and must be signed prior to commencement.
      </p>
    </div>

    <!-- Key Details -->
    <div style="background:#f5f2ee;border-radius:6px;padding:10px 14px;
      display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
      <div>
        <div style="font-size:9px;letter-spacing:1.2px;text-transform:uppercase;
          color:#b0a89e;font-weight:700;margin-bottom:2px;">
          WORKS COMMENCEMENT &amp; ESTIMATED DURATION</div>
        <div style="font-size:12px;color:#1a1a1a;font-weight:600;">
          Subject to scheduling</div>
      </div>
      <div>
        <div style="font-size:9px;letter-spacing:1.2px;text-transform:uppercase;
          color:#b0a89e;font-weight:700;margin-bottom:2px;">EXCESS PAYABLE TO IRC</div>
        <div style="font-size:12px;color:#1a1a1a;font-weight:600;">${excessValue}</div>
      </div>
    </div>

    <!-- Scope Table -->
    <div style="margin-bottom:0;">
      <div style="font-size:11.5px;letter-spacing:1.5px;text-transform:uppercase;
        color:#b0a89e;font-weight:700;margin-bottom:6px;">APPROVED SCOPE OF WORKS</div>
      <table>
        <thead>
          <tr style="background:#fafaf8;border-bottom:1px solid #e8e4e0;">
            <th style="width:28px;text-align:center;padding:6px 4px;font-size:8px;
              font-weight:600;text-transform:uppercase;letter-spacing:1px;
              color:#b0a89e;">#</th>
            <th style="text-align:left;padding:6px 8px;font-size:8px;font-weight:600;
              text-transform:uppercase;letter-spacing:1px;color:#b0a89e;">
              Description of works</th>
            <th style="width:44px;text-align:center;padding:6px 4px;font-size:8px;
              font-weight:600;text-transform:uppercase;letter-spacing:1px;
              color:#b0a89e;">Qty</th>
            <th style="width:44px;text-align:center;padding:6px 4px;font-size:8px;
              font-weight:600;text-transform:uppercase;letter-spacing:1px;
              color:#b0a89e;">Unit</th>
            <th style="width:80px;text-align:left;padding:6px 8px;font-size:8px;
              font-weight:600;text-transform:uppercase;letter-spacing:1px;
              color:#b0a89e;">Trade</th>
            ${isMultiQuote ? `<th style="width:70px;text-align:left;padding:6px 8px;font-size:8px;
              font-weight:600;text-transform:uppercase;letter-spacing:1px;
              color:#b0a89e;">Quote</th>` : ''}
          </tr>
        </thead>
        <tbody>
          ${scopeRowsHtml}
        </tbody>
      </table>
    </div>

    <!-- Conditions -->
    <div style="margin-top:14px;margin-bottom:14px;">
      <div style="font-size:11.5px;letter-spacing:1.5px;text-transform:uppercase;
        color:#b0a89e;font-weight:700;margin-bottom:6px;">CONDITIONS OF WORKS</div>
      <div style="background:#f5f2ee;border-radius:6px;padding:12px 14px;">
        ${conditionsHtml}
      </div>
    </div>

    <!-- Declaration -->
    <div style="border:1px solid #e0dbd4;border-radius:6px;border-left:3px solid #c8b89a;
      padding:10px 14px;margin-bottom:14px;">
      <p style="font-size:10px;color:#6a6460;line-height:1.7;margin:0;">
        ${SOW_DECLARATION}
      </p>
    </div>

    <!-- Signing (kept on one page so a signature is never split from its name and date) -->
    <div style="margin-bottom:6px;break-inside:avoid;page-break-inside:avoid;">
      <div style="font-size:11.5px;letter-spacing:1.5px;text-transform:uppercase;
        color:#b0a89e;font-weight:700;margin-bottom:10px;">
        AUTHORISATION &amp; SIGNATURES</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;
        margin-bottom:20px;">

        <!-- Owner block -->
        <div style="border:1px solid #e0dbd4;border-radius:6px;padding:12px 14px;">
          <div style="font-size:9px;letter-spacing:1.2px;text-transform:uppercase;
            color:#b0a89e;font-weight:700;margin-bottom:3px;">OWNER / INSURED</div>
          <div style="font-size:11px;color:#6a6460;margin-bottom:12px;">
            ${job.insured_name || '—'}</div>
          <div
            data-submitter="Owner / Insured"
            data-field-type="signature"
            data-field-name="Signature"
            data-field-required="true"
            style="border-bottom:1px solid #c8b89a;height:52px;margin-bottom:10px;
              position:relative;">
            <span style="font-size:8px;color:#b0a89e;position:absolute;
              bottom:4px;left:0;">Signature</span>
            ${marker(SOW_MARKERS.ownerSignature)}
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div
              data-submitter="Owner / Insured"
              data-field-type="text"
              data-field-name="Full name"
              data-field-required="true"
              style="border-bottom:1px solid #e0dbd4;padding-bottom:14px;position:relative;">
              <span style="font-size:8px;color:#b0a89e;display:block;">
                Full name (print)</span>
              ${render.signingMarkers ? `<div style="position:absolute;left:0;right:0;bottom:1px;height:13px;">${marker(SOW_MARKERS.ownerName)}</div>` : ''}
            </div>
            <div
              data-submitter="Owner / Insured"
              data-field-type="date"
              data-field-name="Date"
              data-field-required="true"
              style="border-bottom:1px solid #e0dbd4;padding-bottom:14px;position:relative;">
              <span style="font-size:8px;color:#b0a89e;display:block;">Date</span>
              ${render.signingMarkers ? `<div style="position:absolute;left:0;right:0;bottom:1px;height:13px;">${marker(SOW_MARKERS.ownerDate)}</div>` : ''}
            </div>
          </div>
        </div>

        <!-- IRC block -->
        <div style="border:1px solid #e0dbd4;border-radius:6px;padding:12px 14px;">
          <div style="font-size:9px;letter-spacing:1.2px;text-transform:uppercase;
            color:#b0a89e;font-weight:700;margin-bottom:3px;">
            BUILDER — INSURANCE REPAIR CO PTY LTD</div>
          <div style="font-size:11px;color:#6a6460;margin-bottom:12px;">
            ACN 686 067 881 · Builder Licence BC105884</div>
          <div style="border-bottom:1px solid #e0dbd4;height:52px;margin-bottom:10px;
            position:relative;">
            <span style="font-size:8px;color:#b0a89e;position:absolute;
              bottom:4px;left:0;">Signature</span>
            <span style="font-size:8px;color:#c8b89a;font-style:italic;
              position:absolute;top:0;left:0;">
              Signed on behalf of IRC — authorised signatory</span>
            ${render.contractorSignatureSrc ? `<img src="${render.contractorSignatureSrc}" alt="Kyle Bindon signature"
              style="position:absolute;left:0;bottom:14px;height:28px;opacity:0.85;" />` : ''}
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div style="border-bottom:1px solid #f0ece6;padding-bottom:14px;">
              <div style="font-size:8px;color:#b0a89e;margin-bottom:2px;">
                Full name (print)</div>
              <div style="font-size:9px;color:#3a3530;">Kyle Bindon</div>
            </div>
            <div style="border-bottom:1px solid #f0ece6;padding-bottom:14px;">
              <div style="font-size:8px;color:#b0a89e;margin-bottom:2px;">Date</div>
              <div style="font-size:9px;color:#3a3530;">${docDateDisplay}</div>
            </div>
          </div>
        </div>

      </div>
    </div>
  </div>

  <!-- FOOTER -->
  <div style="background:#1a1a1a;padding:9px 16px;display:flex;align-items:center;
    gap:10px;">
    ${footerLogoSrc ? `
    <img src="${footerLogoSrc}"
      alt="Tenant Logo" style="width:26px;height:26px;object-fit:contain;flex-shrink:0;" />
    ` : `
    <div style="width:26px;height:26px;border:1.5px solid #c8b89a;border-radius:50%;
      display:flex;align-items:center;justify-content:center;flex-shrink:0;
      font-size:9px;font-weight:800;color:#c8b89a;font-style:italic;">IRC.</div>
    `}
    <div>
      <div style="font-size:7.5px;font-weight:700;letter-spacing:1.5px;
        text-transform:uppercase;color:#f5f2ee;">${tenant.trading_name || tenant.name || 'INSURANCE REPAIR CO PTY LTD'}</div>
      <div style="font-size:10px;color:#c8b89a;">Building &amp; Restoration</div>
    </div>
    <div style="width:1px;height:22px;background:#c8b89a;margin:0 4px;
      flex-shrink:0;"></div>
    <span style="font-size:12px;color:#c8b89a;">${(tenant.trading_name || tenant.name || 'INSURANCE REPAIR CO PTY LTD').toUpperCase()} • ABN ${tenant.abn || '—'} • BUILDERS LIC. ${tenant.building_licence_number || '—'}</span>
    <div style="flex:1;"></div>
  </div>

</div>
</body>
</html>`
}
