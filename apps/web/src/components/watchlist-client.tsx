"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, Plus, Radio, Search, Trash2, TrendingDown, TrendingUp } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { SharedTicker, TickerVote } from "@/lib/types";
import {
  formatCurrency,
  formatPercent,
  getActionBadgeClasses,
  getActionLabel,
} from "@/lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

interface WatchlistClientProps {
  initialTickers: SharedTicker[];
  initialVotes: TickerVote[];
  previewMode: boolean;
}

const MAX_TICKERS = 50;

export function WatchlistClient({
  initialTickers,
  initialVotes,
  previewMode,
}: WatchlistClientProps) {
  const [tickers, setTickers] = useState<SharedTicker[]>(initialTickers);
  const [votes] = useState<TickerVote[]>(initialVotes);
  const [search, setSearch] = useState("");
  const [newSymbol, setNewSymbol] = useState("");
  const [newTag, setNewTag] = useState("");
  const [newThesis, setNewThesis] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [removingSymbol, setRemovingSymbol] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const channel = supabase
      .channel("shared-tickers-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "shared_tickers" },
        (payload) => {
          if (payload.eventType === "DELETE") {
            const oldRow = payload.old as { symbol?: string };
            setTickers((prev) => prev.filter((t) => t.symbol !== oldRow.symbol));
            return;
          }
          const updated = payload.new as SharedTicker;
          if (updated.status === "archived") {
            setTickers((prev) => prev.filter((t) => t.symbol !== updated.symbol));
            return;
          }
          setTickers((prev) => {
            const idx = prev.findIndex((t) => t.symbol === updated.symbol);
            if (idx === -1) return [updated, ...prev];
            const next = [...prev];
            next[idx] = updated;
            return next;
          });
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [previewMode]);

  const activeCount = tickers.filter((t) => t.status !== "archived").length;

  async function handleAddTicker(e: React.FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const sym = newSymbol.trim().toUpperCase();
    if (!sym) return;

    if (activeCount >= MAX_TICKERS && !tickers.some((t) => t.symbol === sym)) {
      setFeedback({
        type: "err",
        text: `Watchlist is at the hard single-stream limit of ${MAX_TICKERS} tickers.`,
      });
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/tickers/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol: sym,
          tag: newTag.trim() || undefined,
          initial_thesis: newThesis.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: "err", text: data.error || "Unable to add ticker." });
      } else {
        setFeedback({
          type: "ok",
          text: `${sym} validated and queued for background hydration.`,
        });
        setNewSymbol("");
        setNewTag("");
        setNewThesis("");
      }
    } catch {
      setFeedback({ type: "err", text: "Network error reaching /api/tickers/add." });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRemoveTicker(symbol: string) {
    const sym = symbol.toUpperCase();
    if (sym === "SPY") return;
    setFeedback(null);
    setRemovingSymbol(sym);

    if (previewMode) {
      setTickers((prev) => prev.filter((t) => t.symbol !== sym));
      setFeedback({ type: "ok", text: `Removed ${sym} from preview watchlist.` });
      setRemovingSymbol(null);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setRemovingSymbol(null);
      return;
    }

    const { error } = await supabase.rpc("archive_shared_ticker", { p_symbol: sym });
    setRemovingSymbol(null);
    if (error) {
      setFeedback({ type: "err", text: error.message || `Could not remove ${sym}.` });
      return;
    }

    setTickers((prev) => prev.filter((t) => t.symbol !== sym));
    setFeedback({
      type: "ok",
      text: `Removed ${sym} from Watchlist and freed 1 live stream slot. You can re-add it anytime.`,
    });
  }

  const filtered = tickers.filter((t) => {
    if (t.status === "archived") return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      t.symbol.toLowerCase().includes(q) ||
      (t.tag || "").toLowerCase().includes(q) ||
      (t.fundamentals?.company_name || "").toLowerCase().includes(q)
    );
  });

  function voteSummary(symbol: string) {
    const relevant = votes.filter((v) => v.symbol === symbol);
    const adds = relevant.filter((v) => v.vote === "add").length;
    const watches = relevant.filter((v) => v.vote === "watch").length;
    return `${adds} Add · ${watches} Watch`;
  }

  function deriveSuggestionNote(ticker: SharedTicker): { hold: string; reason: string } {
    const score = ticker.conviction_score ?? 50;
    const rsi = ticker.rsi_14;
    const above200 =
      ticker.last_price !== null && ticker.ma_200 !== null && ticker.last_price > ticker.ma_200;
    const seas = ticker.fundamentals?.monthly_seasonality;
    const posMos = seas?.positive_months_count ?? 0;

    let hold = "60–90d Hold";
    if (score >= 80) hold = "60–90d Core Trend";
    else if (score >= 65) hold = "30–60d Dip Accumulate";
    else if (score < 45) hold = "Avoid / Trim";
    else hold = "30d Watch / Wait";

    const parts: string[] = [];
    if (posMos >= 7) parts.push(`${posMos}/12 mos historically up`);
    if (above200) parts.push("above 200 MA");
    if (rsi !== null && rsi < 40) parts.push(`oversold RSI ${rsi.toFixed(0)}`);
    else if (rsi !== null && rsi <= 64) parts.push(`healthy RSI ${rsi.toFixed(0)}`);
    else if (rsi !== null && rsi > 68) parts.push(`hot RSI ${rsi.toFixed(0)}`);
    if (seas && seas.next_month_avg_pct > 1.5) {
      parts.push(`${seas.next_month_label} avg +${seas.next_month_avg_pct.toFixed(1)}%`);
    }
    const reason =
      parts.length > 0
        ? parts.slice(0, 3).join(" · ")
        : ticker.initial_thesis || "Click ticker for full playbook & thesis";
    return { hold, reason };
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Plus className="h-4 w-4 text-emerald-400" />
              Add Stock to Suggestion List
            </CardTitle>
            <CardDescription>
              Validated by the Python worker (Finnhub single-stream cap: {activeCount}/{MAX_TICKERS} active symbols).
            </CardDescription>
          </div>
          <Badge variant={activeCount >= MAX_TICKERS ? "danger" : "success"} className="w-fit gap-1.5">
            <Radio className="h-3 w-3" />
            {activeCount} / {MAX_TICKERS} Stream Slots
          </Badge>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleAddTicker} className="grid gap-3 md:grid-cols-12">
            <div className="md:col-span-2">
              <Input
                placeholder="Ticker (e.g. AAPL)"
                value={newSymbol}
                onChange={(e) => setNewSymbol(e.target.value.toUpperCase())}
                maxLength={12}
                required
              />
            </div>
            <div className="md:col-span-3">
              <Input
                placeholder="Tag (e.g. Core Cloud)"
                value={newTag}
                onChange={(e) => setNewTag(e.target.value)}
              />
            </div>
            <div className="md:col-span-5">
              <Input
                placeholder="1-sentence initial thesis (optional)"
                value={newThesis}
                onChange={(e) => setNewThesis(e.target.value)}
              />
            </div>
            <div className="md:col-span-2">
              <Button type="submit" className="w-full" disabled={submitting || !newSymbol.trim()}>
                <Plus className="h-4 w-4" />
                {submitting ? "Adding..." : "Add Ticker"}
              </Button>
            </div>
          </form>
          {feedback && (
            <p
              className={`mt-3 rounded-lg border px-3 py-2 text-xs ${
                feedback.type === "ok"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-300"
              }`}
            >
              {feedback.text}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Active Suggestion List</CardTitle>
            <CardDescription>
              Live prices via Supabase Realtime, approximate hold time, and why-buy data signals.
              Visit <Link href="/discover" className="text-emerald-400 hover:underline">Top 50 &amp; Radar</Link> to stress-test $100 across 50 stocks.
            </CardDescription>
          </div>
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-500" />
            <Input
              placeholder="Filter symbol or tag..."
              className="pl-8"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-xs uppercase tracking-wider text-slate-400">
                  <th className="py-3 pr-4">Symbol</th>
                  <th className="py-3 px-3">Live Price</th>
                  <th className="py-3 px-3">Day Change</th>
                  <th className="py-3 px-3">Conviction</th>
                  <th className="py-3 px-3">Approx Hold &amp; Why Buy</th>
                  <th className="py-3 px-3">14d RSI</th>
                  <th className="py-3 px-3">Traffic Lights</th>
                  <th className="py-3 px-3">Votes</th>
                  <th className="py-3 pl-3 text-right">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-slate-400">
                      No matching tickers yet. Add your first symbol above.
                    </td>
                  </tr>
                ) : (
                  filtered.map((ticker) => {
                    const price = ticker.last_price;
                    const prev = ticker.prev_close;
                    const changePct =
                      price !== null && prev !== null && prev > 0
                        ? ((price - prev) / prev) * 100
                        : null;
                    const label =
                      ticker.score_breakdown?.action_label ||
                      getActionLabel(ticker.conviction_score);

                    const lights = [
                      ticker.traffic_lights?.growing?.status,
                      ticker.traffic_lights?.profitable?.status,
                      ticker.traffic_lights?.safe_debt?.status,
                      ticker.traffic_lights?.fair_price?.status,
                    ];

                    return (
                      <tr key={ticker.symbol} className="hover:bg-slate-800/40 transition-colors">
                        <td className="py-3.5 pr-4">
                          <Link
                            href={`/ticker/${ticker.symbol}`}
                            className="group flex flex-col"
                          >
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-slate-100 group-hover:text-emerald-300">
                                {ticker.symbol}
                              </span>
                              {ticker.tag && (
                                <Badge variant="secondary" className="text-[10px]">
                                  {ticker.tag}
                                </Badge>
                              )}
                              {ticker.status === "hydrating" && (
                                <Badge variant="warning" className="text-[10px]">
                                  Hydrating
                                </Badge>
                              )}
                            </div>
                            <span className="text-xs text-slate-400">
                              {ticker.fundamentals?.company_name || ticker.initial_thesis || "View research →"}
                            </span>
                          </Link>
                        </td>
                        <td className="py-3.5 px-3 font-medium text-slate-100">
                          <div>{formatCurrency(price)}</div>
                          {ticker.extended_price !== null && (
                            <div className="text-[11px] text-slate-400">
                              Ext: {formatCurrency(ticker.extended_price)}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-3">
                          {changePct === null ? (
                            <span className="text-slate-500">—</span>
                          ) : (
                            <span
                              className={`inline-flex items-center gap-1 font-medium ${
                                changePct >= 0 ? "text-emerald-400" : "text-rose-400"
                              }`}
                            >
                              {changePct >= 0 ? (
                                <TrendingUp className="h-3.5 w-3.5" />
                              ) : (
                                <TrendingDown className="h-3.5 w-3.5" />
                              )}
                              {formatPercent(changePct)}
                            </span>
                          )}
                        </td>
                        <td className="py-3.5 px-3">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-slate-100">
                              {ticker.conviction_score !== null
                                ? `${Math.round(ticker.conviction_score)}`
                                : "—"}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${getActionBadgeClasses(
                                label
                              )}`}
                            >
                              {label}
                            </span>
                          </div>
                        </td>
                        <td className="py-3.5 px-3 max-w-[230px]">
                          {(() => {
                            const note = deriveSuggestionNote(ticker);
                            return (
                              <div>
                                <div className="text-xs font-semibold text-sky-300">{note.hold}</div>
                                <div className="text-[11px] text-slate-400 leading-snug">{note.reason}</div>
                              </div>
                            );
                          })()}
                        </td>
                        <td className="py-3.5 px-3 text-slate-300">
                          {ticker.rsi_14 !== null ? ticker.rsi_14.toFixed(1) : "—"}
                        </td>
                        <td className="py-3.5 px-3">
                          <div className="flex items-center gap-1.5" title="Growing / Profitable / Safe Debt / Fair Price">
                            {lights.map((status, i) => (
                              <span
                                key={i}
                                className={`h-2.5 w-2.5 rounded-full ${
                                  status === "green"
                                    ? "bg-emerald-400"
                                    : status === "yellow"
                                    ? "bg-amber-400"
                                    : status === "red"
                                    ? "bg-rose-400"
                                    : "bg-slate-600"
                                }`}
                              />
                            ))}
                          </div>
                        </td>
                        <td className="py-3.5 px-3 text-xs text-slate-400">
                          {voteSummary(ticker.symbol)}
                        </td>
                        <td className="py-3.5 pl-3 text-right">
                          {ticker.symbol === "SPY" ? (
                            <span
                              className="text-[11px] text-slate-500"
                              title="SPY stays active as the S&P 500 benchmark"
                            >
                              Benchmark
                            </span>
                          ) : (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={removingSymbol === ticker.symbol}
                              onClick={() => handleRemoveTicker(ticker.symbol)}
                              title={`Remove ${ticker.symbol} from Watchlist`}
                              className="h-8 px-2 text-slate-400 hover:bg-rose-500/10 hover:text-rose-400"
                            >
                              {removingSymbol === ticker.symbol ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                              <span className="sr-only">Remove {ticker.symbol}</span>
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
