import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { SeasonalTop50Pick, SuperInvestorHolding } from "@/lib/types";
import { StrategyClient } from "@/components/strategy-client";

export const dynamic = "force-dynamic";

export default async function StrategyPage() {
  const { profile, previewMode } = await requireAuthenticatedProfile();

  let top50: SeasonalTop50Pick[] = [];
  let holdings: SuperInvestorHolding[] = [];
  let watchlistSymbols: string[] = [];
  const corePrices: Record<string, number> = {
    VOO: 680.68,
    VXUS: 78.5,
    SCHD: 34.82,
    QQQM: 280.38,
    GLD: 400.0,
    SGOV: 100.4,
  };
  let spyPrice = 740.23;

  if (!previewMode) {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [top50Res, holdingsRes, watchRes] = await Promise.all([
        supabase
          .from("seasonal_top50_picks")
          .select("*")
          .order("rank", { ascending: true })
          .limit(50),
        supabase
          .from("superinvestor_holdings")
          .select("*")
          .order("portfolio_weight_pct", { ascending: false })
          .limit(150),
        supabase
          .from("shared_tickers")
          .select("symbol,last_price")
          .in("status", ["active", "hydrating"]),
      ]);

      top50 = (top50Res.data as SeasonalTop50Pick[] | null) ?? [];
      holdings = (holdingsRes.data as SuperInvestorHolding[] | null) ?? [];
      const watchRows =
        (watchRes.data as { symbol: string; last_price: number | null }[] | null) ?? [];
      watchlistSymbols = watchRows.map((r) => r.symbol);

      for (const sym of ["VOO", "VXUS", "SCHD", "QQQM", "GLD", "SGOV"]) {
        const match = watchRows.find((r) => r.symbol === sym);
        if (match?.last_price && Number(match.last_price) > 0) {
          corePrices[sym] = Number(match.last_price);
        } else {
          const topMatch = top50.find((p) => p.symbol === sym);
          if (topMatch?.last_price && Number(topMatch.last_price) > 0) {
            corePrices[sym] = Number(topMatch.last_price);
          }
        }
      }
      const spy = watchRows.find((r) => r.symbol === "SPY");
      if (spy?.last_price && Number(spy.last_price) > 0) {
        spyPrice = Number(spy.last_price);
      }
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100 sm:text-3xl">
          Monthly Investing Command Center
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Your complete compounding playbook: Diversified Global Core ETFs + top Quality-Momentum
          &amp; SEC 13F Super-Investor satellites, plus exact Daily, Weekly, Monthly, and Buy/Sell
          timeline rules.
        </p>
      </div>

      <StrategyClient
        profile={profile}
        top50={top50}
        holdings={holdings}
        corePrices={corePrices}
        spyPrice={spyPrice}
        watchlistSymbols={watchlistSymbols}
        previewMode={previewMode}
      />
    </div>
  );
}
