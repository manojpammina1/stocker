import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { SeasonalTop50Pick } from "@/lib/types";
import { PlaybookClient } from "@/components/playbook-client";

export const dynamic = "force-dynamic";

export default async function PlaybookPage() {
  const { previewMode } = await requireAuthenticatedProfile();

  let top50: SeasonalTop50Pick[] = [];
  const corePrices: Record<string, number> = {
    VOO: 680.68,
    VXUS: 78.5,
    SCHD: 34.82,
  };

  if (!previewMode) {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [top50Res, watchRes] = await Promise.all([
        supabase
          .from("seasonal_top50_picks")
          .select("*")
          .order("rank", { ascending: true })
          .limit(50),
        supabase
          .from("shared_tickers")
          .select("symbol,last_price")
          .in("symbol", ["VOO", "VXUS", "SCHD"]),
      ]);

      top50 = (top50Res.data as SeasonalTop50Pick[] | null) ?? [];
      const watchRows =
        (watchRes.data as { symbol: string; last_price: number | null }[] | null) ?? [];

      for (const sym of ["VOO", "VXUS", "SCHD"]) {
        const match = watchRows.find((r) => r.symbol === sym);
        if (match?.last_price && Number(match.last_price) > 0) {
          corePrices[sym] = Number(match.last_price);
        }
      }
    }
  }

  return <PlaybookClient top50={top50} corePrices={corePrices} />;
}
