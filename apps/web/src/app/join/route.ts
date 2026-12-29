import { timingSafeEqual } from "crypto";
import { createServerClient } from "@supabase/ssr";
import { NextResponse } from "next/server";

function safeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function expireExistingSupabaseCookies(request: Request, response: NextResponse): void {
  const cookieHeader = request.headers.get("cookie") || "";
  for (const part of cookieHeader.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (name && name.startsWith("sb-")) {
      response.cookies.set(name, "", { path: "/", maxAge: 0 });
    }
  }
}

/**
 * Zero-sign-in friend share link (`/join?key=<FRIEND_SHARE_TOKEN>`).
 * Fixes Audit Finding C3-A:
 * - Authenticates against an ISOLATED in-memory cookie jar first.
 * - Verifies `profiles.role === 'friend'` BEFORE committing ANY auth cookies to the HTTP response.
 * - Discards all staged cookies on every error/mismatch path (even if upstream signOut fails!).
 */
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const providedKey = (searchParams.get("key") || "").trim();
  const expectedKey = (process.env.FRIEND_SHARE_TOKEN || "").trim();
  const friendEmail = (process.env.FRIEND_PASS_EMAIL || "").trim();
  const friendPassword = (process.env.FRIEND_PASS_PASSWORD || "").trim();
  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();

  if (!providedKey || !expectedKey || !safeMatch(providedKey, expectedKey)) {
    return NextResponse.redirect(`${origin}/login?error=invalid_share_link`);
  }

  if (!friendEmail || !friendPassword || !supabaseUrl || !supabaseAnonKey) {
    return NextResponse.redirect(`${origin}/login?error=share_link_unconfigured`);
  }

  // Isolated in-memory cookie jar — nothing touches NextResponse until role === 'friend' is verified!
  const stagedCookies = new Map<
    string,
    { name: string; value: string; options?: Record<string, unknown> }
  >();

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return Array.from(stagedCookies.values()).map(({ name, value }) => ({ name, value }));
      },
      setAll(
        cookiesToSet: {
          name: string;
          value: string;
          options?: Record<string, unknown>;
        }[]
      ) {
        for (const { name, value, options } of cookiesToSet) {
          stagedCookies.set(name, { name, value, options });
        }
      },
    },
  });

  const { data, error } = await supabase.auth.signInWithPassword({
    email: friendEmail,
    password: friendPassword,
  });

  if (error || !data.user) {
    stagedCookies.clear();
    const failResp = NextResponse.redirect(`${origin}/login?error=share_signin_failed`);
    expireExistingSupabaseCookies(request, failResp);
    return failResp;
  }

  // Strictly verify signed-in shared account has role === 'friend' BEFORE committing staged cookies!
  const { data: profileRow, error: profileErr } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", data.user.id)
    .maybeSingle();

  if (profileErr || !profileRow || profileRow.role !== "friend") {
    try {
      await supabase.auth.signOut();
    } catch {
      // Staged cookies are never committed even if upstream signOut fails
    }
    stagedCookies.clear();
    const rejectResp = NextResponse.redirect(`${origin}/login?error=invalid_friend_role`);
    expireExistingSupabaseCookies(request, rejectResp);
    return rejectResp;
  }

  // Verified friend role -> commit staged session cookies to the redirect response
  const okResp = NextResponse.redirect(`${origin}/playbook`);
  for (const { name, value, options } of stagedCookies.values()) {
    okResp.cookies.set(name, value, options);
  }
  return okResp;
}
