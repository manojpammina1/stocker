"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Award, FlaskConical, TrendingUp } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { Profile, VirtualTrade } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatCurrency, formatPercent } from "@/lib/utils";

interface SandboxClientProps {
  profile: Profile;
  initialTrades: VirtualTrade[];
  initialPrices: Record<string, number>;
  spyLivePrice: number;
  previewMode: boolean;
}

export function SandboxClient({
  profile,
  initialTrades,
  initialPrices,
  spyLivePrice,
  previewMode,
}: SandboxClientProps) {
  const [trades, setTrades] = useState<VirtualTrade[]>(initialTrades);
  const [prices, setPrices] = useState<Record<string, number>>(initialPrices);

  useEffect(() => {
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const channel = supabase
      .channel("sandbox-live-prices")
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "shared_tickers" },
        (payload) => {
          const row = payload.new as { symbol?: string; last_price?: number | null };
          if (row.symbol && row.last_price != null) {
            setPrices((prev) => ({ ...prev, [row.symbol!]: Number(row.last_price) }));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [previewMode]);

  async function closeTradeManually(trade: VirtualTrade) {
    const exitPrice = prices[trade.symbol] ?? trade.entry_price;
    const nowIso = new Date().toISOString();

    setTrades((prev) =>
      prev.map((t) =>
        t.id === trade.id
          ? { ...t, status: "closed_manual", exit_price: exitPrice, closed_at: nowIso }
          : t
      )
    );

    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (supabase) {
      await supabase
        .from("virtual_trades")
        .update({ status: "closed_manual", exit_price: exitPrice, closed_at: nowIso })
        .eq("id", trade.id);
    }
  }

  const enriched = useMemo(() => {
    return trades.map((t) => {
      const current = t.status === "open" ? (prices[t.symbol] ?? t.entry_price) : (t.exit_price ?? t.entry_price);
      const returnPct = ((current - t.entry_price) / t.entry_price) * 100;
      const pnlUsd = (t.stake_amount * returnPct) / 100;
      const spyReturnPct =
        t.spy_entry_price && t.spy_entry_price > 0
          ? ((spyLivePrice - t.spy_entry_price) / t.spy_entry_price) * 100
          : 0;
      const alphaVsSpy = returnPct - spyReturnPct;

      // Progress bar mapping: 0% = stop-loss hit, 100% = profit-target hit
      const span = t.profit_target_pct + t.stop_loss_pct;
      const progressPct =
        span > 0 ? Math.max(0, Math.min(100, ((returnPct + t.stop_loss_pct) / span) * 100)) : 50;

      return {
        ...t,
        current,
        returnPct,
        pnlUsd,
        spyReturnPct,
        alphaVsSpy,
        progressPct,
      };
    });
  }, [trades, prices, spyLivePrice]);

  const myTrades = enriched.filter((t) => t.user_id === profile.id);
  const myTotalStake = myTrades.reduce((acc, t) => acc + t.stake_amount, 0);
  const myTotalPnl = myTrades.reduce((acc, t) => acc + t.pnlUsd, 0);
  const myReturnPct = myTotalStake > 0 ? (myTotalPnl / myTotalStake) * 100 : 0;

  // Friend Paper Portfolio Leaderboard vs SPY
  const leaderboard = useMemo(() => {
    const byUser = new Map<
      string,
      { name: string; tradesCount: number; stake: number; pnl: number; spyWeighted: number }
    >();
    for (const t of enriched) {
      const name = t.profiles?.display_name || t.profiles?.email || "Member";
      const cur = byUser.get(t.user_id) ?? {
        name,
        tradesCount: 0,
        stake: 0,
        pnl: 0,
        spyWeighted: 0,
      };
      cur.tradesCount += 1;
      cur.stake += t.stake_amount;
      cur.pnl += t.pnlUsd;
      cur.spyWeighted += (t.stake_amount * t.spyReturnPct) / 100;
      byUser.set(t.user_id, cur);
    }

    return Array.from(byUser.entries())
      .map(([uid, row]) => {
        const retPct = row.stake > 0 ? (row.pnl / row.stake) * 100 : 0;
        const spyPct = row.stake > 0 ? (row.spyWeighted / row.stake) * 100 : 0;
        return {
          userId: uid,
          name: row.name,
          tradesCount: row.tradesCount,
          pnl: row.pnl,
          returnPct: retPct,
          spyPct,
          vsSpy: retPct - spyPct,
        };
      })
      .sort((a, b) => b.returnPct - a.returnPct);
  }, [enriched]);

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Your Virtual Capital Deployed</CardDescription>
            <CardTitle className="text-2xl">{formatCurrency(myTotalStake, 0)}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Your Live Virtual P&amp;L</CardDescription>
            <CardTitle className={`text-2xl ${myTotalPnl >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
              {formatCurrency(myTotalPnl)} ({formatPercent(myReturnPct)})
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Open Paper Positions</CardDescription>
            <CardTitle className="text-2xl">
              {myTrades.filter((t) => t.status === "open").length}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {/* Live Paper Positions */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FlaskConical className="h-4 w-4 text-emerald-400" />
            Active &amp; Recent Swing Sandbox Trades
          </CardTitle>
          <CardDescription>
            Target vs stop-loss progress updates automatically via Supabase Realtime quotes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {enriched.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-400">
              No virtual trades yet. Open any ticker from the{" "}
              <Link href="/dashboard" className="text-emerald-400 hover:underline">
                Watchlist
              </Link>{" "}
              and click <strong>Try This Stock</strong>.
            </div>
          ) : (
            enriched.map((t) => (
              <div
                key={t.id}
                className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Link
                      href={`/ticker/${t.symbol}`}
                      className="text-lg font-bold text-slate-100 hover:text-emerald-300"
                    >
                      {t.symbol}
                    </Link>
                    <Badge variant={t.status === "open" ? "success" : "secondary"}>
                      {t.status}
                    </Badge>
                    <span className="text-xs text-slate-400">
                      {t.profiles?.display_name || "Member"} · Stake {formatCurrency(t.stake_amount, 0)} ·{" "}
                      {t.target_hold_days}d window
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="text-right">
                      <div
                        className={`text-sm font-bold ${
                          t.pnlUsd >= 0 ? "text-emerald-400" : "text-rose-400"
                        }`}
                      >
                        {formatCurrency(t.pnlUsd)} ({formatPercent(t.returnPct)})
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Entry {formatCurrency(t.entry_price)} → Live {formatCurrency(t.current)}
                      </div>
                    </div>
                    {t.status === "open" && t.user_id === profile.id && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => closeTradeManually(t)}
                      >
                        Close
                      </Button>
                    )}
                  </div>
                </div>

                {/* Target vs Stop-Loss Progress Bar */}
                <div className="space-y-1">
                  <div className="flex justify-between text-[11px] text-slate-400">
                    <span className="text-rose-300">Stop -{t.stop_loss_pct}%</span>
                    <span>
                      vs SPY: {formatPercent(t.alphaVsSpy)} alpha
                    </span>
                    <span className="text-emerald-300">Target +{t.profit_target_pct}%</span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full transition-all ${
                        t.returnPct >= 0 ? "bg-emerald-500" : "bg-rose-500"
                      }`}
                      style={{ width: `${t.progressPct}%` }}
                    />
                  </div>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      {/* Friend Paper Portfolio Leaderboard vs SPY */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Award className="h-4 w-4 text-amber-400" />
            Friend Paper Portfolio Leaderboard vs SPY
          </CardTitle>
          <CardDescription>
            Compare virtual swing discipline and returns against the S&amp;P 500 benchmark.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                  <th className="py-2.5 pr-4">Rank</th>
                  <th className="py-2.5 px-3">Investor</th>
                  <th className="py-2.5 px-3">Trades</th>
                  <th className="py-2.5 px-3">Paper Return</th>
                  <th className="py-2.5 px-3">SPY Same Period</th>
                  <th className="py-2.5 pl-3">Alpha vs SPY</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {leaderboard.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-xs text-slate-500">
                      Leaderboard populates as friends open virtual swings.
                    </td>
                  </tr>
                ) : (
                  leaderboard.map((row, idx) => (
                    <tr key={row.userId}>
                      <td className="py-3 pr-4 font-bold text-slate-300">#{idx + 1}</td>
                      <td className="py-3 px-3 font-medium text-slate-100">{row.name}</td>
                      <td className="py-3 px-3 text-slate-300">{row.tradesCount}</td>
                      <td
                        className={`py-3 px-3 font-semibold ${
                          row.returnPct >= 0 ? "text-emerald-400" : "text-rose-400"
                        }`}
                      >
                        {formatPercent(row.returnPct)} ({formatCurrency(row.pnl)})
                      </td>
                      <td className="py-3 px-3 text-sky-300">{formatPercent(row.spyPct)}</td>
                      <td className="py-3 pl-3">
                        <Badge variant={row.vsSpy >= 0 ? "success" : "warning"}>
                          <TrendingUp className="mr-1 h-3 w-3" />
                          {formatPercent(row.vsSpy)}
                        </Badge>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
