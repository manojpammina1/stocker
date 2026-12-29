import { NextResponse } from "next/server";
import { createServerSupabaseClient, isSupabaseServerConfigured } from "@/lib/supabase/server";

/**
 * Auth-checked proxy to apps/worker for "+ Add Ticker".
 * Hard Constraints #2, #3, #5:
 * - Never calls Finnhub or Gemini directly from apps/web.
 * - Never accesses any Supabase service-role credentials.
 */
export async function POST(request: Request) {
  let payload: { symbol?: string; tag?: string; initial_thesis?: string };
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const symbol = (payload.symbol || "").trim().toUpperCase();
  if (!symbol || !/^[A-Z0-9.-]{1,12}$/.test(symbol)) {
    return NextResponse.json(
      { error: "Please enter a valid ticker symbol (1-12 letters/numbers)." },
      { status: 400 }
    );
  }

  if (!isSupabaseServerConfigured()) {
    return NextResponse.json(
      { error: "Authentication service is not configured." },
      { status: 503 }
    );
  }

  const supabase = await createServerSupabaseClient();
  if (!supabase) {
    return NextResponse.json({ error: "Supabase client unavailable." }, { status: 503 });
  }
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const userId = user.id;

  const workerUrl = (process.env.WORKER_API_URL || "").trim().replace(/\/$/, "");
  const workerSecret = (process.env.WORKER_INTERNAL_SECRET || "").trim();
  if (!workerUrl || !workerSecret) {
    return NextResponse.json(
      { error: "Worker connection is not configured." },
      { status: 503 }
    );
  }

  try {
    const upstream = await fetch(`${workerUrl}/api/tickers/add`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Worker-Secret": workerSecret,
      },
      body: JSON.stringify({
        symbol,
        added_by: userId,
        tag: payload.tag?.trim() || null,
        initial_thesis: payload.initial_thesis?.trim() || null,
      }),
      cache: "no-store",
    });

    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return NextResponse.json(
        { error: data.detail || data.error || "Worker rejected ticker." },
        { status: upstream.status }
      );
    }

    return NextResponse.json(data, { status: 201 });
  } catch {
    return NextResponse.json(
      {
        error:
          "Could not reach apps/worker to validate & hydrate this ticker. Ensure the Python worker is running.",
      },
      { status: 503 }
    );
  }
}
