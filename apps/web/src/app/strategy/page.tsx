import { isFreshRegularObservation, type SqlPortfolioSummaryRow } from "@/lib/robinhood-sync";
import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { PortfolioLot, SeasonalTop50Pick, SuperInvestorHolding } from "@/lib/types";
import type { SqlWashSaleLock, TransactionRecord } from "@/lib/robinhood-sync";
import { StrategyClient } from "@/components/strategy-client";

export const dynamic = "force-dynamic";

export default async function StrategyPage() {
  const { profile, previewMode } = await requireAuthenticatedProfile();
  const isOwner = profile.role === "owner";

  let top50: SeasonalTop50Pick[] = [];
  let holdings: SuperInvestorHolding[] = [];
  let summary: SqlPortfolioSummaryRow[] = [];
  let ownerLots: PortfolioLot[] = [];
  let recentTransactions: TransactionRecord[] = [];
  let sqlWashSaleLocks: SqlWashSaleLock[] = [];
  let watchlistSymbols: string[] = [];
  const corePrices: Record<string, number> = previewMode
    ? { VOO: 680.68, VXUS: 78.5, SCHD: 34.82, QQQM: 280.38, GLD: 400.0, SGOV: 100.4, SPY: 740.23 }
    : {};
  let spyPrice = previewMode ? 740.23 : 0;
  let spyMa200: number | null = previewMode ? 680.0 : null;
  let spyHigh52w: number | null = previewMode ? 750.0 : null;
  let spyQuoteStale = !previewMode;
  let washSaleUnavailable = false;
  let ledgerLoadError: string | null = null;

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
          .select("symbol,status,last_price,ma_200,high_52w,regular_price_updated_at"),
      ]);

      top50 = (top50Res.data as SeasonalTop50Pick[] | null) ?? [];
      holdings = (holdingsRes.data as SuperInvestorHolding[] | null) ?? [];
      const watchRows =
        (watchRes.data as
          | {
              symbol: string;
              status: string;
              last_price: number | null;
              ma_200: number | null;
              high_52w: number | null;
              regular_price_updated_at?: string | null;
            }[]
          | null) ?? [];
      const archivedSymbols = new Set(
        watchRows
          .filter((r) => String(r.status || "").toLowerCase() === "archived")
          .map((r) => r.symbol.toUpperCase())
      );
      // E4: Exclude archived symbols from Top 50 candidate universe BEFORE ranking/order generation!
      top50 = top50.filter((p) => !archivedSymbols.has((p.symbol || "").toUpperCase()));
      const activeWatchRows = watchRows.filter((r) =>
        ["active", "hydrating"].includes(String(r.status || "").toLowerCase())
      );
      watchlistSymbols = activeWatchRows.map((r) => r.symbol);

      for (const p of top50) {
        const sym = p.symbol?.toUpperCase();
        if (sym && isFreshRegularObservation(p.updated_at) && !archivedSymbols.has(sym) && p.last_price != null && Number(p.last_price) > 0) {
          corePrices[sym] = Number(p.last_price);
        }
      }
      for (const r of activeWatchRows) {
        const sym = r.symbol?.toUpperCase();
        if (!sym) continue;
        if (isFreshRegularObservation(r.regular_price_updated_at) && Number(r.last_price) > 0) {
          corePrices[sym] = Number(r.last_price);
        } else {
          delete corePrices[sym];
        }
        if (sym === "SPY") {
          if (r.last_price != null && Number(r.last_price) > 0) spyPrice = Number(r.last_price);
          if (r.ma_200 != null) spyMa200 = Number(r.ma_200);
          if (r.high_52w != null) spyHigh52w = Number(r.high_52w);
          spyQuoteStale = !isFreshRegularObservation(r.regular_price_updated_at) || !(Number(r.last_price) > 0);
        }
      }
      top50 = top50.map(pick => ({...pick, last_price: corePrices[pick.symbol.toUpperCase()] ?? null}));
      for (const archSym of archivedSymbols) {
        delete corePrices[archSym];
      }

      // H4, H5, H7, R4d: Fetch owner-only holdings, sell transactions, and SQL lot-level wash-sale locks;
      // distinguish empty success from failed RPC!
      if (isOwner) {
        const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
        const [lotsRes, txRes, washRes, sumRes] = await Promise.all([
          supabase
            .from("portfolio_lots")
            .select("*")
            .neq("status", "closed")
            .order("purchase_date", { ascending: false }),
          supabase
            .from("transactions")
            .select("id,symbol,action,shares,price,total_amount,realized_pnl,executed_at,notes")
            .eq("action", "sell")
            .gte("executed_at", fortyFiveDaysAgo)
            .order("executed_at", { ascending: false }),
          supabase.rpc("get_active_wash_sale_locks"),
          supabase.rpc("get_owner_portfolio_summary", { p_live_prices: corePrices }),
        ]);
        summary = sumRes.data ?? [];
        if (sumRes.error || lotsRes.error || txRes.error || washRes.error) {
          washSaleUnavailable = Boolean(washRes.error || txRes.error);
          ledgerLoadError =
            sumRes.error?.message || washRes.error?.message ||
            lotsRes.error?.message ||
            txRes.error?.message ||
            "Could not load authoritative owner holdings or wash-sale locks.";
        }
        ownerLots = (lotsRes.data as PortfolioLot[] | null) ?? [];
        recentTransactions = (txRes.data as TransactionRecord[] | null) ?? [];
        sqlWashSaleLocks = (washRes.data as SqlWashSaleLock[] | null) ?? [];
      }
    } else if (isOwner) {
      washSaleUnavailable = true;
      ledgerLoadError = "Supabase server client unavailable; automated recommendations paused.";
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100">
          Monthly Plan &amp; SEC 13F Explorer
        </h1>
        <p className="mt-0.5 text-xs text-slate-400">
          Core-Satellite calculator, 1Y–5Y projection vs. SPY &amp; QQQ, and official SEC 13F holdings.
        </p>
      </div>

      <StrategyClient
        profile={profile}
        isOwner={isOwner}
        ownerLots={ownerLots}
        recentTransactions={recentTransactions}
        sqlWashSaleLocks={sqlWashSaleLocks}
        washSaleUnavailable={washSaleUnavailable}
        sqlSummary={summary}
      ledgerLoadError={ledgerLoadError}
        top50={top50}
        holdings={holdings}
        corePrices={corePrices}
        spyPrice={spyPrice}
        spyMa200={spyMa200}
        spyHigh52w={spyHigh52w}
        spyQuoteStale={spyQuoteStale}
        watchlistSymbols={watchlistSymbols}
        previewMode={previewMode}
      />
    </div>
  );
}
