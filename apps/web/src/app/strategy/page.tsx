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
  let vooPrice = 680.68;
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
      const watchRows = (watchRes.data as { symbol: string; last_price: number | null }[] | null) ?? [];
      watchlistSymbols = watchRows.map((r) => r.symbol);

      const voo = watchRows.find((r) => r.symbol === "VOO");
      const spy = watchRows.find((r) => r.symbol === "SPY");
      if (voo?.last_price) vooPrice = Number(voo.last_price);
      if (spy?.last_price) spyPrice = Number(spy.last_price);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100 sm:text-3xl">
          Monthly Investing Plan &amp; SEC 13F Super-Investor Tracker
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Turn $500 or $1,000/month into a disciplined Core-Satellite plan powered by peer-reviewed
          Quality, 12–1 Momentum, and official SEC Form 13F super-investor holdings.
        </p>
      </div>

      <StrategyClient
        profile={profile}
        top50={top50}
        holdings={holdings}
        vooPrice={vooPrice}
        spyPrice={spyPrice}
        watchlistSymbols={watchlistSymbols}
        previewMode={previewMode}
      />
    </div>
  );
}
