import { requireOwnerProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_PORTFOLIO_LOTS, PREVIEW_TICKERS } from "@/lib/sample-data";
import type { PortfolioLot } from "@/lib/types";
import type { TransactionRecord } from "@/lib/robinhood-sync";
import { PortfolioClient } from "@/components/portfolio-client";

export const dynamic = "force-dynamic";

export default async function PortfolioPage() {
  const { profile, previewMode } = await requireOwnerProfile();

  let lots: PortfolioLot[] = [];
  let recentTransactions: TransactionRecord[] = [];
  const livePrices: Record<string, number> = {};

  if (previewMode) {
    lots = PREVIEW_PORTFOLIO_LOTS;
    for (const t of PREVIEW_TICKERS) {
      if (t.last_price != null) livePrices[t.symbol] = t.last_price;
    }
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      const [lotsRes, tickersRes, top50Res, txRes] = await Promise.all([
        supabase
          .from("portfolio_lots")
          .select("*")
          .order("purchase_date", { ascending: false }),
        supabase.from("shared_tickers").select("symbol, status, last_price"),
        supabase.from("seasonal_top50_picks").select("symbol, last_price"),
        // E5: Query ALL sell transactions in 45-day wash-sale window directly (unpaginated)
        supabase
          .from("transactions")
          .select("id,symbol,action,shares,price,total_amount,realized_pnl,executed_at,notes")
          .eq("action", "sell")
          .gte("executed_at", fortyFiveDaysAgo)
          .order("executed_at", { ascending: false }),
      ]);
      lots = (lotsRes.data as PortfolioLot[] | null) ?? [];
      recentTransactions = (txRes.data as TransactionRecord[] | null) ?? [];
      const watchRows =
        (tickersRes.data as { symbol: string; status: string; last_price: number | null }[] | null) ??
        [];
      const archivedSymbols = new Set(
        watchRows
          .filter((r) => String(r.status || "").toLowerCase() === "archived")
          .map((r) => r.symbol.toUpperCase())
      );

      for (const row of top50Res.data ?? []) {
        const sym = row.symbol?.toUpperCase();
        if (sym && !archivedSymbols.has(sym) && row.last_price != null) {
          livePrices[sym] = Number(row.last_price);
        }
      }
      for (const row of watchRows) {
        const sym = row.symbol?.toUpperCase();
        if (sym && String(row.status || "").toLowerCase() === "active" && row.last_price != null) {
          livePrices[sym] = Number(row.last_price);
        }
      }
      for (const archSym of archivedSymbols) {
        delete livePrices[archSym];
      }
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
        profile={profile}
        initialLots={lots}
        recentTransactions={recentTransactions}
        livePrices={livePrices}
        previewMode={previewMode}
      />
    </div>
  );
}
