import { orderSnapshot, type OrderTicker, type SqlPortfolioSummaryRow } from "@/lib/robinhood-sync";
import { requireOwnerProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_PORTFOLIO_LOTS, PREVIEW_TICKERS } from "@/lib/sample-data";
import type { PortfolioLot, SeasonalTop50Pick } from "@/lib/types";
import type { SqlWashSaleLock, TransactionRecord } from "@/lib/robinhood-sync";
import { PortfolioClient } from "@/components/portfolio-client";

export const dynamic = "force-dynamic";

export default async function PortfolioPage() {
  const { profile, previewMode } = await requireOwnerProfile();

  let lots: PortfolioLot[] = [];
  let top50: SeasonalTop50Pick[] = [];
  let inactiveSymbols: string[] = [];
  let recentTransactions: TransactionRecord[] = [];
  let sqlWashSaleLocks: SqlWashSaleLock[] = [];
  let sqlSummary: SqlPortfolioSummaryRow[] = [];
  const livePrices: Record<string, number> = {};
  let spyMa200: number | null = previewMode ? 680.0 : null;
  let spyHigh52w: number | null = previewMode ? 750.0 : null;
  let spyQuoteStale = !previewMode;
  let washSaleUnavailable = false;
  let summaryUnavailable = false;
  let ledgerLoadError: string | null = null;

  if (previewMode) {
    lots = PREVIEW_PORTFOLIO_LOTS;
    for (const t of PREVIEW_TICKERS) {
      if (t.last_price != null) livePrices[t.symbol] = t.last_price;
    }
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      const [lotsRes, tickersRes, top50Res, txRes, washRes] = await Promise.all([
        supabase
          .from("portfolio_lots")
          .select("*")
          .order("purchase_date", { ascending: false }),
        supabase.from("shared_tickers").select("symbol, status, last_price, ma_200, high_52w, regular_price_updated_at"),
        supabase
          .from("seasonal_top50_picks")
          .select("*")
          .order("rank", { ascending: true })
          .limit(50),
        // E5: Query ALL sell transactions in 45-day wash-sale window directly (unpaginated)
        supabase
          .from("transactions")
          .select("id,symbol,action,shares,price,total_amount,realized_pnl,executed_at,notes")
          .eq("action", "sell")
          .gte("executed_at", fortyFiveDaysAgo)
          .order("executed_at", { ascending: false }),
        // H7: Authoritative SQL lot-level wash-sale locks
        supabase.rpc("get_active_wash_sale_locks"),
      ]);
      if (lotsRes.error || txRes.error || washRes.error || !Array.isArray(washRes.data)) {
        washSaleUnavailable = Boolean(washRes.error || txRes.error);
        ledgerLoadError =
          washRes.error?.message ||
          lotsRes.error?.message ||
          txRes.error?.message ||
          "Could not load authoritative owner ledger or wash-sale locks.";
      }
      lots = (lotsRes.data as PortfolioLot[] | null) ?? [];
      recentTransactions = (txRes.data as TransactionRecord[] | null) ?? [];
      sqlWashSaleLocks = Array.isArray(washRes.data) ? washRes.data : [];
      const watchRows: OrderTicker[] = Array.isArray(tickersRes.data) ? tickersRes.data : [];
      top50 = (top50Res.data as SeasonalTop50Pick[] | null) ?? [];
      if (tickersRes.error || !Array.isArray(tickersRes.data)) {
        ledgerLoadError = "Ticker eligibility could not be verified.";
        top50 = [];
      }
      const snapshot = orderSnapshot(top50, watchRows);
      Object.assign(livePrices, snapshot.prices);
      inactiveSymbols = snapshot.inactive;
      spyMa200 = snapshot.spy?.ma_200 ?? null;
      spyHigh52w = snapshot.spy?.high_52w ?? null;
      spyQuoteStale = !snapshot.spy || !livePrices.SPY;
      top50 = top50.map(pick => ({ ...pick, last_price: livePrices[pick.symbol.toUpperCase()] ?? null }));

      // M9 & R3: Deterministic PostgreSQL lot-level P&L and IRS tax timers
      const { data: sumRows, error: sumErr } = await supabase.rpc("get_owner_portfolio_summary", {
        p_live_prices: livePrices,
      });
      if (sumErr) {
        summaryUnavailable = true;
        ledgerLoadError = ledgerLoadError || sumErr.message;
      }
      sqlSummary = (sumRows as SqlPortfolioSummaryRow[] | null) ?? [];
    } else {
      washSaleUnavailable = true;
      summaryUnavailable = true;
      ledgerLoadError = "Supabase server client unavailable; portfolio calculations paused.";
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100">
          2027 Core-Satellite Portfolio (Owner Only)
        </h1>
        <p className="text-sm text-slate-400">
          Private lot-level P&amp;L, 366-day capital gains timers, Monthly Cash Allocator, and manual
          Staged Order Tickets.
        </p>
      </div>
      <PortfolioClient
        key={JSON.stringify([inactiveSymbols, sqlWashSaleLocks, ledgerLoadError])}
        profile={profile}
        initialLots={lots}
        top50={top50}
        inactiveSymbols={inactiveSymbols}
        recentTransactions={recentTransactions}
        sqlWashSaleLocks={sqlWashSaleLocks}
        sqlPortfolioSummary={sqlSummary}
        washSaleUnavailable={washSaleUnavailable}
        summaryUnavailable={summaryUnavailable}
        ledgerLoadError={ledgerLoadError}
        spyMa200={spyMa200}
        spyHigh52w={spyHigh52w}
        spyQuoteStale={spyQuoteStale}
        livePrices={livePrices}
        previewMode={previewMode}
      />
    </div>
  );
}
