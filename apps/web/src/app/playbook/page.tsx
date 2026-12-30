import { isFreshRegularObservation, type SqlPortfolioSummaryRow } from "@/lib/robinhood-sync";
import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { PortfolioLot, SeasonalTop50Pick } from "@/lib/types";
import type { SqlWashSaleLock, TransactionRecord } from "@/lib/robinhood-sync";
import { PlaybookClient } from "@/components/playbook-client";

export const dynamic = "force-dynamic";

export default async function PlaybookPage() {
  const { profile, previewMode } = await requireAuthenticatedProfile();
  const isOwner = profile.role === "owner";

  let top50: SeasonalTop50Pick[] = [];
  let summary: SqlPortfolioSummaryRow[] = [];
  let ownerLots: PortfolioLot[] = [];
  let recentTransactions: TransactionRecord[] = [];
  let sqlWashSaleLocks: SqlWashSaleLock[] = [];
  let recentUrgentAlerts: {
    symbol: string;
    headline: string;
    severity_score: number;
    published_at: string;
  }[] = [];
  // E20: Only seed sample prices in previewMode; live mode strictly uses real database prices!
  const livePrices: Record<string, number> = previewMode
    ? { VOO: 680.68, VXUS: 78.5, SCHD: 34.82, QQQM: 280.38, SPY: 740.23, SGOV: 100.37 }
    : {};

  let spyMa200: number | null = null;
  let spyHigh52w: number | null = null;
  let spyQuoteStale = !previewMode;
  let washSaleUnavailable = false;
  let ledgerLoadError: string | null = null;

  if (!previewMode) {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
      const [top50Res, watchRes, urgentRes] = await Promise.all([
        supabase
          .from("seasonal_top50_picks")
          .select("*")
          .order("rank", { ascending: true })
          .limit(50),
        supabase
          .from("shared_tickers")
          .select("symbol,status,last_price,ma_200,high_52w,regular_price_updated_at"),
        supabase
          .from("news_events")
          .select("symbol,headline,severity_score,published_at")
          .eq("category", "urgent_risk")
          .gte("severity_score", 7)
          .gte("published_at", twoDaysAgo)
          .order("published_at", { ascending: false })
          .limit(5),
      ]);

      top50 = (top50Res.data as SeasonalTop50Pick[] | null) ?? [];
      recentUrgentAlerts =
        (urgentRes.data as
          | { symbol: string; headline: string; severity_score: number; published_at: string }[]
          | null) ?? [];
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
      top50 = top50.filter((row) => !archivedSymbols.has((row.symbol || "").toUpperCase()));

      for (const row of top50) {
        const sym = row.symbol?.toUpperCase();
        if (sym && isFreshRegularObservation(row.updated_at) && !archivedSymbols.has(sym) && row.last_price != null && Number(row.last_price) > 0) {
          livePrices[sym] = Number(row.last_price);
        }
      }
      for (const row of watchRows) {
        const sym = row.symbol?.toUpperCase();
        if (!sym || String(row.status || "").toLowerCase() !== "active") continue;
        if (isFreshRegularObservation(row.regular_price_updated_at) && Number(row.last_price) > 0) {
          livePrices[sym] = Number(row.last_price);
        } else {
          delete livePrices[sym];
        }
        if (sym === "SPY") {
          if (row.ma_200 != null) spyMa200 = Number(row.ma_200);
          if (row.high_52w != null) spyHigh52w = Number(row.high_52w);
          spyQuoteStale = !isFreshRegularObservation(row.regular_price_updated_at) || !(Number(row.last_price) > 0);
        }
      }
      top50 = top50.map(pick => ({...pick, last_price: livePrices[pick.symbol.toUpperCase()] ?? null}));
      for (const archSym of archivedSymbols) {
        delete livePrices[archSym];
      }

      // Hard Constraint #5 & R4d: Only query owner-only Robinhood tables when authenticated as owner;
      // fail closed if holdings or wash-sale RPC fails (never treat an RPC failure as empty locks!).
      if (isOwner) {
        const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
        const [lotsRes, txRes, washRes, sumRes] = await Promise.all([
          supabase
            .from("portfolio_lots")
            .select("*")
            .neq("status", "closed")
            .order("purchase_date", { ascending: false }),
          // E5: Query ALL sell transactions in 45-day wash-sale window directly (unpaginated — never displaced by dividends!)
          supabase
            .from("transactions")
            .select("id,symbol,action,shares,price,total_amount,realized_pnl,executed_at,notes")
            .eq("action", "sell")
            .gte("executed_at", fortyFiveDaysAgo)
            .order("executed_at", { ascending: false }),
          // H7: Authoritative SQL lot-level wash-sale locks (catches mixed-lot losses!)
          supabase.rpc("get_active_wash_sale_locks"),
          supabase.rpc("get_owner_portfolio_summary", { p_live_prices: livePrices }),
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
      ledgerLoadError = "Supabase server client unavailable; automated orders paused for safety.";
    }
  }

  return (
    <PlaybookClient
      userId={profile.id}
      isOwner={isOwner}
      previewMode={previewMode}
      top50={top50}
      livePrices={livePrices}
      spyMa200={spyMa200}
      spyHigh52w={spyHigh52w}
      spyQuoteStale={spyQuoteStale}
      initialOwnerLots={ownerLots}
      recentTransactions={recentTransactions}
      sqlWashSaleLocks={sqlWashSaleLocks}
      washSaleUnavailable={washSaleUnavailable}
      sqlSummary={summary}
      ledgerLoadError={ledgerLoadError}
      recentUrgentAlerts={recentUrgentAlerts}
    />
  );
}
