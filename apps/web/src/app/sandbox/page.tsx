import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_TICKERS, PREVIEW_VIRTUAL_TRADES } from "@/lib/sample-data";
import type { VirtualTrade } from "@/lib/types";
import { SandboxClient } from "@/components/sandbox-client";

export const dynamic = "force-dynamic";

export default async function SandboxPage() {
  const { profile, previewMode } = await requireAuthenticatedProfile();

  let trades: VirtualTrade[] = [];
  const prices: Record<string, number> = {};
  let spyLivePrice = 548.4;

  if (previewMode) {
    trades = PREVIEW_VIRTUAL_TRADES;
    for (const t of PREVIEW_TICKERS) {
      if (t.last_price != null) prices[t.symbol] = t.last_price;
    }
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [tradesRes, tickersRes, top50Res] = await Promise.all([
        supabase
          .from("virtual_trades")
          .select("*, profiles(display_name, email)")
          .order("opened_at", { ascending: false }),
        supabase.from("shared_tickers").select("symbol, last_price"),
        supabase.from("seasonal_top50_picks").select("symbol, last_price"),
      ]);
      trades = (tradesRes.data as VirtualTrade[] | null) ?? [];
      for (const row of top50Res.data ?? []) {
        if (row.symbol && row.last_price != null) {
          prices[row.symbol] = Number(row.last_price);
        }
      }
      for (const row of tickersRes.data ?? []) {
        if (row.symbol && row.last_price != null) {
          prices[row.symbol] = Number(row.last_price);
          if (row.symbol === "SPY") spyLivePrice = Number(row.last_price);
        }
      }
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100">
          Swing Sandbox &amp; Friend Leaderboard
        </h1>
        <p className="text-sm text-slate-400">
          Test trade ideas risk-free with live prices, stop/target tracking, and SPY benchmark comparisons.
        </p>
      </div>
      <SandboxClient
        profile={profile}
        initialTrades={trades}
        initialPrices={prices}
        spyLivePrice={spyLivePrice}
        previewMode={previewMode}
      />
    </div>
  );
}
