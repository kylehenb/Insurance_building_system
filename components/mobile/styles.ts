// The phone pages' look (/m, tech spec §29): one hand on an iPhone — 44pt
// touch targets, 16px text in fields so iOS doesn't zoom, the notch and the
// home bar cleared with the safe areas.

export const TAB_BAR_HEIGHT = 56

export const MOBILE_BASE_CSS = `
  html, body { background: var(--surface-3); overscroll-behavior-y: none; }
  .mp { min-height: 100dvh; display: flex; flex-direction: column; font-family: var(--font-dm-sans), 'DM Sans', sans-serif; -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; color: var(--ink); }
  .mp-head { position: sticky; top: 0; z-index: 30; display: flex; align-items: center; gap: 8px; padding: calc(env(safe-area-inset-top) + 10px) 16px 10px; background: var(--ink); color: var(--cream); }
  .mp-head h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.3px; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mp-back { color: var(--cream); text-decoration: none; font-size: 32px; line-height: 1; padding: 0 10px 4px 0; margin-left: -4px; }
  .mp-right { margin-left: auto; display: flex; gap: 10px; align-items: center; }
  .mp-right a { color: var(--cream); opacity: .8; font-size: 13px; text-decoration: none; padding: 8px 0 8px 8px; }
  .mp-main { flex: 1; padding: 12px 12px calc(env(safe-area-inset-bottom) + ${TAB_BAR_HEIGHT + 24}px); }

  .mp-tabs { position: fixed; left: 0; right: 0; bottom: 0; z-index: 40; display: flex; background: var(--paper); border-top: 0.5px solid var(--line); padding-bottom: env(safe-area-inset-bottom); }
  .mp-tabs a { flex: 1; height: ${TAB_BAR_HEIGHT}px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; font-size: 10.5px; font-weight: 600; color: var(--subtle); text-decoration: none; }
  .mp-tabs a.on { color: var(--ink); }
  .mp-tab-icon { position: relative; display: inline-flex; }
  .mp-tab-badge { position: absolute; top: -4px; right: -10px; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: #d93025; color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; box-shadow: 0 0 0 2px var(--paper); }
  .mp-tabs svg { fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }

  /* Building blocks the pages share */
  .mp-card { background: var(--paper); border: 0.5px solid var(--line-faint); border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; }
  .mp-card h2 { margin: 0 0 8px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: var(--subtle); }
  .mp-list { background: var(--paper); border: 0.5px solid var(--line-faint); border-radius: 12px; overflow: hidden; margin-bottom: 12px; }
  .mp-row { display: flex; align-items: center; gap: 10px; padding: 12px 14px; min-height: 52px; border-bottom: 0.5px solid var(--line-faint); color: inherit; text-decoration: none; font-size: 15px; }
  .mp-row:last-child { border-bottom: none; }
  .mp-row-main { flex: 1; min-width: 0; }
  .mp-row-title { font-weight: 600; line-height: 1.3; }
  .mp-row-sub { font-size: 13px; color: var(--subtle); margin-top: 2px; line-height: 1.35; }
  .mp-row-end { text-align: right; font-weight: 700; white-space: nowrap; }
  .mp-row-end small { display: block; font-weight: 500; font-size: 12px; color: var(--subtle); }
  .mp-chev { color: var(--faint); font-size: 20px; }
  .mp-section { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: var(--subtle); margin: 16px 4px 6px; }
  .mp-empty { padding: 40px 16px; text-align: center; color: var(--subtle); font-size: 15px; }
  .mp-err { color: var(--danger); }
  .mp-kv { display: flex; justify-content: space-between; gap: 12px; padding: 7px 0; font-size: 14.5px; border-bottom: 0.5px solid var(--line-faint); }
  .mp-kv:last-child { border-bottom: none; }
  .mp-kv span:first-child { color: var(--subtle); }
  .mp-kv span:last-child { text-align: right; }
  .mp-seg { display: flex; background: var(--paper); border: 0.5px solid var(--line-strong); border-radius: 10px; overflow: hidden; margin-bottom: 12px; }
  .mp-seg a, .mp-seg button { flex: 1; text-align: center; padding: 10px 4px; min-height: 40px; font: inherit; font-size: 13px; color: var(--grey-600); text-decoration: none; background: none; border: none; border-right: 0.5px solid var(--line-faint); }
  .mp-seg a:last-child, .mp-seg button:last-child { border-right: none; }
  .mp-seg .on { background: var(--ink); color: var(--cream); font-weight: 600; }
  .mp-search { display: flex; gap: 8px; margin-bottom: 12px; }
  .mp-search input { flex: 1; min-width: 0; font: inherit; font-size: 16px; padding: 10px 14px; border-radius: 12px; border: 0.5px solid var(--line-strong); background: var(--paper); }
  .mp-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 10px 18px; border-radius: 22px; font: inherit; font-size: 15px; font-weight: 600; border: 0.5px solid var(--line-strong); background: var(--paper); color: var(--ink); text-decoration: none; cursor: pointer; }
  .mp-btn.primary { background: var(--ink); color: var(--cream); border-color: var(--ink); }
  .mp-btn.ok { background: #2d6a4f; color: #fff; border-color: #2d6a4f; }
  .mp-btn.danger { background: #b3261e; color: #fff; border-color: #b3261e; }
  .mp-btn:disabled { opacity: .55; }
  .mp-btns { display: flex; flex-wrap: wrap; gap: 8px; }
  .mp-btns .mp-btn { flex: 1 1 40%; }
  .mp-chip { display: inline-block; font-size: 12px; font-weight: 600; border-radius: 10px; padding: 2px 8px; margin: 2px 4px 2px 0; }
  .mp-chip.block { background: #fdecea; color: #8c1d18; }
  .mp-chip.warn { background: #fff4e0; color: #8a5300; }
  .mp-chip.ok { background: #e6f4ea; color: #1e5631; }
  .mp textarea, .mp input:not([type=checkbox]):not([type=radio]), .mp select { font-size: 16px !important; font-family: inherit; }
  .mp textarea { width: 100%; box-sizing: border-box; min-height: 88px; padding: 10px 12px; border-radius: 12px; border: 0.5px solid var(--line-strong); }
  .mp select { width: 100%; padding: 10px 12px; border-radius: 12px; border: 0.5px solid var(--line-strong); background: var(--paper); }
  .mp-note { font-size: 13px; color: var(--subtle); margin: 6px 4px; }
  .mp-toast { position: fixed; left: 12px; right: 12px; bottom: calc(env(safe-area-inset-bottom) + ${TAB_BAR_HEIGHT + 12}px); z-index: 80; background: var(--ink); color: var(--cream); font-size: 15px; padding: 12px 16px; border-radius: 12px; box-shadow: 0 6px 24px rgba(0,0,0,.25); }
  .mp-toast.err { background: var(--danger-dark); color: #fff; }
`
