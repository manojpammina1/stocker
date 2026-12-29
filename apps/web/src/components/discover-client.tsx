"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Building2,
  Calendar,
  Check,
  Compass,
  ExternalLink,
  Flame,
  FlaskConical,
  Loader2,
  Plus,
  Rocket,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type {
  IpoCalendarItem,
  MarketRadarEvent,
  Profile,
  SeasonalTop50Pick,
} from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatCurrency, formatPercent } from "@/lib/utils";

interface DiscoverClientProps {
  profile: Profile;
  top50: SeasonalTop50Pick[];
  radarEvents: MarketRadarEvent[];
  ipoItems: IpoCalendarItem[];
  watchlistSymbols: string[];
  openSandboxSymbols: string[];
  spyPrice: number;
  previewMode: boolean;
}

const MONTH_OPTIONS = [
  { num: 0, label: "All-Year Rank" },
  { num: 1, label: "Jan" },
  { num: 2, label: "Feb" },
  { num: 3, label: "Mar" },
  { num: 4, label: "Apr" },
  { num: 5, label: "May" },
  { num: 6, label: "Jun" },
  { num: 7, label: "Jul" },
  { num: 8, label: "Aug" },
  { num: 9, label: "Sep" },
  { num: 10, label: "Oct" },
  { num: 11, label: "Nov" },
  { num: 12, label: "Dec" },
];

const BUCKET_LABELS: Record<string, string> = {
  all: "All 50 Picks",
  crisis_hedge: "Gold, Bonds & Defense",
  all_year_core: "All-Year Core",
  ai_momentum: "AI & Semis",
  q1_jan_winner: "Q1 / Jan Winners",
  spring_growth: "Spring Growth",
  summer_travel: "Summer & Energy",
  q4_holiday: "Q4 Holiday",
  defensive_hedge: "Defensive",
};

export function DiscoverClient({
  profile,
  top50,
  radarEvents,
  ipoItems,
  watchlistSymbols,
  openSandboxSymbols,
  spyPrice,
  previewMode,
}: DiscoverClientProps) {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<"top50" | "radar" | "ipos">("top50");
  const [bucketFilter, setBucketFilter] = useState<string>("all");
  const [selectedMonth, setSelectedMonth] = useState<number>(0);
  const [radarFilter, setRadarFilter] = useState<string>("all");
  const [watchedSet, setWatchedSet] = useState<Set<string>>(
    () => new Set(watchlistSymbols.map((s) => s.toUpperCase()))
  );
  const [sandboxSet, setSandboxSet] = useState<Set<string>>(
    () => new Set(openSandboxSymbols.map((s) => s.toUpperCase()))
  );
  const [busySym, setBusySym] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const filteredTop50 = useMemo(() => {
    const base =
      bucketFilter === "all"
        ? [...top50]
        : top50.filter((p) => p.season_bucket === bucketFilter);

    if (selectedMonth > 0) {
      base.sort((a, b) => {
        const am = a.monthly_seasonality?.find((m) => m.month === selectedMonth)?.avg_pct ?? -99;
        const bm = b.monthly_seasonality?.find((m) => m.month === selectedMonth)?.avg_pct ?? -99;
        return bm - am;
      });
    } else {
      base.sort((a, b) => a.rank - b.rank);
    }
    return base;
  }, [top50, bucketFilter, selectedMonth]);

  const filteredRadar = useMemo(() => {
    if (radarFilter === "all") return radarEvents;
    if (radarFilter === "jumps") return radarEvents.filter((e) => e.event_kind === "mover_jump" || e.event_kind === "volume_surge");
    if (radarFilter === "drops") return radarEvents.filter((e) => e.event_kind === "mover_drop");
    if (radarFilter === "news") return radarEvents.filter((e) => e.event_kind === "breaking_news");
    if (radarFilter === "ipo") return radarEvents.filter((e) => e.event_kind === "ipo_buzz");
    return radarEvents;
  }, [radarEvents, radarFilter]);

  async function addToWatchlist(symbol: string, tag?: string) {
    const clean = symbol.toUpperCase();
    setBusySym(`watch:${clean}`);
    setBanner(null);
    try {
      const resp = await fetch("/api/tickers/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol: clean,
          tag: tag || "Discover Pick",
          initial_thesis: "Added from Stocker Discover & Market Radar",
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setBanner(data.error || `Could not add ${clean} to Watchlist.`);
      } else {
        setWatchedSet((prev) => new Set(prev).add(clean));
        setBanner(`${clean} added to your live Watchlist — hydrating live price, Beginner Card & Earnings Playbook!`);
      }
    } catch {
      setBanner(`Network error adding ${clean}.`);
    } finally {
      setBusySym(null);
    }
  }

  async function testInSandbox90d(pick: SeasonalTop50Pick) {
    const clean = pick.symbol.toUpperCase();
    if (!pick.last_price || pick.last_price <= 0) return;
    setBusySym(`sandbox:${clean}`);
    setBanner(null);
    if (previewMode) {
      setSandboxSet((prev) => new Set(prev).add(clean));
      setBanner(`Preview mode: $100 90-day stress test opened for ${clean}.`);
      setBusySym(null);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setBusySym(null);
      return;
    }

    const { error } = await supabase.from("virtual_trades").insert({
      user_id: profile.id,
      symbol: clean,
      entry_price: pick.last_price,
      stake_amount: 100,
      profit_target_pct: 15,
      stop_loss_pct: 8,
      target_hold_days: pick.suggested_hold_days || 90,
      spy_entry_price: spyPrice,
      predicted_return_pct: pick.expected_90d_return_pct ?? null,
      buy_reason: pick.buy_reason || pick.rationale || null,
      factor_snapshot: {
        ...(pick.factor_scores || {}),
        momentum_12_1_pct: pick.momentum_12_1_pct ?? pick.factor_scores?.momentum_12_1_pct ?? null,
        superinvestor_count: pick.superinvestor_count ?? pick.factor_scores?.superinvestor_count ?? 0,
        quality_momentum_score: pick.quality_momentum_score ?? pick.factor_scores?.quality_momentum_score ?? null,
      },
      status: "open",
    });

    setBusySym(null);
    if (error) {
      setBanner(error.message);
      return;
    }
    setSandboxSet((prev) => new Set(prev).add(clean));
    setBanner(
      `Opened $100 stress-test trade on ${clean} (${pick.hold_window_label || "90d"}, expected ${formatPercent(
        pick.expected_90d_return_pct
      )}). Track prediction accuracy in 90d Sandbox Lab!`
    );
  }

  async function start90DaySandboxBatch(count: number, stakeUsd: number = 100) {
    const candidates = filteredTop50
      .filter((p) => p.last_price && p.last_price > 0 && !sandboxSet.has(p.symbol.toUpperCase()))
      .slice(0, count);

    if (candidates.length === 0) {
      setBanner("All selected picks are already open in your 90-Day Sandbox Lab!");
      return;
    }

    setBatchBusy(true);
    setBanner(null);
    if (previewMode) {
      setBanner(`Preview mode: Simulated $${stakeUsd} × ${candidates.length} stress test.`);
      setBatchBusy(false);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setBatchBusy(false);
      return;
    }

    const rows = candidates.map((p) => ({
      user_id: profile.id,
      symbol: p.symbol.toUpperCase(),
      entry_price: p.last_price,
      stake_amount: stakeUsd,
      profit_target_pct: 15,
      stop_loss_pct: 8,
      target_hold_days: 90,
      spy_entry_price: spyPrice,
      predicted_return_pct: p.expected_90d_return_pct ?? null,
      buy_reason: p.buy_reason || p.rationale || null,
      factor_snapshot: {
        ...(p.factor_scores || {}),
        momentum_12_1_pct: p.momentum_12_1_pct ?? p.factor_scores?.momentum_12_1_pct ?? null,
        superinvestor_count: p.superinvestor_count ?? p.factor_scores?.superinvestor_count ?? 0,
        quality_momentum_score: p.quality_momentum_score ?? p.factor_scores?.quality_momentum_score ?? null,
      },
      status: "open",
    }));

    const { error } = await supabase.from("virtual_trades").insert(rows);
    setBatchBusy(false);
    if (error) {
      setBanner(error.message);
      return;
    }

    setSandboxSet((prev) => {
      const next = new Set(prev);
      candidates.forEach((c) => next.add(c.symbol.toUpperCase()));
      return next;
    });
    const totalCost = candidates.length * stakeUsd;
    setBanner(
      `Started 90-day Stress Test: $${stakeUsd} each × ${candidates.length} stocks ($${totalCost.toLocaleString()} total) with exact buy reasons & prediction factors saved!`
    );
    router.refresh();
  }

  return (
    <div className="space-y-6">
      {/* Top Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("top50")}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-4 py-2 text-sm font-semibold transition-colors ${
              activeTab === "top50"
                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
            }`}
          >
            <Compass className="h-4 w-4" />
            Top 50 All-Year &amp; Seasonal ({top50.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("radar")}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-4 py-2 text-sm font-semibold transition-colors ${
              activeTab === "radar"
                ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
                : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
            }`}
          >
            <Flame className="h-4 w-4" />
            Market-Wide Radar ({radarEvents.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("ipos")}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-4 py-2 text-sm font-semibold transition-colors ${
              activeTab === "ipos"
                ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
            }`}
          >
            <Rocket className="h-4 w-4" />
            Upcoming IPOs ({ipoItems.length})
          </button>
        </div>

        {activeTab === "top50" && top50.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => start90DaySandboxBatch(10, 100)}
              disabled={batchBusy}
              size="sm"
              variant="outline"
            >
              <FlaskConical className="h-4 w-4" />
              $100 × Top 10 (90d)
            </Button>
            <Button
              onClick={() => start90DaySandboxBatch(50, 100)}
              disabled={batchBusy}
              size="sm"
            >
              {batchBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FlaskConical className="h-4 w-4" />
              )}
              $100 × All {filteredTop50.length} (90d Stress Test)
            </Button>
          </div>
        )}
      </div>

      {banner && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          <span>{banner}</span>
          <Link href="/sandbox" className="font-semibold text-emerald-300 hover:underline">
            Open Sandbox →
          </Link>
        </div>
      )}

      {/* TAB 1: TOP 50 ALL-YEAR & SEASONAL SCREENER */}
      {activeTab === "top50" && (
        <Card>
          <CardHeader className="space-y-4">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-emerald-400" />
                Top 50 All-Year &amp; Seasonal Stock Suggestions (Deterministic 5Y History)
              </CardTitle>
              <CardDescription>
                Ranked across 11 sectors by 12-month consistency, upcoming-month seasonal win rate,
                trend strength, and entry RSI. Click any calendar month to find the best historical winners for that month,
                or test them risk-free in your 90-day Sandbox!
              </CardDescription>
            </div>

            {/* Season Bucket Filter Pills */}
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(BUCKET_LABELS).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setBucketFilter(key)}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    bucketFilter === key
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                      : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* 12-Month Calendar Selector */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mr-1">
                Sort by Month:
              </span>
              {MONTH_OPTIONS.map((m) => (
                <button
                  key={m.num}
                  type="button"
                  onClick={() => setSelectedMonth(m.num)}
                  className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                    selectedMonth === m.num
                      ? "border-sky-500/60 bg-sky-500/15 text-sky-300"
                      : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </CardHeader>

          <CardContent>
            {filteredTop50.length === 0 ? (
              <div className="py-12 text-center text-sm text-slate-400">
                Top 50 seasonal screener is populating from your 24/7 worker — refresh in a minute!
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                      <th className="py-2.5 pr-3">#</th>
                      <th className="py-2.5 px-3">Stock &amp; Hold Time</th>
                      <th className="py-2.5 px-3">Why Buy (Data Reason)</th>
                      <th className="py-2.5 px-3">Price &amp; Score</th>
                      <th className="py-2.5 px-3">
                        {selectedMonth > 0
                          ? `${MONTH_OPTIONS[selectedMonth].label} Edge`
                          : "$100 → 90d Stress Test"}
                      </th>
                      <th className="py-2.5 px-3">12-Month Strip</th>
                      <th className="py-2.5 pl-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {filteredTop50.map((pick, idx) => {
                      const sym = pick.symbol.toUpperCase();
                      const isWatched = watchedSet.has(sym);
                      const isInSandbox = sandboxSet.has(sym);
                      const monthData =
                        selectedMonth > 0
                          ? pick.monthly_seasonality?.find((m) => m.month === selectedMonth)
                          : null;

                      return (
                        <tr key={sym} className="hover:bg-slate-900/60">
                          <td className="py-3 pr-3 font-bold text-slate-400">
                            #{selectedMonth > 0 ? idx + 1 : pick.rank}
                          </td>
                          <td className="py-3 px-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {isWatched ? (
                                <Link
                                  href={`/ticker/${sym}`}
                                  className="font-bold text-emerald-300 hover:underline"
                                >
                                  {sym}
                                </Link>
                              ) : (
                                <span className="font-bold text-slate-100">{sym}</span>
                              )}
                              <Badge variant="secondary" className="text-[10px]">
                                {BUCKET_LABELS[pick.season_bucket] || pick.season_bucket}
                              </Badge>
                              {(pick.superinvestor_count ?? 0) > 0 && (
                                <Badge
                                  variant="warning"
                                  className="text-[10px]"
                                  title={(pick.superinvestor_names ?? []).join(", ")}
                                >
                                  <Building2 className="mr-0.5 h-2.5 w-2.5" />
                                  {pick.superinvestor_count}/6 13F
                                </Badge>
                              )}
                            </div>
                            <div className="text-xs text-slate-400 truncate max-w-[190px]">
                              {pick.company_name}
                            </div>
                            <div className="mt-0.5 text-[11px] font-medium text-sky-300">
                              Hold: {pick.hold_window_label || `${pick.suggested_hold_days || 60}d`}
                            </div>
                          </td>
                          <td className="py-3 px-3 max-w-[260px]">
                            <p className="text-xs leading-snug text-slate-300">
                              {pick.buy_reason || pick.rationale || "Deterministic multi-factor pick."}
                            </p>
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-semibold text-slate-100">
                              {formatCurrency(pick.last_price)}{" "}
                              <span
                                className={`text-[11px] font-normal ${
                                  (pick.change_1d_pct ?? 0) >= 0 ? "text-emerald-400" : "text-rose-400"
                                }`}
                              >
                                {formatPercent(pick.change_1d_pct)}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-400">
                              Score <strong className="text-slate-200">{Math.round(pick.all_year_score)}</strong>/100 ·{" "}
                              {pick.positive_months_count}/12 mos up
                            </div>
                            {pick.momentum_12_1_pct != null && (
                              <div className="text-[10px] text-sky-300">
                                12–1 Mom: {formatPercent(pick.momentum_12_1_pct)}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            {monthData ? (
                              <div>
                                <div
                                  className={`font-bold ${
                                    monthData.avg_pct >= 0 ? "text-emerald-400" : "text-rose-400"
                                  }`}
                                >
                                  {formatPercent(monthData.avg_pct)}
                                </div>
                                <div className="text-[11px] text-slate-400">
                                  {monthData.win_rate.toFixed(0)}% win rate
                                </div>
                              </div>
                            ) : pick.expected_90d_return_pct == null ? (
                              <div className="text-[11px] text-slate-400">
                                Insufficient 90d history (&lt;68 sessions)
                              </div>
                            ) : (
                              <div className="space-y-0.5">
                                <div className="text-xs font-semibold">
                                  <span
                                    className={
                                      pick.expected_90d_return_pct >= 0
                                        ? "text-emerald-400"
                                        : "text-rose-400"
                                    }
                                  >
                                    Est: ${(100 * (1 + pick.expected_90d_return_pct / 100)).toFixed(0)} (
                                    {formatPercent(pick.expected_90d_return_pct)})
                                  </span>
                                </div>
                                <div className="text-[11px] text-rose-300/90">
                                  Worst 90d:{" "}
                                  {pick.stress_worst_90d_pct != null
                                    ? `$${(100 * (1 + pick.stress_worst_90d_pct / 100)).toFixed(0)} (${formatPercent(pick.stress_worst_90d_pct)})`
                                    : "N/A"}
                                </div>
                                <div className="text-[10px] text-slate-500">
                                  {pick.stress_win_rate_90d != null
                                    ? `${pick.stress_win_rate_90d.toFixed(0)}% 90d win`
                                    : "N/A win"}{" "}
                                  · Est cost ${(pick.factor_scores?.est_cost_100_usd ?? 0.12).toFixed(2)}
                                </div>
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-0.5" title="Jan through Dec historical monthly average">
                              {(pick.monthly_seasonality ?? []).map((m) => (
                                <span
                                  key={m.month}
                                  title={`${m.label}: ${m.avg_pct >= 0 ? "+" : ""}${m.avg_pct}% (${m.win_rate}% up)`}
                                  className={`h-4 w-2 rounded-sm ${
                                    m.avg_pct >= 2.0
                                      ? "bg-emerald-400"
                                      : m.avg_pct > 0
                                      ? "bg-emerald-500/45"
                                      : m.avg_pct <= -1.5
                                      ? "bg-rose-500"
                                      : "bg-rose-500/45"
                                  } ${selectedMonth === m.month ? "ring-2 ring-sky-300" : ""}`}
                                />
                              ))}
                            </div>
                          </td>
                          <td className="py-3 pl-3 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <Button
                                size="sm"
                                variant={isInSandbox ? "secondary" : "default"}
                                disabled={isInSandbox || busySym === `sandbox:${sym}`}
                                onClick={() => testInSandbox90d(pick)}
                                className="h-7 px-2.5 text-xs"
                              >
                                {isInSandbox ? (
                                  <>
                                    <Check className="h-3 w-3" /> In Sandbox
                                  </>
                                ) : busySym === `sandbox:${sym}` ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <>
                                    <FlaskConical className="h-3 w-3" /> $100 Test
                                  </>
                                )}
                              </Button>

                              <Button
                                size="sm"
                                variant="outline"
                                disabled={isWatched || busySym === `watch:${sym}`}
                                onClick={() => addToWatchlist(sym, BUCKET_LABELS[pick.season_bucket])}
                                className="h-7 px-2.5 text-xs"
                              >
                                {isWatched ? (
                                  "Watched"
                                ) : busySym === `watch:${sym}` ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <>
                                    <Plus className="h-3 w-3" /> Watch
                                  </>
                                )}
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 2: MARKET-WIDE RADAR (MOVERS, CEO SHOCKS, VIRAL SQUEEZES, IPO BUZZ) */}
      {activeTab === "radar" && (
        <Card>
          <CardHeader className="space-y-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Flame className="h-4 w-4 text-amber-400" />
                Market-Wide Event &amp; Mover Radar (Beyond Your Watchlist)
              </CardTitle>
              <CardDescription>
                Catches unusual stock jumps (GameStop-style surges), sudden drops, CEO/legal shocks,
                and private AI IPO news (Anthropic, OpenAI, SpaceX) across the entire market without
                using up your 50 live Watchlist slots.
              </CardDescription>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {[
                { key: "all", label: "All Radar Events" },
                { key: "jumps", label: "Unusual Jumps & Volume" },
                { key: "drops", label: "Sudden Drops" },
                { key: "news", label: "CEO / Breaking News" },
                { key: "ipo", label: "IPO Buzz (Anthropic / AI)" },
              ].map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setRadarFilter(f.key)}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    radarFilter === f.key
                      ? "border-amber-500/60 bg-amber-500/15 text-amber-300"
                      : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {filteredRadar.length === 0 ? (
              <div className="py-10 text-center text-sm text-slate-400">
                No market-wide events match this filter yet — your worker scans every 2 hours.
              </div>
            ) : (
              filteredRadar.map((ev) => {
                const sym = ev.symbol?.toUpperCase() || null;
                const isWatched = sym ? watchedSet.has(sym) : false;
                const isRisk = ev.category === "urgent_risk" || ev.event_kind === "mover_drop";
                const isIpo = ev.event_kind === "ipo_buzz";

                return (
                  <div
                    key={ev.id}
                    className={`rounded-xl border p-4 space-y-2 ${
                      isRisk
                        ? "border-rose-500/30 bg-rose-500/5"
                        : isIpo
                        ? "border-sky-500/30 bg-sky-500/5"
                        : "border-slate-800 bg-slate-950/70"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {sym && (
                          <Badge variant="secondary" className="font-bold">
                            {sym}
                          </Badge>
                        )}
                        <Badge
                          variant={
                            isRisk ? "danger" : isIpo ? "default" : "success"
                          }
                        >
                          {ev.event_kind === "mover_jump" && (
                            <TrendingUp className="mr-1 h-3 w-3" />
                          )}
                          {ev.event_kind === "mover_drop" && (
                            <TrendingDown className="mr-1 h-3 w-3" />
                          )}
                          {ev.event_kind === "ipo_buzz" && (
                            <Rocket className="mr-1 h-3 w-3" />
                          )}
                          {ev.event_kind === "breaking_news" && (
                            <AlertTriangle className="mr-1 h-3 w-3" />
                          )}
                          {ev.event_kind.replace("_", " ")} · Sev {ev.severity_score}/10
                        </Badge>
                        {ev.change_pct !== null && (
                          <span
                            className={`text-xs font-bold ${
                              ev.change_pct >= 0 ? "text-emerald-400" : "text-rose-400"
                            }`}
                          >
                            {formatPercent(ev.change_pct)}
                          </span>
                        )}
                        <span className="text-[11px] text-slate-500">
                          {ev.source || "Market Radar"}
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        {sym && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isWatched || busySym === `watch:${sym}`}
                            onClick={() => addToWatchlist(sym, "Market Radar")}
                            className="h-7 px-2.5 text-xs"
                          >
                            {isWatched ? "In Watchlist" : "+ Watch"}
                          </Button>
                        )}
                        {ev.url && (
                          <a
                            href={ev.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:underline"
                          >
                            Source <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                    </div>

                    <div className="text-sm font-semibold text-slate-100">{ev.headline}</div>
                    {ev.ai_summary && (
                      <p className="text-xs leading-relaxed text-slate-300">{ev.ai_summary}</p>
                    )}
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 3: UPCOMING IPO CALENDAR */}
      {activeTab === "ipos" && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Rocket className="h-4 w-4 text-sky-400" />
              Upcoming &amp; Recent US IPO Calendar (Next 60 Days)
            </CardTitle>
            <CardDescription>
              Live IPO filings and scheduled listings synced from your 24/7 worker.
              Major private AI IPO rumors (e.g., Anthropic, SpaceX) also surface in the Market-Wide Radar tab.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {ipoItems.length === 0 ? (
              <div className="py-10 text-center text-sm text-slate-400">
                No upcoming IPO listings cached yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                      <th className="py-2.5 pr-3">Date</th>
                      <th className="py-2.5 px-3">Company</th>
                      <th className="py-2.5 px-3">Symbol</th>
                      <th className="py-2.5 px-3">Exchange</th>
                      <th className="py-2.5 px-3">Price Range</th>
                      <th className="py-2.5 pl-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {ipoItems.map((ipo) => (
                      <tr key={ipo.id}>
                        <td className="py-3 pr-3 text-xs font-medium text-slate-300">
                          <span className="inline-flex items-center gap-1">
                            <Calendar className="h-3.5 w-3.5 text-sky-400" />
                            {ipo.ipo_date || "TBD"}
                          </span>
                        </td>
                        <td className="py-3 px-3 font-semibold text-slate-100">
                          {ipo.company_name}
                        </td>
                        <td className="py-3 px-3">
                          {ipo.symbol ? (
                            <Badge variant="secondary">{ipo.symbol}</Badge>
                          ) : (
                            <span className="text-xs text-slate-500">TBD</span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-xs text-slate-300">{ipo.exchange || "—"}</td>
                        <td className="py-3 px-3 text-xs text-slate-300">
                          {ipo.price_range ? `$${ipo.price_range}` : "—"}
                        </td>
                        <td className="py-3 pl-3">
                          <Badge variant={ipo.status === "priced" ? "success" : "warning"}>
                            {ipo.status || "expected"}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
