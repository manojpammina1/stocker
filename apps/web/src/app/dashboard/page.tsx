import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_TICKERS } from "@/lib/sample-data";
import type { NewsEvent, SharedTicker, TickerVote } from "@/lib/types";
import { WatchlistClient } from "@/components/watchlist-client";
import { TickerNewsFeed } from "@/components/ticker-news-feed";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const { previewMode } = await requireAuthenticatedProfile();

  let tickers: SharedTicker[] = [];
  let votes: TickerVote[] = [];
  let recentNews: NewsEvent[] = [];

  if (previewMode) {
    tickers = PREVIEW_TICKERS;
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [tickersRes, votesRes, newsRes] = await Promise.all([
        supabase
          .from("shared_tickers")
          .select("*")
          .neq("status", "archived")
          .order("conviction_score", { ascending: false, nullsFirst: false }),
        supabase.from("ticker_votes").select("*"),
        supabase
          .from("news_events")
          .select("*")
          .order("published_at", { ascending: false })
          .limit(20),
      ]);
      tickers = (tickersRes.data as SharedTicker[] | null) ?? [];
      votes = (votesRes.data as TickerVote[] | null) ?? [];
      recentNews = (newsRes.data as NewsEvent[] | null) ?? [];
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

      <TickerNewsFeed
        initialNews={recentNews}
        previewMode={previewMode}
        title="Live Watchlist News & Risk Radar"
        description="Real-time feed of Finnhub headlines across every tracked ticker, automatically triaged by Gemini Flash-Lite into Urgent Risk, Catalyst, or Noise."
      />
    </div>
  );
}
