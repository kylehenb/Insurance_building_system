import { type NextRequest, NextResponse, userAgent } from "next/server";
import { createServerClient } from "@supabase/ssr";
import type { Database } from "@/lib/supabase/database.types";
import { CRON_ROUTES } from "@/lib/cron-routes";
import { phonePage } from "@/lib/mobile/routes";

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
    // The offline voice test: no jobs, no accounts, nothing sent or saved to
    // IRC, and it has to open with no signal (tech spec §31)
    pathname === "/voice-test" ||
    pathname.startsWith("/voice-test/") ||
    pathname === "/voice-test-sw.js" ||
    // The guided inspection's page is the same for everyone and holds nothing
    // private, so the phone can keep a copy. A job's details come from
    // /api/guided, which needs a sign-in (tech spec §32)
    pathname === "/guided" ||
    pathname.startsWith("/guided/") ||
    // The live AI trial, practice job only: checks its own passcode
    pathname === "/api/guided/live" ||
    pathname === "/guided-sw.js" ||
    pathname === "/guided.webmanifest" ||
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

  // Phones (tech spec §29). "?desktop=1" chooses the full site and
  // "?mobile=1" the phone pages; the choice is kept in a cookie, so links
  // inside the full site stay there until "Phone view" is chosen.
  const params = request.nextUrl.searchParams;
  const isPhone = userAgent(request).device.type === "mobile";
  const choice = params.get("desktop") === "1" ? "desktop" : params.get("mobile") === "1" ? "mobile" : null;
  const prefersDesktop = choice ? choice === "desktop" : request.cookies.get(VIEW_COOKIE)?.value === "desktop";
  if (choice) {
    supabaseResponse.cookies.set(VIEW_COOKIE, choice, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "lax" });
  }

  const phoneUrl = user && isPhone && !prefersDesktop ? phonePage(pathname, params) : null;
  if (phoneUrl) {
    const redirectResponse = NextResponse.redirect(new URL(phoneUrl, request.url));
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      redirectResponse.cookies.set(cookie);
    });
    return redirectResponse;
  }

  return supabaseResponse;
}

const VIEW_COOKIE = "irc_view";

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
