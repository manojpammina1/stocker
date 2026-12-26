import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { IpoCalendarItem, MarketRadarEvent, SeasonalTop50Pick } from "@/lib/types";
import { DiscoverClient } from "@/components/discover-client";

export const dynamic = "force-dynamic";

export default async function DiscoverPage() {
  const { profile, previewMode } = await requireAuthenticatedProfile();

  let top50: SeasonalTop50Pick[] = [];
  let radarEvents: MarketRadarEvent[] = [];
  let ipoItems: IpoCalendarItem[] = [];
  let watchlistSymbols: string[] = [];
  let openSandboxSymbols: string[] = [];
  let spyPrice = 595.0;

  if (!previewMode) {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [top50Res, radarRes, ipoRes, watchRes, sandboxRes] = await Promise.all([
        supabase
          .from("seasonal_top50_picks")
          .select("*")
          .order("rank", { ascending: true })
          .limit(50),
        supabase
          .from("market_radar_events")
          .select("*")
          .order("published_at", { ascending: false })
          .limit(40),
        supabase
          .from("ipo_calendar_cache")
          .select("*")
          .order("ipo_date", { ascending: true })
          .limit(40),
        supabase
          .from("shared_tickers")
          .select("symbol,last_price")
          .in("status", ["active", "hydrating"]),
        supabase
          .from("virtual_trades")
          .select("symbol")
          .eq("user_id", profile.id)
          .eq("status", "open"),
      ]);

      top50 = (top50Res.data as SeasonalTop50Pick[] | null) ?? [];
      radarEvents = (radarRes.data as MarketRadarEvent[] | null) ?? [];
      ipoItems = (ipoRes.data as IpoCalendarItem[] | null) ?? [];

      const watchRows = (watchRes.data as { symbol: string; last_price: number | null }[] | null) ?? [];
      watchlistSymbols = watchRows.map((r) => r.symbol);
      const spyRow = watchRows.find((r) => r.symbol === "SPY");
      if (spyRow?.last_price) {
        spyPrice = Number(spyRow.last_price);
      }

      openSandboxSymbols = ((sandboxRes.data as { symbol: string }[] | null) ?? []).map(
        (r) => r.symbol
      );
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100 sm:text-3xl">
          Discover: Top 50 All-Year Picks, Market Radar &amp; IPOs
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Deterministic 12-month seasonality research across the broader US market, unusual jumps
          &amp; CEO shocks outside your watchlist, and 1-click 90-day Sandbox testing.
        </p>
      </div>

      <DiscoverClient
        profile={profile}
        top50={top50}
        radarEvents={radarEvents}
        ipoItems={ipoItems}
        watchlistSymbols={watchlistSymbols}
        openSandboxSymbols={openSandboxSymbols}
        spyPrice={spyPrice}
        previewMode={previewMode}
      />
    </div>
  );
}
