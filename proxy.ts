import { type NextRequest, NextResponse, userAgent } from "next/server";
import { createServerClient } from "@supabase/ssr";
import type { Database } from "@/lib/supabase/database.types";
import { CRON_ROUTES } from "@/lib/cron-routes";

export async function proxy(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => {
            request.cookies.set(name, value);
          });
          supabaseResponse = NextResponse.next({
            request: {
              headers: request.headers,
            },
          });
          cookiesToSet.forEach(({ name, value, options }) => {
            supabaseResponse.cookies.set(name, value, options);
          });
        },
      },
    }
  );

  // Verifies the session token (locally with asymmetric JWT signing keys,
  // otherwise via the Auth server) and refreshes the cookies if it expired.
  const { data: claimsData } = await supabase.auth.getClaims();
  const user = claimsData?.claims?.sub ? claimsData.claims : null;

  const { pathname } = request.nextUrl;

  // Public routes that don't require authentication
  const isPublicRoute =
    pathname === "/login" ||
    pathname === "/auth/callback" ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/api/webhooks/") ||
    pathname.startsWith("/api/gmail/") ||
    // Vercel crons (vercel.json) outside /api/gmail/: no session, each checks
    // the CRON_SECRET bearer itself
    CRON_ROUTES.has(pathname) ||
    // Claude voice connector: authorised by its own key header (lib/mcp/auth.ts)
    pathname === "/api/mcp" ||
    // E-signing: homeowners sign by link, with no account. These routes look
    // up the link token themselves and expose only that one document.
    pathname.startsWith("/sign/") ||
    pathname.startsWith("/api/sign/") ||
    // Document preview links from the voice connector: a signed, day-long
    // token for one document (lib/documents/preview.ts)
    pathname.startsWith("/api/preview/") ||
    // The phone app's service worker and manifest: fetched by the browser
    // itself (no redirect allowed); they hold nothing private
    pathname === "/phone-sw.js" ||
    pathname === "/phone.webmanifest";

  // Redirect unauthenticated users to login
  if (!user && !isPublicRoute) {
    const loginUrl = new URL("/login", request.url);
    return NextResponse.redirect(loginUrl);
  }

  // Redirect authenticated users away from login
  if (user && pathname === "/login") {
    const dashboardUrl = new URL("/dashboard", request.url);
    return NextResponse.redirect(dashboardUrl);
  }

  // Phones opening an order link (e.g. from a notification email) get the
  // mobile review page. "?desktop=1" lets the user opt back into the full view.
  const openOrderId = request.nextUrl.searchParams.get("open");
  if (
    user &&
    pathname === "/dashboard/insurer-orders" &&
    openOrderId &&
    request.nextUrl.searchParams.get("desktop") !== "1" &&
    userAgent(request).device.type === "mobile"
  ) {
    const mobileUrl = new URL(
      `/m/insurer-orders/${encodeURIComponent(openOrderId)}`,
      request.url
    );
    const redirectResponse = NextResponse.redirect(mobileUrl);
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      redirectResponse.cookies.set(cookie);
    });
    return redirectResponse;
  }

  // Phones opening the dashboard home (the action cards) get the phone
  // version of the cards. Any query string, "?desktop=1" included, keeps
  // the full view (a conversation link, a folder).
  if (
    user &&
    pathname === "/dashboard" &&
    !request.nextUrl.search &&
    userAgent(request).device.type === "mobile"
  ) {
    const redirectResponse = NextResponse.redirect(new URL("/m/actions", request.url));
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      redirectResponse.cookies.set(cookie);
    });
    return redirectResponse;
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
