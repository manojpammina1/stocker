import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";

function safeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Zero-sign-in friend share link (`/join?key=<FRIEND_SHARE_TOKEN>`).
 * - Public visitors without the key still hit `/login`.
 * - Valid key signs the visitor into a dedicated `role = 'friend'` Supabase session
 *   using ONLY the public anon/publishable key (never service_role).
 * - Owner-only tables (`portfolio_lots`, `transactions`, `validation_log`) remain
 *   100% locked behind Postgres RLS (0 rows returned to friend sessions).
 */
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const providedKey = (searchParams.get("key") || "").trim();
  const expectedKey = (process.env.FRIEND_SHARE_TOKEN || "").trim();
  const friendEmail = (process.env.FRIEND_PASS_EMAIL || "").trim();
  const friendPassword = (process.env.FRIEND_PASS_PASSWORD || "").trim();

  if (!providedKey || !expectedKey || !safeMatch(providedKey, expectedKey)) {
    return NextResponse.redirect(`${origin}/login?error=invalid_share_link`);
  }

  if (!friendEmail || !friendPassword) {
    return NextResponse.redirect(`${origin}/login?error=share_link_unconfigured`);
  }

  const supabase = await createServerSupabaseClient();
  if (!supabase) {
    return NextResponse.redirect(`${origin}/dashboard`);
  }

  const { error } = await supabase.auth.signInWithPassword({
    email: friendEmail,
    password: friendPassword,
  });

  if (error) {
    return NextResponse.redirect(`${origin}/login?error=share_signin_failed`);
  }

  return NextResponse.redirect(`${origin}/dashboard`);
}
