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
  let spyLivePrice: number | null = null;
  let qqqLivePrice: number | null = null;
  let qqqReturn1yPct: number | null = null;
  let spyReturn1yPct: number | null = null;

  if (previewMode) {
    trades = PREVIEW_VIRTUAL_TRADES;
    for (const t of PREVIEW_TICKERS) {
      if (t.last_price != null) prices[t.symbol] = t.last_price;
    }
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [tradesRes, tickersRes, top50Res, namesRes] = await Promise.all([
        supabase
          .from("virtual_trades")
          .select("*")
          .order("opened_at", { ascending: false }),
        supabase.from("shared_tickers").select("symbol, status, last_price"),
        supabase.from("seasonal_top50_picks").select("symbol, last_price, return_1y_pct"),
        supabase.rpc("get_public_display_names"),
      ]);
      const nameMap = new Map<string, string>();
      for (const p of (namesRes.data as { id: string; display_name: string }[] | null) ?? []) {
        if (p.id) nameMap.set(p.id, p.display_name || "Investor");
      }
      trades = ((tradesRes.data as VirtualTrade[] | null) ?? []).map((t) => ({
        ...t,
        profiles: {
          display_name: nameMap.get(t.user_id) || "Investor",
          email: "",
        },
      }));
      const watchRows =
        (tickersRes.data as { symbol: string; status: string; last_price: number | null }[] | null) ??
        [];
      const archivedSymbols = new Set(
        watchRows
          .filter(r => r.status !== "active" || !Number.isFinite(r.last_price) || !(Number(r.last_price) > 0))
          .map((r) => r.symbol.toUpperCase())
      );

      for (const row of top50Res.data ?? []) {
        const sym = row.symbol?.toUpperCase();
        if (sym && !archivedSymbols.has(sym) && row.last_price != null) {
          prices[sym] = Number(row.last_price);
          if (sym === "QQQ") {
            qqqLivePrice = Number(row.last_price);
            if (row.return_1y_pct != null) qqqReturn1yPct = Number(row.return_1y_pct);
          }
          if (sym === "SPY") {
            spyLivePrice = Number(row.last_price);
            if (row.return_1y_pct != null) spyReturn1yPct = Number(row.return_1y_pct);
          }
        }
      }
      for (const row of watchRows) {
        const sym = row.symbol?.toUpperCase();
        if (sym && String(row.status || "").toLowerCase() === "active" && row.last_price != null) {
          prices[sym] = Number(row.last_price);
          if (sym === "SPY") spyLivePrice = Number(row.last_price);
          if (sym === "QQQ") qqqLivePrice = Number(row.last_price);
        }
      }
      for (const archSym of archivedSymbols) {
        delete prices[archSym];
      }
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100">
          90d Sandbox Lab &amp; SPY / QQQ Benchmark Proof
        </h1>
        <p className="text-sm text-slate-400">
          Test trade ideas risk-free with live prices, stop/target tracking, and honest SPY &amp; QQQ benchmark comparisons.
        </p>
      </div>
      <SandboxClient
        profile={profile}
        initialTrades={trades}
        initialPrices={prices}
        spyLivePrice={spyLivePrice}
        qqqLivePrice={qqqLivePrice}
        spyReturn1yPct={spyReturn1yPct}
        qqqReturn1yPct={qqqReturn1yPct}
        previewMode={previewMode}
      />
    </div>
  );
}
