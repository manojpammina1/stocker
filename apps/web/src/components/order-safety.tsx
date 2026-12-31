"use client";

import { useEffect, useMemo, useState } from "react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { orderPrice, type OrderTicker, type SqlWashSaleLock } from "@/lib/robinhood-sync";
import type { SeasonalTop50Pick } from "@/lib/types";

export function BrokerEvidenceNotice({ locks }: { locks: SqlWashSaleLock[] }) {
  const symbols = locks.filter(lock => lock.latest_loss_date === null).map(lock => lock.symbol);
  if (!symbols.length) return null;
  return (
    <p role="alert" className="rounded-lg border border-amber-500/40 p-3 text-sm text-amber-200">
      Purchases blocked for {symbols.join(", ")}. Reimport the original broker CSV in Portfolio
      to reconcile these trades. Check the recalculated wash-sale locks before buying.
    </p>
  );
}

// Apply Realtime overrides after cached rankings and server quotes. An explicit
// removal must never fall back to a price from the seasonal picks table.
export function useOrderQuotes(
  channelName: string,
  preview: boolean,
  picks: SeasonalTop50Pick[],
  initialPrices: Record<string, number>,
  inactive: string[],
  onQuote?: (symbol: string, price: number | null) => void
) {
  const [changes, setChanges] = useState<Map<string, number | null>>(() => new Map());
  useEffect(() => {
    if (preview) return;
    const client = createBrowserSupabaseClient();
    if (!client) return;
    const channel = client.channel(channelName).on(
      "postgres_changes", { event: "*", schema: "public", table: "shared_tickers" },
      payload => {
        const row = (payload.eventType === "DELETE" ? payload.old : payload.new) as Partial<OrderTicker>;
        const symbol = row.symbol?.toUpperCase();
        if (!symbol) return;
        const price = payload.eventType === "DELETE" ? null : orderPrice(row);
        setChanges(prev => new Map(prev).set(symbol, price));
        onQuote?.(symbol, price);
      }
    ).subscribe();
    return () => { void client.removeChannel(channel); };
  }, [preview, channelName, onQuote]);

  return useMemo(() => {
    const prices = { ...initialPrices };
    const unavailable = new Set(inactive);
    for (const [symbol, price] of changes) {
      if (price === null) unavailable.add(symbol);
      else {
        unavailable.delete(symbol);
        prices[symbol] = price;
      }
    }
    for (const symbol of unavailable) delete prices[symbol];
    const top50 = picks.flatMap(pick => {
      const symbol = pick.symbol.toUpperCase();
      const price = prices[symbol];
      return Number.isFinite(price) && price > 0 ? [{ ...pick, last_price: price }] : [];
    });
    return { prices, top50, unavailable, spyChanged: changes.has("SPY") };
  }, [changes, initialPrices, inactive, picks]);
}
