import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import type { Database } from '@/lib/supabase/database.types'
import { isApprovedItem } from '@/lib/quotes/approved'
import { SowPrintButton } from './SowPrintButton'

type Quote = Database['public']['Tables']['quotes']['Row']
type ScopeItem = Database['public']['Tables']['scope_items']['Row']
type Job = Database['public']['Tables']['jobs']['Row']
type Tenant = Database['public']['Tables']['tenants']['Row']

export default async function SowPrintPage({
  params,
}: {
  params: Promise<{ quoteId: string }>
}) {
  const { quoteId } = await params

  const supabase = await createClient()

  // Check authentication
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) {
    redirect('/login')
  }

  // Get user's tenant_id
  const { data: userData, error: userError } = await supabase
    .from('users')
    .select('tenant_id')
    .eq('id', user.id)
    .single()

  if (userError || !userData) {
    redirect('/login')
  }

  const tenantId = userData.tenant_id

  // Fetch quote
  const { data: quote, error: quoteError } = await supabase
    .from('quotes')
    .select('*')
    .eq('id', quoteId)
    .eq('tenant_id', tenantId)
    .single()

  if (quoteError || !quote) {
    return <div>Quote not found</div>
  }

  // Fetch scope items
  const { data: scopeItems, error: itemsError } = await supabase
    .from('scope_items')
    .select('*')
    .eq('quote_id', quoteId)
    .eq('tenant_id', tenantId)
    .order('sort_order', { ascending: true })

  if (itemsError) {
    return <div>Error fetching scope items</div>
  }

  // Fetch job details
  const { data: job, error: jobError } = await supabase
    .from('jobs')
    .select('*')
    .eq('id', quote.job_id)
    .eq('tenant_id', tenantId)
    .single()

  if (jobError || !job) {
    return <div>Job not found</div>
  }

  // Fetch tenant details
  const { data: tenant, error: tenantError } = await supabase
    .from('tenants')
    .select('*')
    .eq('id', tenantId)
    .single()

  if (tenantError || !tenant) {
    return <div>Tenant not found</div>
  }

  const formatDate = (date: string | null) => {
    if (!date) return ''
    return new Date(date).toLocaleDateString('en-AU', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    })
  }

  const fmt = (v: number | null | undefined) => {
    if (v == null) return '$0.00'
    return new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(v)
  }

  const items = (scopeItems || []).filter(i => isApprovedItem(quote, i)).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))

  // Group items by room
  const groupedByRoom = items.reduce((acc, item) => {
    const room = item.room || 'Unassigned'
    if (!acc[room]) {
      acc[room] = []
    }
    acc[room].push(item)
    return acc
  }, {} as Record<string, ScopeItem[]>)

  // Sort rooms based on room_order from quote if available
  const sortedRooms = (() => {
    const roomNames = Object.keys(groupedByRoom)
    if (quote.room_order && quote.room_order.length > 0) {
      const orderMap = new Map(quote.room_order.map((r, i) => [r, i]))
      return roomNames.sort((a, b) => {
        const aIdx = orderMap.get(a) ?? 999
        const bIdx = orderMap.get(b) ?? 999
        return aIdx - bIdx
      })
    }
    // No room_order saved — preserve the order rooms first appear in the
    // items (already sorted by sort_order), matching the quote editor's
    // own fallback. Do NOT alphabetize; that silently overrides the
    // editor's room order for any quote that hasn't been manually reordered.
    return roomNames
  })()

  const excessValue = job.excess != null && job.excess !== 0 ? fmt(job.excess) : 'N/A'
  const docDateDisplay = formatDate(new Date().toISOString())

  return (
    <div className="min-h-screen bg-surface print:bg-white">
      {/* Document container */}
      <div className="max-w-4xl mx-auto bg-white shadow-lg min-h-screen print:shadow-none print:min-h-0">
        <SowPrintButton jobNumber={job.job_number} />

        {/* Header - 3-column grid */}
        <div style={{ display: 'flex', alignItems: 'stretch', backgroundColor: 'white' }}>
          {/* Column 1: Logo (148px fixed) */}
          <div style={{ width: '148px', minWidth: '148px', padding: '14px 8px 14px 20px', borderRight: '1px solid var(--line)' }}>
            <img src="/logo-alt.png" alt="IRC Logo" style={{ width: '100%', height: 'auto', display: 'block', marginBottom: '5px' }} />
            <div style={{ fontSize: '6.5px', letterSpacing: '1.8px', textTransform: 'uppercase', color: 'var(--subtle)', fontWeight: '700', whiteSpace: 'nowrap' }}>INSURANCE REPAIR CO</div>
          </div>

          {/* Column 2: SOW details (flex: 1) */}
          <div style={{ flex: 1, padding: '14px 10px', borderRight: '1px solid var(--line)' }}>
            <div style={{ fontSize: '11.5px', letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '7px' }}>SOW DETAILS</div>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '11px', color: 'var(--subtle)' }}>SOW Reference: </span>
                <span style={{ fontSize: '14px', fontWeight: '600', color: 'var(--ink)' }}>{quote.quote_ref}-SOW</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span style={{ fontSize: '11px', color: 'var(--subtle)' }}>Authorised for: </span>
                <span style={{ fontSize: '14px', fontWeight: '600', color: 'var(--ink)' }}>{job.insured_name || '—'}</span>
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', fontSize: '12px', marginTop: '6px' }}>
              {[
                { label: 'Doc Date', value: docDateDisplay },
                { label: 'Quote Ref', value: quote.quote_ref },
              ].filter(f => f.value).map((field, i, arr) => (
                <span key={field.label} style={{ paddingRight: '8px', marginRight: '8px', borderRight: i < arr.length - 1 ? '1px solid var(--line)' : 'none' }}>
                  <span style={{ color: 'var(--faint-2)' }}>{field.label}: </span>
                  <span style={{ color: 'var(--body)' }}>{field.value || '—'}</span>
                </span>
              ))}
            </div>
            <div style={{ fontSize: '11.5px', letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginTop: '12px', marginBottom: '7px' }}>JOB DETAILS</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', fontSize: '12px' }}>
              {[
                { label: 'Insurer', value: job.insurer },
                { label: 'Property Address', value: job.property_address },
                { label: 'Insured', value: job.insured_name },
                { label: 'Claim #', value: job.claim_number },
                { label: 'Job #', value: job.job_number },
              ].filter(f => f.value).map((field, i, arr) => (
                <span key={field.label} style={{ paddingRight: '8px', marginRight: '8px', borderRight: i < arr.length - 1 ? '1px solid var(--line)' : 'none' }}>
                  <span style={{ color: 'var(--faint-2)' }}>{field.label}: </span>
                  <span style={{ color: 'var(--body)' }}>{field.value || '—'}</span>
                </span>
              ))}
            </div>
          </div>

          {/* Column 3: Tenant contact (184px fixed) */}
          <div style={{ width: '184px', minWidth: '184px', padding: '14px 26px 14px 10px' }}>
            <div style={{ fontSize: '9.5px', letterSpacing: '1.3px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '7px' }}>INSURANCE REPAIR CO</div>
            <div style={{ fontSize: '10px', color: 'var(--body)', marginBottom: '3px' }}>{tenant.address || '—'}</div>
            <div style={{ fontSize: '10px', color: 'var(--body)', marginBottom: '3px' }}>{tenant.contact_email || '—'}</div>
            <div style={{ fontSize: '10px', color: 'var(--body)' }}>{tenant.contact_phone || '—'}</div>
          </div>
        </div>

        {/* Form band */}
        <div style={{ borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)', padding: '12px 20px', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', marginBottom: '14px' }}>
          <span style={{ fontSize: '28px', fontWeight: '700', color: 'var(--subtle)', textTransform: 'uppercase', letterSpacing: '2px', whiteSpace: 'nowrap' }}>SCOPE OF WORKS</span>
        </div>

        {/* Body */}
        <div style={{ padding: '14px 20px 0' }}>

          {/* 1. Agreement section */}
          <div style={{ marginBottom: '14px' }}>
            <div style={{ fontSize: '11.5px', letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '6px' }}>
              AGREEMENT
            </div>
            <p style={{ fontSize: '11px', color: 'var(--body)', lineHeight: '1.7', marginBottom: '12px' }}>
              Insurance Repair Co Pty Ltd (ACN 686 067 881, Builder Licence BC105884, hereinafter referred to as{' '}
              <span style={{ fontWeight: '600', color: 'var(--ink)' }}>&quot;IRC&quot;</span>
              {' '}agrees to carry out the repair works described below at the property listed above. These works have been approved by your insurer in relation to the claim referenced above. This document constitutes your authority for works to proceed and must be signed prior to commencement.
            </p>
          </div>

          {/* 2. Key details box */}
          <div style={{ background: 'var(--surface)', borderRadius: '6px', padding: '10px 14px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '14px' }}>
            {/* Left cell */}
            <div>
              <div style={{ fontSize: '9px', letterSpacing: '1.2px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '2px' }}>
                WORKS COMMENCEMENT &amp; ESTIMATED DURATION
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: '600' }}>Subject to scheduling</div>
            </div>
            {/* Right cell */}
            <div>
              <div style={{ fontSize: '9px', letterSpacing: '1.2px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '2px' }}>
                EXCESS PAYABLE TO IRC
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: '600' }}>{excessValue}</div>
            </div>
          </div>

          {/* 3. Scope of works table */}
          <div style={{ marginBottom: '0' }}>
            <div style={{ fontSize: '11.5px', letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '6px' }}>
              APPROVED SCOPE OF WORKS
            </div>

            {/* Table header */}
            <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
              <thead>
                <tr style={{ background: 'var(--surface-4)', borderBottom: '1px solid var(--line-3)' }}>
                  <th style={{ width: '28px', textAlign: 'center', padding: '6px 4px', fontSize: '8px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--faint-2)' }}>#</th>
                  <th style={{ textAlign: 'left', padding: '6px 8px', fontSize: '8px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--faint-2)' }}>Description of works</th>
                  <th style={{ width: '44px', textAlign: 'center', padding: '6px 4px', fontSize: '8px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--faint-2)' }}>Qty</th>
                  <th style={{ width: '44px', textAlign: 'center', padding: '6px 4px', fontSize: '8px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--faint-2)' }}>Unit</th>
                  <th style={{ width: '80px', textAlign: 'left', padding: '6px 8px', fontSize: '8px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px', color: 'var(--faint-2)' }}>Trade</th>
                </tr>
              </thead>
            </table>

            {/* Rooms and items */}
            {(() => {
              let globalCounter = 0
              return sortedRooms.map((room) => {
                const roomItems = groupedByRoom[room]
                const itemWithDimensions = roomItems.find(
                  item => item.room_length != null || item.room_width != null || item.room_height != null
                )
                const roomLength = itemWithDimensions?.room_length
                const roomWidth = itemWithDimensions?.room_width
                const roomHeight = itemWithDimensions?.room_height
                const hasDimensions = roomLength != null || roomWidth != null || roomHeight != null
                const roomSizeStr = hasDimensions
                  ? `${roomLength != null ? roomLength : '—'} × ${roomWidth != null ? roomWidth : '—'} × ${roomHeight != null ? roomHeight : '—'} m`
                  : ''

                return (
                  <div key={room} style={{ marginBottom: '8px' }}>
                    {/* Room header */}
                    <div style={{ padding: '4px 12px', borderBottom: '1px solid var(--line)', backgroundColor: 'var(--surface)' }}>
                      <span style={{ fontWeight: '700', color: 'var(--body)', fontSize: '12px', textTransform: 'uppercase', fontFamily: 'var(--font-dm-sans)' }}>
                        {room}
                      </span>
                      {hasDimensions && (
                        <span style={{ fontSize: '12px', color: 'var(--subtle)', fontFamily: 'var(--font-dm-mono)', marginLeft: '8px' }}>{roomSizeStr}</span>
                      )}
                    </div>

                    <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
                      <tbody>
                        {roomItems.map((item) => {
                          globalCounter++
                          return (
                            <tr key={item.id} style={{ borderBottom: '1px solid var(--line-faint)' }}>
                              <td style={{ width: '28px', padding: '6px 4px', textAlign: 'center', fontFamily: 'var(--font-dm-mono)', fontSize: '10px', color: 'var(--body)' }}>{globalCounter}</td>
                              <td style={{ padding: '6px 8px', fontSize: '10px', color: 'var(--body)', lineHeight: '1.5' }}>{item.item_description || '-'}</td>
                              <td style={{ width: '44px', padding: '6px 4px', textAlign: 'center', fontSize: '10px', color: 'var(--body)' }}>{item.qty || '-'}</td>
                              <td style={{ width: '44px', padding: '6px 4px', textAlign: 'center', fontSize: '10px', color: 'var(--body)' }}>{item.unit || '-'}</td>
                              <td style={{ width: '80px', padding: '6px 8px', fontSize: '10px', color: 'var(--body)' }}>{item.trade || '-'}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )
              })
            })()}
          </div>

          {/* 4. Conditions of works */}
          <div style={{ marginTop: '14px', marginBottom: '14px' }}>
            <div style={{ fontSize: '11.5px', letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '6px' }}>
              CONDITIONS OF WORKS
            </div>
            <div style={{ background: 'var(--surface)', borderRadius: '6px', padding: '12px 14px' }}>
              {[
                'Works will be carried out by tradespeople engaged by IRC. All works are covered by a workmanship warranty from date of completion as stipulated by general consumer laws and the Building Services (Complaint Resolution and Administration) Act.',
                'The scope above reflects works approved by your insurer. Any additional works identified on site will be referred back to your insurer for approval before proceeding.',
                'Access to the property must be provided at agreed times. To avoid rescheduling delays, please ensure access can be obtained at those agreed times.',
                'Your policy excess (if applicable) is payable directly to IRC and must be paid before trades can be allocated and before works can begin. IRC will issue a tax invoice for this amount.',
                'Matching of existing materials (tiles, paint, flooring) is not guaranteed. IRC will make every reasonable effort to match existing finishes.',
              ].map((text, idx) => (
                <div key={idx} style={{ display: 'flex', gap: '8px', fontSize: '10px', color: 'var(--body)', lineHeight: '1.65', marginBottom: idx < 4 ? '6px' : '0' }}>
                  <span style={{ color: 'var(--faint-2)', fontFamily: 'var(--font-dm-mono)', flexShrink: 0 }}>{idx + 1}.</span>
                  <span>{text}</span>
                </div>
              ))}
            </div>
          </div>

          {/* 5. Declaration */}
          <div style={{ border: '1px solid var(--line)', borderRadius: '6px', borderLeft: '3px solid var(--tan)', padding: '10px 14px', marginBottom: '14px' }}>
            <p style={{ fontSize: '10px', color: '#6a6460', lineHeight: '1.7', margin: 0 }}>
              By signing below, the owner/occupant confirms they have read and understood the scope of works and conditions above, authorise IRC to proceed with the approved works, and acknowledge that they have had the opportunity to seek independent advice prior to signing.
            </p>
          </div>

          {/* 6. Signing section */}
          <div style={{ marginBottom: '6px' }}>
            <div style={{ fontSize: '11.5px', letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '10px' }}>
              AUTHORISATION &amp; SIGNATURES
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '20px' }}>
              {/* LEFT — Owner/Insured */}
              <div style={{ border: '1px solid var(--line)', borderRadius: '6px', padding: '12px 14px' }}>
                <div style={{ fontSize: '9px', letterSpacing: '1.2px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '3px' }}>
                  OWNER / INSURED
                </div>
                <div style={{ fontSize: '11px', color: '#6a6460', marginBottom: '12px' }}>{job.insured_name || '—'}</div>

                {/* Signature box */}
                <div style={{ borderBottom: '1px solid var(--tan)', height: '52px', marginBottom: '10px', position: 'relative' }}>
                  <span style={{ fontSize: '8px', color: 'var(--faint-2)', position: 'absolute', bottom: '4px', left: '0' }}>Signature</span>
                </div>

                {/* Sub-row */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <div style={{ borderBottom: '1px solid var(--line)', paddingBottom: '14px' }}>
                    <div style={{ fontSize: '8px', color: 'var(--faint-2)' }}>Full name (print)</div>
                  </div>
                  <div style={{ borderBottom: '1px solid var(--line)', paddingBottom: '14px' }}>
                    <div style={{ fontSize: '8px', color: 'var(--faint-2)' }}>Date</div>
                  </div>
                </div>
              </div>

              {/* RIGHT — Builder */}
              <div style={{ border: '1px solid var(--line)', borderRadius: '6px', padding: '12px 14px' }}>
                <div style={{ fontSize: '9px', letterSpacing: '1.2px', textTransform: 'uppercase', color: 'var(--faint-2)', fontWeight: '700', marginBottom: '3px' }}>
                  BUILDER — INSURANCE REPAIR CO PTY LTD
                </div>
                <div style={{ fontSize: '11px', color: '#6a6460', marginBottom: '12px' }}>ACN 686 067 881 · Builder Licence BC105884</div>

                {/* Signature box */}
                <div style={{ borderBottom: '1px solid var(--line)', height: '52px', marginBottom: '10px', position: 'relative' }}>
                  <span style={{ fontSize: '8px', color: 'var(--faint-2)', position: 'absolute', bottom: '4px', left: '0' }}>Signature</span>
                  <span style={{ fontSize: '8px', color: 'var(--tan)', fontStyle: 'italic', position: 'absolute', top: '0', left: '0' }}>
                    Signed on behalf of IRC — authorised signatory
                  </span>
                  {/* TODO: Add /signature.png once the file is created */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src="/signature.png"
                    alt="Kyle Bindon signature"
                    style={{ position: 'absolute', top: '4px', left: '60px', height: '36px', opacity: 0.85 }}
                  />
                </div>

                {/* Sub-row */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <div style={{ borderBottom: '1px solid var(--line-faint)', paddingBottom: '14px' }}>
                    <div style={{ fontSize: '8px', color: 'var(--faint-2)', marginBottom: '2px' }}>Full name (print)</div>
                    <div style={{ fontSize: '9px', color: 'var(--body)' }}>Kyle Bindon</div>
                  </div>
                  <div style={{ borderBottom: '1px solid var(--line-faint)', paddingBottom: '14px' }}>
                    <div style={{ fontSize: '8px', color: 'var(--faint-2)', marginBottom: '2px' }}>Date</div>
                    <div style={{ fontSize: '9px', color: 'var(--body)' }}>{docDateDisplay}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

        </div>{/* end body */}
      </div>{/* end document container */}

      {/* Footer */}
      <div style={{ background: 'var(--ink)', padding: '9px 16px', display: 'flex', alignItems: 'center', gap: '10px' }}>
        {tenant.logo_storage_path ? (
          <img 
            src={`${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/tenant-assets/${tenant.logo_storage_path}`} 
            alt="Tenant Logo" 
            style={{ width: '26px', height: '26px', objectFit: 'contain', flexShrink: 0 }} 
          />
        ) : (
          <div style={{ width: '26px', height: '26px', border: '1.5px solid var(--tan)', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, fontSize: '9px', fontWeight: '800', color: 'var(--tan)', fontStyle: 'italic' }}>IRC.</div>
        )}
        <div>
          <div style={{ fontSize: '7.5px', fontWeight: '700', letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--surface)' }}>{tenant.trading_name || tenant.name || 'INSURANCE REPAIR CO PTY LTD'}</div>
          <div style={{ fontSize: '10px', color: 'var(--tan)' }}>Building &amp; Restoration</div>
        </div>
        <div style={{ width: '1px', height: '22px', background: 'var(--tan)', margin: '0 4px', flexShrink: 0 }}></div>
        <span style={{ fontSize: '12px', color: 'var(--tan)' }}>{(tenant.trading_name || tenant.name || 'INSURANCE REPAIR CO PTY LTD').toUpperCase()} • ABN {tenant.abn || '—'} • BUILDERS LIC. {tenant.building_licence_number || '—'}</span>
        <div style={{ flex: 1 }}></div>
      </div>
    </div>
  )
}
