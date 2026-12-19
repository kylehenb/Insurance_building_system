// Which phone page (/m, tech spec §29) a full-site page opens as on a phone.
// Used by proxy.ts; pure, so it's tested and safe anywhere.

/**
 * The phone page for a full-site page, or null to stay. Pages with a query
 * string (a conversation, a folder, a tab) stay on the full site, except the
 * links that name one order or bill.
 */
export function phonePage(pathname: string, params: URLSearchParams): string | null {
  // An order link (e.g. from a notification email) → the order's review page
  const openOrder = params.get("open");
  if (pathname === "/dashboard/insurer-orders" && openOrder) return `/m/insurer-orders/${encodeURIComponent(openOrder)}`;
  if (pathname === "/dashboard/bills" && openOrder) return `/m/bills/${encodeURIComponent(openOrder)}`;
  if ([...params.keys()].length) return null;
  if (pathname === "/dashboard") return "/m/actions";
  if (pathname === "/dashboard/jobs") return "/m/jobs";
  const job = /^\/dashboard\/jobs\/([0-9a-f-]{36})$/i.exec(pathname);
  if (job) return `/m/jobs/${job[1]}`;
  if (pathname === "/dashboard/bills") return "/m/bills";
  if (pathname === "/dashboard/bills/runs") return "/m/bills/runs";
  const run = /^\/dashboard\/bills\/runs\/([0-9a-f-]{36})$/i.exec(pathname);
  if (run) return `/m/bills/runs/${run[1]}`;
  if (pathname === "/dashboard/bills/auto") return "/m/bills/auto";
  if (pathname === "/dashboard/bills/statements") return "/m/bills/statements";
  if (pathname === "/dashboard/calendar") return "/m/schedule";
  return null;
}
