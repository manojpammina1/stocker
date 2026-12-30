"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Award, BarChart3, FlaskConical, TrendingUp } from "lucide-react";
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
  spyLivePrice: number | null;
  qqqLivePrice: number | null;
  spyReturn1yPct: number | null;
  qqqReturn1yPct: number | null;
  previewMode: boolean;
}

export function SandboxClient({
  profile,
  initialTrades,
  initialPrices,
  spyLivePrice: initialSpy,

  spyReturn1yPct,
  qqqReturn1yPct,
  previewMode,
}: SandboxClientProps) {
  const [trades, setTrades] = useState<VirtualTrade[]>(initialTrades);
  const [prices, setPrices] = useState<Record<string, number>>(initialPrices);

  const spyLivePrice = prices.SPY ?? initialSpy;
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
          const row = payload.new as { symbol?: string; status?: string; last_price?: number | null };
          if (row.symbol) {
            setPrices((prev) => ({ ...prev, [row.symbol!]: row.status === "active" && Number(row.last_price) > 0 ? Number(row.last_price) : NaN }));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [previewMode]);

  const [closeError, setCloseError] = useState<string | null>(null);

  async function closeTradeManually(trade: VirtualTrade) {
    setCloseError(null);
    const prevTrade = trade;
    const exitPrice = prices[trade.symbol];
    if (!(exitPrice > 0)) {
      setCloseError("A current quote is required to close this trade.");
      return;
    }
    const nowIso = new Date().toISOString();
    const updatedSnap = {
      ...(trade.factor_snapshot || {}),
      spy_exit_price: spyLivePrice,
    };

    setTrades((prev) =>
      prev.map((t) =>
        t.id === trade.id
          ? {
              ...t,
              status: "closed_manual",
              exit_price: exitPrice,
              closed_at: nowIso,
              factor_snapshot: updatedSnap,
            }
          : t
      )
    );

    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setCloseError("Supabase client unavailable — trade closure reverted.");
      setTrades((prev) => prev.map((t) => (t.id === trade.id ? prevTrade : t)));
      return;
    }
    // L3: Require confirmed updated row; revert optimistic state on failure!
    const { data, error } = await supabase
      .from("virtual_trades")
      .update({
        status: "closed_manual",
        exit_price: exitPrice,
        closed_at: nowIso,
        factor_snapshot: updatedSnap,
      })
      .eq("id", trade.id)
      .select("id");
    if (error || !data || data.length === 0) {
      setCloseError(
        error
          ? `Could not close virtual trade: ${error.message}`
          : "Trade closure was not saved (permission or row check failed)."
      );
      setTrades((prev) => prev.map((t) => (t.id === trade.id ? prevTrade : t)));
    }
  }

  const enriched = useMemo(() => {
    return trades.map((t) => {
      const current = t.status === "open" ? (prices[t.symbol] ?? NaN) : (t.exit_price ?? NaN);
      const returnPct = ((current - t.entry_price) / t.entry_price) * 100;
      const pnlUsd = (t.stake_amount * returnPct) / 100;
      // M12: Closed trades freeze SPY benchmark at recorded spy_exit_price instead of mutating with live SPY!
      const snap = (t.factor_snapshot || {}) as { spy_exit_price?: number };
      const spyRefPrice =
        t.status === "open"
          ? spyLivePrice
          : typeof snap.spy_exit_price === "number" && snap.spy_exit_price > 0
          ? snap.spy_exit_price
          : null;
      const spyReturnPct: number | null =
        t.spy_entry_price && t.spy_entry_price > 0 && spyRefPrice !== null && spyRefPrice > 0
          ? ((spyRefPrice - t.spy_entry_price) / t.spy_entry_price) * 100
          : null;
      const alphaVsSpy = spyReturnPct !== null && Number.isFinite(returnPct) ? returnPct - spyReturnPct : NaN;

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
  const spyTradesWithRef = myTrades.filter((t) => {
    const snap = (t.factor_snapshot || {}) as { spy_exit_price?: number };
    const spyRefPrice =
      t.status === "open"
        ? spyLivePrice
        : typeof snap.spy_exit_price === "number" && snap.spy_exit_price > 0
        ? snap.spy_exit_price
        : null;
    return Boolean(t.spy_entry_price && t.spy_entry_price > 0 && spyRefPrice !== null && spyRefPrice > 0);
  });
  const hasSpyBenchmark = spyTradesWithRef.length === myTrades.length && myTotalStake > 0;
  const mySpyWeightedPnl = myTrades.reduce(
    (acc, t) => acc + (t.spyReturnPct !== null ? (t.stake_amount * t.spyReturnPct) / 100 : 0),
    0
  );
  const mySpyReturnPct = hasSpyBenchmark ? (mySpyWeightedPnl / myTotalStake) * 100 : null;
  const myAlphaVsSpy = Number.isFinite(myReturnPct) && mySpyReturnPct !== null ? myReturnPct - mySpyReturnPct : null;
  // R14: Distinguish genuinely flat QQQ return (0.00%) from untracked/missing QQQ benchmark (null -> N/A)!
  const qqqTrade = myTrades.find((t) => t.symbol.toUpperCase() === "QQQ");
  const myQqqReturnPct: number | null = qqqTrade && Number.isFinite(qqqTrade.returnPct) ? qqqTrade.returnPct : null;
  const myAlphaVsQqq: number | null =
    myQqqReturnPct !== null && Number.isFinite(myReturnPct) && myTotalStake > 0 &&
    myTrades.every(t => t.opened_at === qqqTrade?.opened_at && t.closed_at === qqqTrade?.closed_at) ? myReturnPct - myQqqReturnPct : null;

  // Scientific 90-Day Prediction vs Actual & Factor Validation Scorecard
  const tradesWithPredictions = myTrades.filter(
    (t) => t.predicted_return_pct !== null && t.predicted_return_pct !== undefined
  );
  const avgPredictedPct =
    tradesWithPredictions.length > 0
      ? tradesWithPredictions.reduce((acc, t) => acc + Number(t.predicted_return_pct || 0), 0) /
        tradesWithPredictions.length
      : null;
  const avgActualOnPredicted =
    tradesWithPredictions.length > 0
      ? tradesWithPredictions.reduce((acc, t) => acc + t.returnPct, 0) /
        tradesWithPredictions.length
      : null;
  const totalEstFrictionUsd = myTrades.reduce((acc, t) => {
    const snap = (t.factor_snapshot || {}) as { est_cost_100_usd?: number };
    const unitCost = snap.est_cost_100_usd ?? 0.12;
    return acc + (t.stake_amount / 100) * unitCost;
  }, 0);

  const factorScorecard = useMemo(() => {
    const rules: {
      key: string;
      label: string;
      description: string;
      test: (snap: Record<string, unknown>) => boolean;
    }[] = [
      {
        key: "momentum_12_1",
        label: "Academic 12–1 Momentum (≥ +15%)",
        description: "Jegadeesh & Titman 12-month winners skipping the last 1 month",
        test: (s) => Number(s.momentum_12_1_pct ?? -999) >= 15,
      },
      {
        key: "superinvestor_13f",
        label: "Super-Investor 13F Overlap (1+ Legends)",
        description: "Held in official SEC Form 13F filings by low-turnover compounders",
        test: (s) => Number(s.superinvestor_count || 0) >= 1,
      },
      {
        key: "high_score",
        label: "High All-Year Score (≥ 75)",
        description: "Top composite consistency + seasonal + trend picks",
        test: (s) => Number(s.all_year_score || 0) >= 75,
      },
      {
        key: "strong_seasonal",
        label: "Strong Next-Month Seasonality (≥ 65% win)",
        description: "Entered right before a historically winning calendar month",
        test: (s) => Number(s.next_month_win_rate || 0) >= 65,
      },
      {
        key: "uptrend_ma",
        label: "Confirmed Uptrend (Above 50 & 200 MA)",
        description: "Price trading above both 50-day and 200-day moving averages",
        test: (s) => Boolean(s.above_ma50) && Boolean(s.above_ma200),
      },
      {
        key: "healthy_rsi",
        label: "Healthy Entry RSI (38–64)",
        description: "Bought in steady momentum without chasing overheated spikes",
        test: (s) => {
          const r = Number(s.rsi_14);
          return !Number.isNaN(r) && r >= 38 && r <= 64;
        },
      },
      {
        key: "high_90d_win",
        label: "90-Day Stress Win Rate ≥ 70%",
        description: "Positive in at least 70% of rolling 90-day windows over 5 years",
        test: (s) => Number(s.stress_win_rate_90d || 0) >= 70,
      },
      {
        key: "all_year_core",
        label: "All-Year Core Compounders (9+ mos up)",
        description: "Stocks historically positive in 9 or more calendar months",
        test: (s) => Number(s.positive_months_count || 0) >= 9,
      },
    ];

    return rules
      .map((rule) => {
        const matched = myTrades.filter((t) =>
          rule.test((t.factor_snapshot || {}) as Record<string, unknown>)
        );
        const count = matched.length;
        if (count === 0) {
          return {
            ...rule,
            count: 0,
            avgPredicted: null as number | null,
            avgActual: 0,
            avgAlpha: 0,
            winRate: 0,
          };
        }
        const preds = matched.filter((t) => t.predicted_return_pct != null);
        const avgPredicted =
          preds.length > 0
            ? preds.reduce((a, t) => a + Number(t.predicted_return_pct || 0), 0) / preds.length
            : null;
        const avgActual = matched.reduce((a, t) => a + t.returnPct, 0) / count;
        const avgAlpha = matched.reduce((a, t) => a + t.alphaVsSpy, 0) / count;
        const winRate = (matched.filter((t) => t.returnPct > 0).length / count) * 100;
        return { ...rule, count, avgPredicted, avgActual, avgAlpha, winRate };
      })
      .sort((a, b) => b.avgAlpha - a.avgAlpha);
  }, [myTrades]);

  // Friend Paper Portfolio Leaderboard vs SPY (R14: never fabricate 0.00% SPY when benchmark ref missing!)
  const leaderboard = useMemo(() => {
    const byUser = new Map<
      string,
      { name: string; tradesCount: number; stake: number; pnl: number; spyWeighted: number; allHaveSpyRef: boolean }
    >();
    for (const t of enriched) {
      const name = t.profiles?.display_name || t.profiles?.email || "Member";
      const cur = byUser.get(t.user_id) ?? {
        name,
        tradesCount: 0,
        stake: 0,
        pnl: 0,
        spyWeighted: 0,
        allHaveSpyRef: true,
      };
      cur.tradesCount += 1;
      cur.stake += t.stake_amount;
      cur.pnl += t.pnlUsd;
      if (t.spyReturnPct === null) {
        cur.allHaveSpyRef = false;
      } else {
        cur.spyWeighted += (t.stake_amount * t.spyReturnPct) / 100;
      }
      byUser.set(t.user_id, cur);
    }

    return Array.from(byUser.entries())
      .map(([uid, row]) => {
        const retPct = row.stake > 0 ? (row.pnl / row.stake) * 100 : 0;
        const spyPct: number | null = row.allHaveSpyRef && row.stake > 0 ? (row.spyWeighted / row.stake) * 100 : null;
        const vsSpy: number | null = spyPct !== null && Number.isFinite(retPct) ? retPct - spyPct : null;
        return {
          userId: uid,
          name: row.name,
          tradesCount: row.tradesCount,
          pnl: row.pnl,
          returnPct: retPct,
          spyPct,
          vsSpy,
        };
      })
      .sort((a, b) => b.returnPct - a.returnPct);
  }, [enriched]);

  return (
    <div className="space-y-6">
      {closeError && (
        <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {closeError}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Virtual Stress-Test Deployed</CardDescription>
            <CardTitle className="text-2xl">{formatCurrency(myTotalStake, 0)}</CardTitle>
            <p className="text-[11px] text-slate-500">
              Est. broker spread/fee cost: {formatCurrency(totalEstFrictionUsd)}
            </p>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Live Virtual Value &amp; P&amp;L</CardDescription>
            <CardTitle className={`text-2xl ${myTotalPnl >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
              {formatCurrency(myTotalPnl)} ({formatPercent(myReturnPct)})
            </CardTitle>
            <p className="text-[11px] text-slate-500">
              vs SPY:{" "}
              {myAlphaVsSpy !== null ? (
                <span className={myAlphaVsSpy >= 0 ? "text-emerald-400" : "text-amber-300"}>
                  {formatPercent(myAlphaVsSpy)}
                </span>
              ) : (
                <span className="text-slate-400">N/A</span>
              )}{" "}
              · vs QQQ:{" "}
              {myAlphaVsQqq !== null ? (
                <span className={myAlphaVsQqq >= 0 ? "text-emerald-400" : "text-amber-300"}>
                  {formatPercent(myAlphaVsQqq)}
                </span>
              ) : (
                <span className="text-slate-400">N/A</span>
              )}
              {spyReturn1yPct != null && qqqReturn1yPct != null && (
                <span className="block text-[10px] text-slate-500 mt-0.5">
                  1Y Benchmarks: SPY {formatPercent(spyReturn1yPct)} · QQQ {formatPercent(qqqReturn1yPct)}
                </span>
              )}
            </p>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Predicted vs Actual (90d Lab)</CardDescription>
            <CardTitle className="text-xl text-slate-100">
              {avgPredictedPct !== null ? formatPercent(avgPredictedPct) : "—"} →{" "}
              <span
                className={
                  (avgActualOnPredicted ?? 0) >= 0 ? "text-emerald-400" : "text-rose-400"
                }
              >
                {avgActualOnPredicted !== null ? formatPercent(avgActualOnPredicted) : "—"}
              </span>
            </CardTitle>
            <p className="text-[11px] text-slate-500">
              {tradesWithPredictions.length} tracked with saved factor snapshots
            </p>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Open Paper Positions</CardDescription>
            <CardTitle className="text-2xl">
              {myTrades.filter((t) => t.status === "open").length}
            </CardTitle>
            <p className="text-[11px] text-slate-500">
              <Link href="/discover" className="text-emerald-400 hover:underline">
                Launch $100 × 50 test →
              </Link>
            </p>
          </CardHeader>
        </Card>
      </div>

      {/* Scientific 90-Day Factor Validation Scorecard */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-sky-400" />
            90-Day Factor Prediction Scorecard (What Actually Predicts Winners?)
          </CardTitle>
          <CardDescription>
            Every time you launch a $100 stress test from Top 50 &amp; Radar, Stocker snapshots the exact
            factors behind that pick. Over 30–90 days, this table proves which factors truly beat SPY.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {tradesWithPredictions.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
              No factor-tracked stress tests yet. Go to{" "}
              <Link href="/discover" className="font-semibold text-emerald-400 hover:underline">
                Top 50 &amp; Radar
              </Link>{" "}
              and click <strong>$100 × All 50 (90d Stress Test)</strong> to start measuring prediction accuracy!
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead>
                  <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                    <th className="py-2.5 pr-3">Prediction Factor</th>
                    <th className="py-2.5 px-3">Stocks</th>
                    <th className="py-2.5 px-3">Predicted 90d</th>
                    <th className="py-2.5 px-3">Actual Live</th>
                    <th className="py-2.5 px-3">Win Rate</th>
                    <th className="py-2.5 pl-3">Alpha vs SPY</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {factorScorecard.map((row) => (
                    <tr key={row.key}>
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold text-slate-100">{row.label}</div>
                        <div className="text-[11px] text-slate-500">{row.description}</div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-300">{row.count}</td>
                      <td className="py-2.5 px-3 text-sky-300 font-medium">
                        {row.avgPredicted !== null ? formatPercent(row.avgPredicted) : "—"}
                      </td>
                      <td
                        className={`py-2.5 px-3 font-semibold ${
                          row.avgActual >= 0 ? "text-emerald-400" : "text-rose-400"
                        }`}
                      >
                        {row.count > 0 ? formatPercent(row.avgActual) : "—"}
                      </td>
                      <td className="py-2.5 px-3 text-slate-300">
                        {row.count > 0 ? `${row.winRate.toFixed(0)}%` : "—"}
                      </td>
                      <td className="py-2.5 pl-3">
                        {row.count > 0 ? (
                          <Badge variant={row.avgAlpha >= 0 ? "success" : "warning"}>
                            {formatPercent(row.avgAlpha)}
                          </Badge>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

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

                {/* Saved Buy Reason & Predicted vs Actual */}
                {(t.buy_reason || t.predicted_return_pct != null) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/60 px-3 py-2 text-xs">
                    <span className="text-slate-300">
                      <strong className="text-sky-300">Why bought:</strong>{" "}
                      {t.buy_reason || "Manual sandbox test"}
                    </span>
                    {t.predicted_return_pct != null && (
                      <span className="shrink-0 text-[11px] text-slate-400">
                        Predicted 90d:{" "}
                        <strong className="text-sky-300">
                          {formatPercent(Number(t.predicted_return_pct))}
                        </strong>{" "}
                        · Gap:{" "}
                        <strong
                          className={
                            t.returnPct - Number(t.predicted_return_pct) >= 0
                              ? "text-emerald-400"
                              : "text-amber-300"
                          }
                        >
                          {formatPercent(t.returnPct - Number(t.predicted_return_pct))}
                        </strong>
                      </span>
                    )}
                  </div>
                )}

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

      {/* Friend Paper Portfolio Leaderboard vs SPY (only shown when 2+ separate investors participate) */}
      {leaderboard.length >= 2 && (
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
                {leaderboard.map((row, idx) => (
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
                    <td className="py-3 px-3 text-sky-300">
                      {row.spyPct !== null ? formatPercent(row.spyPct) : "N/A"}
                    </td>
                    <td className="py-3 pl-3">
                      {row.vsSpy !== null ? (
                        <Badge variant={row.vsSpy >= 0 ? "success" : "warning"}>
                          <TrendingUp className="mr-1 h-3 w-3" />
                          {formatPercent(row.vsSpy)}
                        </Badge>
                      ) : (
                        <Badge variant="secondary">N/A</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
      )}
    </div>
  );
}
