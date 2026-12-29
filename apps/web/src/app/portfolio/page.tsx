import { requireOwnerProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_PORTFOLIO_LOTS, PREVIEW_TICKERS } from "@/lib/sample-data";
import type { PortfolioLot } from "@/lib/types";
import { PortfolioClient } from "@/components/portfolio-client";

export const dynamic = "force-dynamic";

export default async function PortfolioPage() {
  const { profile, previewMode } = await requireOwnerProfile();

  let lots: PortfolioLot[] = [];
  const livePrices: Record<string, number> = {};

  if (previewMode) {
    lots = PREVIEW_PORTFOLIO_LOTS;
    for (const t of PREVIEW_TICKERS) {
      if (t.last_price != null) livePrices[t.symbol] = t.last_price;
    }
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [lotsRes, tickersRes, top50Res] = await Promise.all([
        supabase
          .from("portfolio_lots")
          .select("*")
          .order("purchase_date", { ascending: false }),
        supabase.from("shared_tickers").select("symbol, last_price").eq("status", "active"),
        supabase.from("seasonal_top50_picks").select("symbol, last_price"),
      ]);
      lots = (lotsRes.data as PortfolioLot[] | null) ?? [];
      for (const row of top50Res.data ?? []) {
        if (row.symbol && row.last_price != null) {
          livePrices[row.symbol] = Number(row.last_price);
        }
      }
      for (const row of tickersRes.data ?? []) {
        if (row.symbol && row.last_price != null) {
          livePrices[row.symbol] = Number(row.last_price);
        }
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
        livePrices={livePrices}
        previewMode={previewMode}
      />
    </div>
  );
}
