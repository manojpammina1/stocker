import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { PortfolioLot, SeasonalTop50Pick } from "@/lib/types";
import type { TransactionRecord } from "@/lib/robinhood-sync";
import { PlaybookClient } from "@/components/playbook-client";

export const dynamic = "force-dynamic";

export default async function PlaybookPage() {
  const { profile, previewMode } = await requireAuthenticatedProfile();
  const isOwner = profile.role === "owner";

  let top50: SeasonalTop50Pick[] = [];
  let ownerLots: PortfolioLot[] = [];
  let recentTransactions: TransactionRecord[] = [];
  let recentUrgentAlerts: {
    symbol: string;
    headline: string;
    severity_score: number;
    published_at: string;
  }[] = [];
  const livePrices: Record<string, number> = {
    VOO: 680.68,
    VXUS: 78.5,
    SCHD: 34.82,
    QQQM: 280.38,
    SPY: 740.23,
  };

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
        supabase.from("shared_tickers").select("symbol,last_price"),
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
      for (const row of top50) {
        if (row.symbol && row.last_price != null) {
          livePrices[row.symbol.toUpperCase()] = Number(row.last_price);
        }
      }
      for (const row of (watchRes.data as { symbol: string; last_price: number | null }[] | null) ??
        []) {
        if (row.symbol && row.last_price != null && Number(row.last_price) > 0) {
          livePrices[row.symbol.toUpperCase()] = Number(row.last_price);
        }
      }

      // Hard Constraint #5: Only query owner-only Robinhood tables when authenticated as owner
      // (Supabase RLS also guarantees 0 rows for friend JWTs).
      if (isOwner) {
        const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
        const [lotsRes, txRes] = await Promise.all([
          supabase
            .from("portfolio_lots")
            .select("*")
            .neq("status", "closed")
            .order("purchase_date", { ascending: false }),
          supabase
            .from("transactions")
            .select("id,symbol,action,shares,price,total_amount,executed_at,notes")
            .gte("executed_at", fortyFiveDaysAgo)
            .order("executed_at", { ascending: false })
            .limit(100),
        ]);
        ownerLots = (lotsRes.data as PortfolioLot[] | null) ?? [];
        recentTransactions = (txRes.data as TransactionRecord[] | null) ?? [];
      }
    }
  }

  return (
    <PlaybookClient
      userId={profile.id}
      isOwner={isOwner}
      previewMode={previewMode}
      top50={top50}
      livePrices={livePrices}
      initialOwnerLots={ownerLots}
      recentTransactions={recentTransactions}
      recentUrgentAlerts={recentUrgentAlerts}
    />
  );
}
