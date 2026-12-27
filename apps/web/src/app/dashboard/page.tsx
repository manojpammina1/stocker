import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_TICKERS } from "@/lib/sample-data";
import type { SharedTicker, TickerVote } from "@/lib/types";
import { WatchlistClient } from "@/components/watchlist-client";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const { previewMode } = await requireAuthenticatedProfile();

  let tickers: SharedTicker[] = [];
  let votes: TickerVote[] = [];

  if (previewMode) {
    tickers = PREVIEW_TICKERS;
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [tickersRes, votesRes] = await Promise.all([
        supabase
          .from("shared_tickers")
          .select("*")
          .neq("status", "archived")
          .order("conviction_score", { ascending: false, nullsFirst: false }),
        supabase.from("ticker_votes").select("*"),
      ]);
      tickers = (tickersRes.data as SharedTicker[] | null) ?? [];
      votes = (votesRes.data as TickerVote[] | null) ?? [];
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100">
          Stocker Suggestion List &amp; Live Research
        </h1>
        <p className="text-sm text-slate-400">
          Data-backed stock suggestions with approximate hold times, buy reasons, deterministic
          conviction scores, and 24/7 triaged news alerts.
        </p>
      </div>

      <WatchlistClient
        initialTickers={tickers}
        initialVotes={votes}
        previewMode={previewMode}
      />
    </div>
  );
}
