"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  BookOpen,
  Building2,
  Calculator,
  Check,
  FlaskConical,
  Loader2,
  Plus,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { Profile, SeasonalTop50Pick, SuperInvestorHolding } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatCurrency, formatPercent } from "@/lib/utils";

interface StrategyClientProps {
  profile: Profile;
  top50: SeasonalTop50Pick[];
  holdings: SuperInvestorHolding[];
  vooPrice: number;
  spyPrice: number;
  watchlistSymbols: string[];
  previewMode: boolean;
}

const BUDGET_PRESETS = [250, 500, 1000, 2000];
const SPLIT_PRESETS = [
  { key: "70_30", label: "70% Core / 30% Satellite (Recommended)", corePct: 70 },
  { key: "80_20", label: "80% Core / 20% Satellite (Conservative)", corePct: 80 },
  { key: "60_40", label: "60% Core / 40% Satellite (Growth Tilt)", corePct: 60 },
];

const ETF_SYMBOLS = new Set(["SPY", "VOO", "QQQ"]);

function simulateDcaSeries(monthlyBudget: number, corePct: number) {
  const rCash = 0.04 / 12;
  const rSpy = 0.10 / 12;
  // Conservative blended model: Core at 10% hist avg + Satellite Quality-Momentum-13F at 13.5%
  const satPct = (100 - corePct) / 100;
  const rBlended = ((corePct / 100) * 0.10 + satPct * 0.135) / 12;

  let cashBal = 0;
  let spyBal = 0;
  let coreSatBal = 0;
  let contrib = 0;

  const points: {
    month: number;
    label: string;
    contributed: number;
    cash: number;
    sp500: number;
    coreSat: number;
  }[] = [];

  for (let m = 1; m <= 60; m++) {
    contrib += monthlyBudget;
    cashBal = (cashBal + monthlyBudget) * (1 + rCash);
    spyBal = (spyBal + monthlyBudget) * (1 + rSpy);
    coreSatBal = (coreSatBal + monthlyBudget) * (1 + rBlended);

    if (m === 1 || m % 3 === 0) {
      const yr = Math.floor(m / 12);
      const mo = m % 12;
      const label = mo === 0 ? `Yr ${yr}` : m < 12 ? `M${m}` : `Y${yr}M${mo}`;
      points.push({
        month: m,
        label,
        contributed: Math.round(contrib),
        cash: Math.round(cashBal),
        sp500: Math.round(spyBal),
        coreSat: Math.round(coreSatBal),
      });
    }
  }
  return points;
}

export function StrategyClient({
  profile,
  top50,
  holdings,
  vooPrice,
  spyPrice,
  watchlistSymbols,
  previewMode,
}: StrategyClientProps) {
  const router = useRouter();
  const [monthlyBudget, setMonthlyBudget] = useState<number>(500);
  const [corePct, setCorePct] = useState<number>(70);
  const [selectedManager, setSelectedManager] = useState<string>("all");
  const [watchedSet, setWatchedSet] = useState<Set<string>>(
    () => new Set(watchlistSymbols.map((s) => s.toUpperCase()))
  );
  const [simBusy, setSimBusy] = useState(false);
  const [watchBusy, setWatchBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const safeBudget = Math.max(50, Number(monthlyBudget) || 500);
  const coreUsd = Math.round((safeBudget * corePct) / 100);
  const satelliteUsd = safeBudget - coreUsd;

  // Pick top 3 concentrated Quality + 12-1 Momentum + Super-Investor 13F satellite stocks
  const topSatellites = useMemo(() => {
    const individuals = top50.filter((p) => !ETF_SYMBOLS.has(p.symbol.toUpperCase()));
    const ranked = [...individuals].sort((a, b) => {
      const aq = a.quality_momentum_score ?? a.all_year_score;
      const bq = b.quality_momentum_score ?? b.all_year_score;
      return bq - aq;
    });
    const count = safeBudget >= 1000 ? 4 : 3;
    const picked = ranked.slice(0, count);
    const perStock = picked.length > 0 ? Math.round(satelliteUsd / picked.length) : 0;
    return picked.map((p) => ({
      ...p,
      allocUsd: perStock,
      estShares: p.last_price && p.last_price > 0 ? perStock / p.last_price : 0,
    }));
  }, [top50, safeBudget, satelliteUsd]);

  const dcaSeries = useMemo(
    () => simulateDcaSeries(safeBudget, corePct),
    [safeBudget, corePct]
  );
  const y1 = dcaSeries.find((p) => p.month === 12);
  const y3 = dcaSeries.find((p) => p.month === 36);
  const y5 = dcaSeries.find((p) => p.month === 60);

  // Build Super-Investor 13F Consensus Overlap table
  const managers = useMemo(() => {
    const names = Array.from(new Set(holdings.map((h) => `${h.manager_name} (${h.fund_name})`)));
    return names.sort();
  }, [holdings]);

  const consensusRows = useMemo(() => {
    const bySym = new Map<
      string,
      {
        symbol: string;
        issuer: string;
        funds: string[];
        weights: number[];
        latestFiling: string | null;
      }
    >();

    for (const h of holdings) {
      const sym = h.symbol.toUpperCase();
      const label = `${h.manager_name} (${h.fund_name})`;
      const cur = bySym.get(sym) ?? {
        symbol: sym,
        issuer: h.issuer_name,
        funds: [],
        weights: [],
        latestFiling: h.filing_date,
      };
      if (!cur.funds.includes(label)) {
        cur.funds.push(label);
        cur.weights.push(Number(h.portfolio_weight_pct || 0));
      }
      if (h.filing_date && (!cur.latestFiling || h.filing_date > cur.latestFiling)) {
        cur.latestFiling = h.filing_date;
      }
      bySym.set(sym, cur);
    }

    return Array.from(bySym.values())
      .map((r) => ({
        ...r,
        avgWeight:
          r.weights.length > 0
            ? r.weights.reduce((a, b) => a + b, 0) / r.weights.length
            : 0,
      }))
      .sort((a, b) => b.funds.length - a.funds.length || b.avgWeight - a.avgWeight);
  }, [holdings]);

  const filteredManagerHoldings = useMemo(() => {
    if (selectedManager === "all") return [];
    return holdings
      .filter((h) => `${h.manager_name} (${h.fund_name})` === selectedManager)
      .sort((a, b) => Number(b.portfolio_weight_pct) - Number(a.portfolio_weight_pct));
  }, [holdings, selectedManager]);

  async function addToWatchlist(symbol: string, tag: string) {
    const clean = symbol.toUpperCase();
    setWatchBusy(clean);
    setBanner(null);
    try {
      const resp = await fetch("/api/tickers/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol: clean,
          tag,
          initial_thesis: "Added from Monthly Strategy & SEC 13F Consensus",
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setBanner(data.error || `Could not add ${clean}.`);
      } else {
        setWatchedSet((prev) => new Set(prev).add(clean));
        setBanner(`${clean} added to your Suggestion List and queued for live hydration!`);
      }
    } catch {
      setBanner(`Network error adding ${clean}.`);
    } finally {
      setWatchBusy(null);
    }
  }

  async function simulateMonthlyPlanInSandbox() {
    setSimBusy(true);
    setBanner(null);
    if (previewMode) {
      setBanner(`Preview mode: Simulated $${safeBudget} monthly plan in Sandbox.`);
      setSimBusy(false);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setSimBusy(false);
      return;
    }

    const rows: Record<string, unknown>[] = [
      {
        user_id: profile.id,
        symbol: "VOO",
        entry_price: vooPrice,
        stake_amount: coreUsd,
        profit_target_pct: 25,
        stop_loss_pct: 15,
        target_hold_days: 365,
        spy_entry_price: spyPrice,
        predicted_return_pct: 10.0,
        buy_reason: `Monthly Core DCA (${corePct}% of $${safeBudget}/mo) — long-term S&P 500 compounding core.`,
        factor_snapshot: { strategy: "monthly_core_dca", all_year_score: 80 },
        status: "open",
      },
      ...topSatellites
        .filter((s) => s.last_price && s.last_price > 0 && s.allocUsd > 0)
        .map((s) => ({
          user_id: profile.id,
          symbol: s.symbol.toUpperCase(),
          entry_price: s.last_price,
          stake_amount: s.allocUsd,
          profit_target_pct: 25,
          stop_loss_pct: 8,
          target_hold_days: 180,
          spy_entry_price: spyPrice,
          predicted_return_pct: s.expected_90d_return_pct ?? 8.0,
          buy_reason: `Monthly Satellite (${100 - corePct}% sleeve): ${
            s.buy_reason || s.rationale || "Top Quality + 12-1 Momentum pick"
          }`,
          factor_snapshot: {
            ...(s.factor_scores || {}),
            momentum_12_1_pct: s.momentum_12_1_pct,
            superinvestor_count: s.superinvestor_count ?? 0,
            quality_momentum_score: s.quality_momentum_score,
            strategy: "monthly_satellite_qm13f",
          },
          status: "open",
        })),
    ];

    const { error } = await supabase.from("virtual_trades").insert(rows);
    setSimBusy(false);
    if (error) {
      setBanner(error.message);
      return;
    }
    setBanner(
      `Simulated this month's $${safeBudget} Core-Satellite plan (${rows.length} positions) in your Sandbox Lab!`
    );
    router.refresh();
  }

  return (
    <div className="space-y-6">
      {banner && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          <span>{banner}</span>
          <Link href="/sandbox" className="font-semibold text-emerald-300 hover:underline">
            View in 90d Sandbox Lab →
          </Link>
        </div>
      )}

      {/* 1. Monthly Budget & Core-Satellite Configurator */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Calculator className="h-4 w-4 text-emerald-400" />
                Monthly Investing Plan (Core-Satellite + Quality-Momentum + 13F)
              </CardTitle>
              <CardDescription>
                Pick your monthly deposit ($500, $1,000, or custom). Instead of spreading money thin across
                50 stocks, concentrate your core in the S&amp;P 500 and focus satellites on 3–4 proven leaders.
              </CardDescription>
            </div>
            <Button onClick={simulateMonthlyPlanInSandbox} disabled={simBusy} size="sm">
              {simBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FlaskConical className="h-4 w-4" />
              )}
              Simulate This ${safeBudget} Month in Sandbox
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Monthly Deposit Amount ($)
              </label>
              <div className="flex flex-wrap items-center gap-2">
                {BUDGET_PRESETS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setMonthlyBudget(amt)}
                    className={`rounded-lg border px-3 py-1.5 text-sm font-semibold transition-colors ${
                      safeBudget === amt
                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                        : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    ${amt.toLocaleString()}/mo
                  </button>
                ))}
                <Input
                  type="number"
                  min={50}
                  max={50000}
                  step={50}
                  value={monthlyBudget}
                  onChange={(e) => setMonthlyBudget(Number(e.target.value) || 500)}
                  className="w-28"
                />
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Core vs. Satellite Split
              </label>
              <div className="flex flex-wrap gap-2">
                {SPLIT_PRESETS.map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    onClick={() => setCorePct(s.corePct)}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                      corePct === s.corePct
                        ? "border-sky-500/60 bg-sky-500/15 text-sky-300"
                        : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Exact This-Month Buy Breakdown */}
          <div className="grid gap-4 lg:grid-cols-3">
            {/* Core Box */}
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <Badge variant="success">CORE ({corePct}%)</Badge>
                <span className="text-xl font-bold text-emerald-300">
                  {formatCurrency(coreUsd, 0)} / mo
                </span>
              </div>
              <div className="text-sm font-bold text-slate-100">
                VOO — Vanguard S&amp;P 500 ETF
              </div>
              <div className="text-xs text-slate-400">
                Live price ~{formatCurrency(vooPrice)} · Approx{" "}
                <strong className="text-slate-200">{(coreUsd / vooPrice).toFixed(3)}</strong> shares/month
              </div>
              <p className="text-xs leading-relaxed text-slate-300">
                Automated payday anchor. Captures the top 500 US companies at ~0.03% fee so one bad
                stock pick can never derail your savings.
              </p>
            </div>

            {/* Satellite Box */}
            <div className="lg:col-span-2 rounded-xl border border-sky-500/30 bg-sky-500/5 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge variant="default">SATELLITE ({100 - corePct}%)</Badge>
                  <span className="text-xs text-slate-400">
                    Top {topSatellites.length} Quality + 12–1 Momentum + 13F Stocks Right Now
                  </span>
                </div>
                <span className="text-xl font-bold text-sky-300">
                  {formatCurrency(satelliteUsd, 0)} / mo
                </span>
              </div>

              <div className="grid gap-2.5 sm:grid-cols-2">
                {topSatellites.map((pick) => (
                  <div
                    key={pick.symbol}
                    className="rounded-lg border border-slate-800 bg-slate-950/80 p-3 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-slate-100">{pick.symbol}</span>
                        {(pick.superinvestor_count ?? 0) > 0 && (
                          <Badge variant="warning" className="text-[10px]">
                            <Building2 className="mr-1 h-2.5 w-2.5" />
                            {pick.superinvestor_count}/6 Legends
                          </Badge>
                        )}
                      </div>
                      <span className="text-sm font-bold text-emerald-400">
                        {formatCurrency(pick.allocUsd, 0)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                      <span>~{pick.estShares.toFixed(3)} sh @ {formatCurrency(pick.last_price)}</span>
                      {pick.momentum_12_1_pct != null && (
                        <span className="text-sky-300 font-medium">
                          12–1 Mom: {formatPercent(pick.momentum_12_1_pct)}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] leading-snug text-slate-400">
                      {pick.buy_reason || pick.rationale}
                    </p>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-300 pt-1">
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                  <strong>Trailing Stop Rule:</strong> Initial -8% cut; at +15% move stop to 0%, then trail 10% below peak so winners run.
                </span>
                <span className="inline-flex items-center gap-1">
                  <TrendingUp className="h-3.5 w-3.5 text-sky-400" />
                  <strong>Tax Edge:</strong> Hold winners &ge; 366 days for lower long-term capital gains tax.
                </span>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* 2. 1-Year / 3-Year / 5-Year Monthly DCA Simulator */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-emerald-400" />
            1-Year, 3-Year &amp; 5-Year Projection ({formatCurrency(safeBudget, 0)}/Month DCA)
          </CardTitle>
          <CardDescription>
            Historical-average illustration comparing Cash (~4%), 100% S&amp;P 500 (~10%), and
            Core-Satellite Quality-Momentum-13F (~{((corePct / 100) * 10 + ((100 - corePct) / 100) * 13.5).toFixed(1)}%
            blended). Real markets fluctuate -18% to +30% in any single year — compounding shines in Years 3–5.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              { label: "After 1 Year", row: y1 },
              { label: "After 3 Years", row: y3 },
              { label: "After 5 Years", row: y5 },
            ].map(({ label, row }) =>
              row ? (
                <div
                  key={label}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-1.5"
                >
                  <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    {label}
                  </div>
                  <div className="text-2xl font-bold text-emerald-400">
                    {formatCurrency(row.coreSat, 0)}
                  </div>
                  <div className="text-xs text-slate-300">
                    Cash put in: <strong>{formatCurrency(row.contributed, 0)}</strong> · Est. gain:{" "}
                    <span className="text-emerald-300">
                      +{formatCurrency(row.coreSat - row.contributed, 0)}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500">
                    100% VOO: {formatCurrency(row.sp500, 0)} · Cash 4%: {formatCurrency(row.cash, 0)}
                  </div>
                </div>
              ) : null
            )}
          </div>

          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={dcaSeries} margin={{ top: 10, right: 16, left: 4, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis dataKey="label" stroke="#64748b" fontSize={11} />
                <YAxis
                  stroke="#64748b"
                  fontSize={11}
                  tickFormatter={(v) => `$${(Number(v) / 1000).toFixed(0)}k`}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#0f172a",
                    borderColor: "#334155",
                    borderRadius: "8px",
                    fontSize: "12px",
                  }}
                  formatter={(value) => formatCurrency(Number(value), 0)}
                />
                <Legend wrapperStyle={{ fontSize: "12px" }} />
                <Area
                  type="monotone"
                  dataKey="coreSat"
                  name="Core-Satellite (QM + 13F)"
                  stroke="#10b981"
                  fill="#10b981"
                  fillOpacity={0.18}
                  strokeWidth={2.5}
                />
                <Area
                  type="monotone"
                  dataKey="sp500"
                  name="100% S&P 500 (VOO)"
                  stroke="#38bdf8"
                  fill="#38bdf8"
                  fillOpacity={0.08}
                  strokeWidth={2}
                />
                <Area
                  type="monotone"
                  dataKey="contributed"
                  name="Total Cash Put In"
                  stroke="#94a3b8"
                  fill="#94a3b8"
                  fillOpacity={0.05}
                  strokeDasharray="4 4"
                  strokeWidth={1.5}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      {/* 3. Official SEC Form 13F Super-Investor Alpha Cloning Tracker */}
      <Card>
        <CardHeader className="space-y-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Building2 className="h-4 w-4 text-amber-400" />
              SEC Form 13F Super-Investor Overlap (Official Free SEC EDGAR Data)
            </CardTitle>
            <CardDescription>
              <strong>What is 13F Alpha Cloning?</strong> Every US fund managing over $100M must publicly file
              its US stock holdings with the SEC every quarter (Form 13F-HR, up to 45 days after quarter-end).
              Academic studies prove copying fast traders fails because of the 45-day lag — but tracking{" "}
              <strong>low-turnover, multi-year compounders</strong> (Buffett, Ackman, Terry Smith, Chuck Akre,
              Seth Klarman, Li Lu) works because they hold winning companies for 3–7 years!
            </CardDescription>
          </div>

          {/* Filter by Consensus or Individual Legend */}
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedManager("all")}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                selectedManager === "all"
                  ? "border-amber-500/60 bg-amber-500/15 text-amber-300"
                  : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
              }`}
            >
              Consensus Overlap ({consensusRows.length} stocks)
            </button>
            {managers.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setSelectedManager(m)}
                className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  selectedManager === m
                    ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                    : "border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200"
                }`}
              >
                {m}
              </button>
            ))}
          </div>
        </CardHeader>

        <CardContent>
          {holdings.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-400">
              Syncing official SEC EDGAR 13F-HR filings — refresh in a moment!
            </div>
          ) : selectedManager === "all" ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                    <th className="py-2.5 pr-3">Symbol</th>
                    <th className="py-2.5 px-3">Legends Holding</th>
                    <th className="py-2.5 px-3">Super-Investors</th>
                    <th className="py-2.5 px-3">Avg Portfolio Wt</th>
                    <th className="py-2.5 px-3">Latest SEC Filing</th>
                    <th className="py-2.5 pl-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {consensusRows.slice(0, 25).map((row) => {
                    const isWatched = watchedSet.has(row.symbol);
                    return (
                      <tr key={row.symbol} className="hover:bg-slate-900/60">
                        <td className="py-3 pr-3">
                          <div className="font-bold text-slate-100">{row.symbol}</div>
                          <div className="text-[11px] text-slate-400 truncate max-w-[180px]">
                            {row.issuer}
                          </div>
                        </td>
                        <td className="py-3 px-3">
                          <Badge variant={row.funds.length >= 2 ? "success" : "secondary"}>
                            {row.funds.length} / {managers.length || 6} Legends
                          </Badge>
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex flex-wrap gap-1">
                            {row.funds.map((f) => (
                              <span
                                key={f}
                                className="rounded bg-slate-800/90 px-2 py-0.5 text-[11px] text-slate-300"
                              >
                                {f}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="py-3 px-3 font-semibold text-emerald-300">
                          {row.avgWeight.toFixed(1)}%
                        </td>
                        <td className="py-3 px-3 text-xs text-slate-400">
                          {row.latestFiling || "Latest Qtr"}
                        </td>
                        <td className="py-3 pl-3 text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isWatched || watchBusy === row.symbol}
                            onClick={() => addToWatchlist(row.symbol, "13F Super-Investor")}
                            className="h-7 px-2.5 text-xs"
                          >
                            {isWatched ? (
                              <>
                                <Check className="h-3 w-3" /> Watched
                              </>
                            ) : watchBusy === row.symbol ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <>
                                <Plus className="h-3 w-3" /> Watch
                              </>
                            )}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                    <th className="py-2.5 pr-3">Symbol</th>
                    <th className="py-2.5 px-3">Issuer (SEC Filing)</th>
                    <th className="py-2.5 px-3">Portfolio Weight</th>
                    <th className="py-2.5 px-3">Filing Date</th>
                    <th className="py-2.5 pl-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredManagerHoldings.map((h) => {
                    const isWatched = watchedSet.has(h.symbol.toUpperCase());
                    return (
                      <tr key={h.id}>
                        <td className="py-2.5 pr-3 font-bold text-slate-100">{h.symbol}</td>
                        <td className="py-2.5 px-3 text-xs text-slate-300">{h.issuer_name}</td>
                        <td className="py-2.5 px-3 font-semibold text-emerald-300">
                          {Number(h.portfolio_weight_pct).toFixed(2)}%
                        </td>
                        <td className="py-2.5 px-3 text-xs text-slate-400">
                          {h.filing_date || "—"} (Qtr {h.report_period || "—"})
                        </td>
                        <td className="py-2.5 pl-3 text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isWatched || watchBusy === h.symbol}
                            onClick={() => addToWatchlist(h.symbol, h.fund_name)}
                            className="h-7 px-2.5 text-xs"
                          >
                            {isWatched ? "Watched" : "+ Watch"}
                          </Button>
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

      {/* 4. The 4 Peer-Reviewed Academic Studies Behind Stocker */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-sky-400" />
            The 4 Peer-Reviewed Studies Built Into This Strategy
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            {
              title: "12–1 Month Momentum",
              cite: "Jegadeesh & Titman (1993)",
              body: "Stocks rising over the past 12 months (skipping the last 1 month to avoid short-term dips) consistently outperform over the next 3–12 months.",
            },
            {
              title: "Quality & Profitability",
              cite: "Fama-French 5-Factor (2015) & AQR QMJ",
              body: "Companies with strong operating margins, real free cash flow, and safe debt outperform weak companies and cushion crashes.",
            },
            {
              title: "Low-Turnover 13F Cloning",
              cite: "SEC Form 13F Alpha Studies",
              body: "Despite the 45-day filing lag, overlapping top holdings of multi-year compounders (Buffett, Ackman, Terry Smith, Akre) retain alpha.",
            },
            {
              title: "Core-Satellite + Trailing Stops",
              cite: "Behavioral Finance (Disposition Effect)",
              body: "70–80% S&P 500 Core prevents blowups while trailing stops cut losers at -8% and let rare +50% winners keep compounding.",
            },
          ].map((study) => (
            <div
              key={study.title}
              className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-1.5"
            >
              <div className="text-sm font-bold text-slate-100">{study.title}</div>
              <div className="text-[11px] font-medium text-emerald-400">{study.cite}</div>
              <p className="text-xs leading-relaxed text-slate-400">{study.body}</p>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
