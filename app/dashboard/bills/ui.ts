// Shared look for the Bills to pay and Bank details screens.

export function fmtMoney(v: number | null | undefined): string {
  if (v == null || Number.isNaN(Number(v))) return '—'
  return new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(Number(v))
}

export function fmtDate(s: string | null | undefined): string {
  if (!s) return '—'
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s)
  return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: /^\d{4}-\d{2}-\d{2}$/.test(s) ? undefined : 'Australia/Perth' })
}

export const billStyles = `
  .bl-page { padding: 32px 36px 48px; font-family: 'DM Sans', sans-serif; }
  .bl-header { display: flex; align-items: baseline; gap: 14px; margin-bottom: 18px; flex-wrap: wrap; }
  .bl-title { font-size: 22px; font-weight: 700; color: var(--ink); letter-spacing: -0.3px; }
  .bl-sub { font-size: 13px; color: var(--subtle); }
  .bl-btn { font-size: 12.5px; font-weight: 600; color: var(--paper); background: var(--body); border: 1px solid var(--body); border-radius: 6px; padding: 7px 14px; cursor: pointer; white-space: nowrap; font-family: inherit; text-decoration: none; display: inline-block; }
  .bl-btn:hover:not(:disabled) { background: var(--ink-brown); }
  .bl-btn:disabled { opacity: 0.5; cursor: default; }
  .bl-btn-ghost { background: transparent; color: var(--body); border-color: var(--line); }
  .bl-btn-ghost:hover:not(:disabled) { background: var(--surface-3); }
  .bl-btn-danger { background: #b3261e; border-color: #b3261e; }
  .bl-btn-danger:hover:not(:disabled) { background: #8c1d18; }
  .bl-btn-ok { background: #2d6a4f; border-color: #2d6a4f; }
  .bl-btn-ok:hover:not(:disabled) { background: #1f4d39; }
  .bl-totals { display: flex; gap: 10px; margin-bottom: 18px; flex-wrap: wrap; }
  .bl-total { background: var(--paper); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; min-width: 150px; display: flex; flex-direction: column; gap: 2px; }
  .bl-total span { font-size: 11px; color: var(--subtle); font-weight: 600; }
  .bl-total strong { font-size: 18px; color: var(--ink); }
  .bl-total-warn strong { color: #b45309; }
  .bl-total-bad strong { color: #b3261e; }
  .bl-tabs { display: flex; align-items: center; gap: 6px; margin-bottom: 14px; flex-wrap: wrap; }
  .bl-tab { font-size: 12px; padding: 5px 14px; border-radius: 20px; cursor: pointer; font-family: inherit; font-weight: 500; border: 1px solid var(--line); background: transparent; color: var(--subtle); display: inline-flex; gap: 6px; align-items: center; }
  .bl-tab.active { background: var(--body); color: var(--paper); border-color: var(--body); }
  .bl-count { font-size: 10.5px; font-weight: 700; background: var(--tan); color: var(--ink); border-radius: 10px; padding: 0 6px; }
  .bl-table-wrap { background: var(--paper); border: 1px solid var(--line); border-radius: 8px; overflow: auto; }
  .bl-table { width: 100%; border-collapse: collapse; }
  .bl-table th { font-size: 11px; font-weight: 600; color: var(--subtle); text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--line); background: var(--surface-4); white-space: nowrap; }
  .bl-table td { font-size: 13px; color: var(--body); padding: 10px 12px; border-bottom: 1px solid var(--line-faint); vertical-align: top; }
  .bl-table tbody tr:hover td { background: var(--surface-3); cursor: pointer; }
  .bl-table tr.bl-held td { opacity: 0.6; }
  .bl-r { text-align: right !important; }
  .bl-strong { font-weight: 600; color: var(--ink); }
  .bl-muted { font-size: 12px; color: var(--subtle); }
  .bl-clip { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bl-mono { font-family: 'DM Mono', monospace; font-size: 12px; color: var(--tan); }
  .bl-bad { color: #b3261e; font-weight: 600; }
  .bl-warn { color: #b45309; font-weight: 600; }
  .bl-ok { font-size: 12px; color: #2d6a4f; }
  .bl-err { color: #b3261e; }
  .bl-empty { padding: 48px 24px; text-align: center; font-size: 13px; color: var(--subtle); }
  .bl-chips { display: inline-flex; gap: 4px; flex-wrap: wrap; }
  .bl-chip { font-size: 11px; padding: 2px 7px; border-radius: 4px; white-space: nowrap; }
  .bl-chip-block { background: #fce8e6; color: #b3261e; }
  .bl-chip-warn { background: #fff4e0; color: #b45309; }
  .bl-chip-info { background: var(--surface-3); color: var(--subtle); }

  .bp-scrim { position: fixed; inset: 0; background: rgba(20, 16, 12, 0.35); z-index: 80; }
  .bp { position: fixed; top: 0; right: 0; bottom: 0; width: min(1240px, 96vw); background: var(--paper); z-index: 81; display: flex; box-shadow: -10px 0 30px rgba(0,0,0,0.15); font-family: 'DM Sans', sans-serif; }
  .bp-pdf { flex: 1 1 52%; background: var(--surface-4); border-right: 1px solid var(--line); display: flex; flex-direction: column; min-width: 0; }
  .bp-pdf iframe, .bp-pdf img { flex: 1; width: 100%; border: none; object-fit: contain; background: #fff; }
  .bp-side { flex: 1 1 48%; overflow-y: auto; padding: 20px 22px 40px; min-width: 380px; }
  .bp-top { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 12px; }
  .bp-h { font-size: 18px; font-weight: 700; color: var(--ink); }
  .bp-x { margin-left: auto; background: none; border: none; font-size: 22px; cursor: pointer; color: var(--subtle); line-height: 1; }
  .bp-sec { border-top: 1px solid var(--line-faint); padding: 14px 0; }
  .bp-sec h4 { font-size: 11px; letter-spacing: 1px; text-transform: uppercase; color: var(--subtle); margin: 0 0 8px; font-weight: 700; }
  .bp-flag { font-size: 13px; padding: 8px 10px; border-radius: 6px; margin-bottom: 6px; line-height: 1.4; }
  .bp-flag-block { background: #fce8e6; color: #8c1d18; }
  .bp-flag-warn { background: #fff4e0; color: #7a4a06; }
  .bp-flag-info { background: var(--surface-3); color: var(--body); }
  .bp-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }
  .bp-field { display: flex; flex-direction: column; gap: 3px; }
  .bp-field label { font-size: 11px; color: var(--subtle); font-weight: 600; }
  .bp-field input, .bp-field select, .bp-field textarea, .bp-in { font-size: 13px; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--paper); color: var(--body); font-family: inherit; width: 100%; box-sizing: border-box; }
  .bp-field input.changed { border-color: var(--tan); background: #fffaf0; }
  .bp-kv { display: flex; justify-content: space-between; font-size: 13px; padding: 3px 0; gap: 10px; }
  .bp-kv span:first-child { color: var(--subtle); }
  .bp-quote { border-left: 3px solid var(--tan); padding: 6px 10px; margin: 6px 0; background: var(--surface-3); font-size: 13px; border-radius: 0 6px 6px 0; }
  .bp-quote small { display: block; color: var(--subtle); font-size: 11px; margin-top: 4px; }
  .bp-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .bp-box { border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin-top: 10px; background: var(--surface-4); }
  .bp-check { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; margin: 6px 0; }
  .bp-status { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 4px; background: var(--surface-3); color: var(--body); text-transform: uppercase; letter-spacing: 0.5px; }
  .bp-status-approved { background: #eaf4ef; color: #2d6a4f; }
  .bp-status-rejected { background: #fce8e6; color: #b3261e; }
  .bp-status-needs_matching { background: #fff4e0; color: #b45309; }
`
