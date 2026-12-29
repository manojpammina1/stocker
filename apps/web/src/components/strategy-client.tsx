"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  BookOpen,
  Building2,
  Calculator,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  FlaskConical,
  Globe2,
  Loader2,
  PauseCircle,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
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
  corePrices: Record<string, number>;
  spyPrice: number;
  watchlistSymbols: string[];
  previewMode: boolean;
}

type CoreBasketKey = "global_3etf" | "all_weather_5etf" | "growth_3etf" | "simple_voo";

interface CoreEtfSlice {
  symbol: string;
  name: string;
  role: string;
  fee: string;
  weightOfCore: number; // sums to 100
}

const CORE_BASKETS: Record<
  CoreBasketKey,
  {
    label: string;
    shortLabel: string;
    description: string;
    slices: CoreEtfSlice[];
  }
> = {
  global_3etf: {
    label: "3-ETF Global Diversified Core (Recommended)",
    shortLabel: "Global 3-ETF (Recommended)",
    description:
      "True geographic + style diversification: U.S. S&P 500 leaders + 8,500 international companies + defensive dividend value cash-flow.",
    slices: [
      {
        symbol: "VOO",
        name: "Vanguard S&P 500 ETF",
        role: "500 largest U.S. companies",
        fee: "0.03%",
        weightOfCore: 55,
      },
      {
        symbol: "VXUS",
        name: "Vanguard Total International ETF",
        role: "8,500+ Europe, Japan, India & Emerging Markets stocks",
        fee: "0.07%",
        weightOfCore: 25,
      },
      {
        symbol: "SCHD",
        name: "Schwab U.S. Dividend Equity ETF",
        role: "100 cash-rich dividend/value companies (cushions tech drops)",
        fee: "0.06%",
        weightOfCore: 20,
      },
    ],
  },
  all_weather_5etf: {
    label: "5-ETF All-Weather Crisis Core (Stocks + Gold + T-Bills)",
    shortLabel: "All-Weather (+Gold/Bonds)",
    description:
      "Adds built-in war, inflation & crash protection: U.S. + Global + Dividend stocks plus 10% Physical Gold (GLD) and 10% U.S. Treasury Bills (SGOV).",
    slices: [
      {
        symbol: "VOO",
        name: "Vanguard S&P 500 ETF",
        role: "500 largest U.S. companies",
        fee: "0.03%",
        weightOfCore: 45,
      },
      {
        symbol: "VXUS",
        name: "Vanguard Total International ETF",
        role: "8,500+ non-U.S. global companies",
        fee: "0.07%",
        weightOfCore: 20,
      },
      {
        symbol: "SCHD",
        name: "Schwab U.S. Dividend Equity ETF",
        role: "100 cash-rich dividend/value firms",
        fee: "0.06%",
        weightOfCore: 15,
      },
      {
        symbol: "GLD",
        name: "SPDR Gold Shares ETF",
        role: "Physical gold hedge for wars, deficits & inflation",
        fee: "0.40%",
        weightOfCore: 10,
      },
      {
        symbol: "SGOV",
        name: "iShares 0-3 Month U.S. Treasury ETF",
        role: "Crash-proof U.S. T-Bills dry powder (~0% drawdown)",
        fee: "0.09%",
        weightOfCore: 10,
      },
    ],
  },
  growth_3etf: {
    label: "3-ETF Growth-Tilted Global Core",
    shortLabel: "Growth 3-ETF",
    description:
      "Adds extra NASDAQ-100 AI/tech growth alongside U.S. S&P 500 and global international diversification.",
    slices: [
      {
        symbol: "VOO",
        name: "Vanguard S&P 500 ETF",
        role: "Broad U.S. foundation (500 companies)",
        fee: "0.03%",
        weightOfCore: 50,
      },
      {
        symbol: "QQQM",
        name: "Invesco NASDAQ-100 ETF",
        role: "Top 100 U.S. tech & innovation leaders",
        fee: "0.15%",
        weightOfCore: 25,
      },
      {
        symbol: "VXUS",
        name: "Vanguard Total International ETF",
        role: "8,500+ non-U.S. global companies",
        fee: "0.07%",
        weightOfCore: 25,
      },
    ],
  },
  simple_voo: {
    label: "1-ETF Ultra-Simple Core (VOO Only)",
    shortLabel: "Simple 1-ETF (VOO)",
    description:
      "Single-click U.S. S&P 500 index. Easiest to automate, though 100% U.S.-focused (~32% in top 7 tech giants).",
    slices: [
      {
        symbol: "VOO",
        name: "Vanguard S&P 500 ETF",
        role: "500 largest U.S. companies",
        fee: "0.03%",
        weightOfCore: 100,
      },
    ],
  },
};

const BUDGET_PRESETS = [250, 500, 1000, 2000];
const SPLIT_PRESETS = [
  { key: "70_30", label: "70% Core / 30% Satellite (Recommended)", corePct: 70 },
  { key: "80_20", label: "80% Core / 20% Satellite (Conservative)", corePct: 80 },
  { key: "60_40", label: "60% Core / 40% Satellite (Growth Tilt)", corePct: 60 },
];

const ETF_SYMBOLS = new Set(["SPY", "VOO", "QQQ", "QQQM", "VXUS", "SCHD"]);

function daysUntilDate(isoDate: string | null | undefined): number | null {
  if (!isoDate) return null;
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed)) return null;
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((parsed - todayUtc) / (1000 * 60 * 60 * 24));
}

function simulateDcaSeries(monthlyBudget: number, corePct: number) {
  const rCash = 0.04 / 12;
  const rSpy = 0.1 / 12;
  const rQqq = 0.14 / 12; // Nasdaq-100 long-term historical benchmark (~14% avg, higher volatility)
  const satPct = (100 - corePct) / 100;
  const rBlended = ((corePct / 100) * 0.1 + satPct * 0.135) / 12;

  let cashBal = 0;
  let spyBal = 0;
  let qqqBal = 0;
  let coreSatBal = 0;
  let contrib = 0;

  const points: {
    month: number;
    label: string;
    contributed: number;
    cash: number;
    sp500: number;
    qqq: number;
    coreSat: number;
  }[] = [];

  for (let m = 1; m <= 60; m++) {
    contrib += monthlyBudget;
    cashBal = (cashBal + monthlyBudget) * (1 + rCash);
    spyBal = (spyBal + monthlyBudget) * (1 + rSpy);
    qqqBal = (qqqBal + monthlyBudget) * (1 + rQqq);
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
        qqq: Math.round(qqqBal),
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
  corePrices,
  spyPrice,
  watchlistSymbols,
  previewMode,
}: StrategyClientProps) {
  const router = useRouter();
  const [monthlyBudget, setMonthlyBudget] = useState<number>(500);
  const [corePct, setCorePct] = useState<number>(70);
  const [coreBasket, setCoreBasket] = useState<CoreBasketKey>("global_3etf");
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

  const activeBasket = CORE_BASKETS[coreBasket];
  const coreAllocations = useMemo(() => {
    let allocated = 0;
    return activeBasket.slices.map((slice, idx) => {
      const isLast = idx === activeBasket.slices.length - 1;
      const usd = isLast ? Math.max(0, coreUsd - allocated) : Math.round((coreUsd * slice.weightOfCore) / 100);
      allocated += usd;
      const price = corePrices[slice.symbol] || 100;
      const totalPortfolioPct = Math.round((corePct * slice.weightOfCore) / 100);
      return {
        ...slice,
        usd,
        price,
        estShares: price > 0 ? usd / price : 0,
        totalPortfolioPct,
      };
    });
  }, [activeBasket, coreUsd, corePrices, corePct]);

  // Smart Satellite Selection:
  // 1) Exclude ETFs
  // 2) Prioritize healthy RSI (<= 68) & positive 12-1 momentum
  // 3) Avoid picking two stocks from the exact same sector in the same month (e.g. V + MA)
  const { topSatellites, waitList } = useMemo(() => {
    const individuals = top50.filter((p) => !ETF_SYMBOLS.has(p.symbol.toUpperCase()));
    const ranked = [...individuals].sort((a, b) => {
      const aq = a.quality_momentum_score ?? a.all_year_score;
      const bq = b.quality_momentum_score ?? b.all_year_score;
      return bq - aq;
    });

    const targetCount = safeBudget >= 1000 ? 4 : 3;
    const chosen: SeasonalTop50Pick[] = [];
    const seenSectors = new Set<string>();
    const waiting: { pick: SeasonalTop50Pick; waitReason: string }[] = [];

    for (const p of ranked) {
      const rsi = p.rsi_14 ?? 50;
      const mom = p.momentum_12_1_pct ?? 0;
      const sectorKey = (p.sector || p.symbol).toLowerCase().trim();

      if (rsi > 68) {
        if (waiting.length < 3) {
          waiting.push({
            pick: p,
            waitReason: `Overheated RSI ${rsi.toFixed(0)} — wait for pullback under 65`,
          });
        }
        continue;
      }

      if (mom < 0) {
        if ((p.superinvestor_count ?? 0) >= 2 && waiting.length < 4) {
          waiting.push({
            pick: p,
            waitReason: `${p.superinvestor_count}/6 Legends own it, but 12–1 Mom is ${mom.toFixed(1)}% — wait for uptrend flip`,
          });
        }
        continue;
      }

      if (seenSectors.has(sectorKey)) {
        continue;
      }

      chosen.push(p);
      seenSectors.add(sectorKey);
      if (chosen.length >= targetCount) break;
    }

    // Fallback if strict filter returned fewer than targetCount
    if (chosen.length < targetCount) {
      for (const p of ranked) {
        if (!chosen.some((c) => c.symbol === p.symbol)) {
          chosen.push(p);
          if (chosen.length >= targetCount) break;
        }
      }
    }

    // Ensure high-consensus 13F stocks with negative momentum (like GOOGL 4/6 legends) show up in Wait Radar
    for (const p of ranked) {
      if (
        (p.superinvestor_count ?? 0) >= 3 &&
        !chosen.some((c) => c.symbol === p.symbol) &&
        !waiting.some((w) => w.pick.symbol === p.symbol)
      ) {
        waiting.push({
          pick: p,
          waitReason: `${p.superinvestor_count}/6 Legends own it, but 12–1 Mom is ${(p.momentum_12_1_pct ?? 0).toFixed(1)}% — watch for momentum turn`,
        });
      }
    }

    const perStock = chosen.length > 0 ? Math.round(satelliteUsd / chosen.length) : 0;
    const enriched = chosen.map((p) => {
      const earnDays = daysUntilDate(p.next_earnings_date);
      const rsi = p.rsi_14 ?? 50;
      let entryBadge: { label: string; variant: "success" | "warning" } = {
        label: "BUY ZONE",
        variant: "success",
      };
      if (earnDays !== null && earnDays >= 0 && earnDays <= 7) {
        entryBadge = { label: `EARNINGS IN ${earnDays}D — SPLIT/WAIT`, variant: "warning" };
      } else if (rsi >= 64) {
        entryBadge = { label: "WARM — SCALE IN ON DIP", variant: "warning" };
      }

      return {
        ...p,
        allocUsd: perStock,
        estShares: p.last_price && p.last_price > 0 ? perStock / p.last_price : 0,
        earnDays,
        entryBadge,
      };
    });

    return { topSatellites: enriched, waitList: waiting.slice(0, 4) };
  }, [top50, safeBudget, satelliteUsd]);

  const dcaSeries = useMemo(() => simulateDcaSeries(safeBudget, corePct), [safeBudget, corePct]);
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
          r.weights.length > 0 ? r.weights.reduce((a, b) => a + b, 0) / r.weights.length : 0,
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
      ...coreAllocations
        .filter((c) => c.usd > 0 && c.price > 0)
        .map((c) => ({
          user_id: profile.id,
          symbol: c.symbol,
          entry_price: c.price,
          stake_amount: c.usd,
          profit_target_pct: 25,
          stop_loss_pct: 20,
          target_hold_days: 365,
          spy_entry_price: spyPrice,
          predicted_return_pct: 10.0,
          buy_reason: `Monthly Core DCA (${c.totalPortfolioPct}% of $${safeBudget}/mo · ${c.name}) — ${c.role}.`,
          factor_snapshot: {
            strategy: `monthly_core_${coreBasket}`,
            all_year_score: 82,
          },
          status: "open",
        })),
      ...topSatellites
        .filter((s) => s.last_price && s.last_price > 0 && s.allocUsd > 0)
        .map((s) => ({
          user_id: profile.id,
          symbol: s.symbol.toUpperCase(),
          entry_price: s.last_price,
          stake_amount: s.allocUsd,
          profit_target_pct: 25,
          stop_loss_pct: 15,
          target_hold_days: 180,
          spy_entry_price: spyPrice,
          predicted_return_pct: s.expected_90d_return_pct ?? 8.0,
          buy_reason: `Monthly Satellite (${100 - corePct}% sleeve): ${
            s.buy_reason || s.rationale || "Top Quality + 12-1 Momentum + 13F pick"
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
      `Simulated this month's $${safeBudget} Diversified Core-Satellite plan (${rows.length} positions) in your 90d Sandbox Lab!`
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

      {/* 1. Monthly Budget, Diversified Core Basket & Exact This-Month Shopping List */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2 text-lg">
                <Calculator className="h-5 w-5 text-emerald-400" />
                Step 1: Your Exact Monthly Buy Plan
              </CardTitle>
              <CardDescription>
                Pick your monthly deposit, Core diversification basket, and Core/Satellite ratio.
                Auto-filters out overheated stocks (RSI &gt; 68) and sector duplicates.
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

        <CardContent className="space-y-6">
          {/* Controls Row */}
          <div className="grid gap-4 lg:grid-cols-3">
            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                1. Monthly Deposit ($)
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                {BUDGET_PRESETS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setMonthlyBudget(amt)}
                    className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                      safeBudget === amt
                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                        : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    ${amt.toLocaleString()}
                  </button>
                ))}
                <Input
                  type="number"
                  min={50}
                  max={50000}
                  step={50}
                  value={monthlyBudget}
                  onChange={(e) => setMonthlyBudget(Number(e.target.value) || 500)}
                  className="h-8 w-24 text-xs"
                />
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                2. Core Diversification Basket
              </label>
              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(CORE_BASKETS) as CoreBasketKey[]).map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setCoreBasket(key)}
                    className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                      coreBasket === key
                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                        : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    {CORE_BASKETS[key].shortLabel}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                3. Core vs. Satellite Split
              </label>
              <div className="flex flex-wrap gap-1.5">
                {SPLIT_PRESETS.map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    onClick={() => setCorePct(s.corePct)}
                    className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                      corePct === s.corePct
                        ? "border-sky-500/60 bg-sky-500/15 text-sky-300"
                        : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
                    }`}
                  >
                    {s.corePct}/{100 - s.corePct}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Why Diversify Beyond VOO Callout */}
          <div className="rounded-xl border border-emerald-500/20 bg-slate-900/70 px-4 py-3 text-xs leading-relaxed text-slate-300">
            <div className="flex items-start gap-2.5">
              <Globe2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <div>
                <strong className="text-emerald-300">Why diversify your Core beyond just VOO?</strong>{" "}
                <code>VOO</code> already holds 500 U.S. companies, <em>but</em> ~32% of it sits in just 7
                U.S. mega-cap tech giants. Splitting your {corePct}% Core across{" "}
                <strong className="text-slate-100">VOO</strong> (U.S. Broad) +{" "}
                <strong className="text-slate-100">VXUS</strong> (8,500+ International stocks across Europe,
                Japan &amp; India) + <strong className="text-slate-100">SCHD</strong> (100 cash-rich
                dividend/value companies) keeps you compounding even when U.S. tech cools off!
              </div>
            </div>
          </div>

          {/* Exact This-Month Buy Breakdown */}
          <div className="grid gap-4 lg:grid-cols-12">
            {/* Core ETFs Box */}
            <div className="lg:col-span-5 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <Badge variant="success">CORE ENGINE ({corePct}%)</Badge>
                  <div className="mt-1 text-xs text-slate-400">{activeBasket.label}</div>
                </div>
                <span className="text-xl font-bold text-emerald-300">
                  {formatCurrency(coreUsd, 0)}/mo
                </span>
              </div>

              <div className="space-y-2">
                {coreAllocations.map((etf) => (
                  <div
                    key={etf.symbol}
                    className="rounded-lg border border-slate-800 bg-slate-950/80 p-3 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Link
                          href={`/ticker/${etf.symbol}`}
                          className="font-bold text-slate-100 hover:text-emerald-300"
                        >
                          {etf.symbol}
                        </Link>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                          {etf.totalPortfolioPct}% of total · fee {etf.fee}
                        </span>
                      </div>
                      <span className="text-sm font-bold text-emerald-400">
                        {formatCurrency(etf.usd, 0)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>{etf.name}</span>
                      <span>
                        ~{etf.estShares.toFixed(3)} sh @ {formatCurrency(etf.price)}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500">{etf.role}</div>
                  </div>
                ))}
              </div>

              <p className="text-[11px] leading-relaxed text-emerald-200/80">
                <strong>Golden Core Rule:</strong> Auto-buy these every payday regardless of news. Never
                panic-sell your Core ETFs.
              </p>
            </div>

            {/* Satellite Box */}
            <div className="lg:col-span-7 rounded-xl border border-sky-500/30 bg-sky-500/5 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <Badge variant="default">SATELLITE PICKS ({100 - corePct}%)</Badge>
                  <div className="mt-1 text-xs text-slate-400">
                    Top {topSatellites.length} Sector-Diverse Quality + 12–1 Momentum + 13F Stocks (RSI &le; 68)
                  </div>
                </div>
                <span className="text-xl font-bold text-sky-300">
                  {formatCurrency(satelliteUsd, 0)}/mo
                </span>
              </div>

              <div className="grid gap-2.5 sm:grid-cols-2">
                {topSatellites.map((pick) => (
                  <div
                    key={pick.symbol}
                    className="rounded-lg border border-slate-800 bg-slate-950/85 p-3 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link
                            href={`/ticker/${pick.symbol}`}
                            className="text-base font-bold text-slate-100 hover:text-sky-300"
                          >
                            {pick.symbol}
                          </Link>
                          <Badge variant={pick.entryBadge.variant} className="text-[10px]">
                            {pick.entryBadge.label}
                          </Badge>
                        </div>
                        <div className="text-[11px] text-slate-400">{pick.sector}</div>
                      </div>
                      <span className="text-base font-bold text-emerald-400">
                        {formatCurrency(pick.allocUsd, 0)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-300">
                      <span>
                        ~{pick.estShares.toFixed(3)} sh @ {formatCurrency(pick.last_price)}
                      </span>
                      {pick.momentum_12_1_pct != null && (
                        <span className="font-semibold text-sky-300">
                          12–1 Mom {formatPercent(pick.momentum_12_1_pct)}
                        </span>
                      )}
                      {pick.rsi_14 != null && (
                        <span className="text-slate-400">RSI {pick.rsi_14.toFixed(0)}</span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {(pick.superinvestor_count ?? 0) > 0 && (
                        <Badge variant="warning" className="text-[10px]">
                          <Building2 className="mr-1 h-2.5 w-2.5" />
                          {pick.superinvestor_count}/6 Legends
                        </Badge>
                      )}
                      {pick.next_earnings_date && (
                        <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-400">
                          Earnings: {pick.next_earnings_date}
                        </span>
                      )}
                    </div>

                    <p className="text-[11px] leading-snug text-slate-400">
                      {pick.buy_reason || pick.rationale}
                    </p>
                  </div>
                ))}
              </div>

              {/* Wait / Cool-Off Radar */}
              {waitList.length > 0 && (
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                    <PauseCircle className="h-3.5 w-3.5" />
                    On Radar — Wait for Better Entry (Auto-Skipped This Month)
                  </div>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {waitList.map(({ pick, waitReason }) => (
                      <div key={pick.symbol} className="text-[11px] text-slate-300">
                        <Link
                          href={`/ticker/${pick.symbol}`}
                          className="font-bold text-amber-200 hover:underline"
                        >
                          {pick.symbol}
                        </Link>
                        : <span className="text-slate-400">{waitReason}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* 2. Exact Routine: What to Read Every Day, Every Week, Every Month, Every Quarter */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Calendar className="h-5 w-5 text-sky-400" />
            Step 2: Exactly What to Check — Daily, Weekly, Monthly &amp; Quarterly
          </CardTitle>
          <CardDescription>
            You do NOT need to stare at stock charts all day. Follow this simple 4-speed rhythm so
            compounding works for you without stress.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {/* DAILY */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/75 p-4 flex flex-col justify-between space-y-3">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <Badge variant="secondary">EVERY DAY</Badge>
                <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                  <Clock className="h-3 w-3" /> 0–2 min (Passive)
                </span>
              </div>
              <h3 className="text-sm font-bold text-slate-100">Only Check Emergency Alerts</h3>
              <ul className="space-y-1.5 text-xs leading-relaxed text-slate-300">
                <li>• <strong>Do NOT trade daily ticks.</strong> Ignore normal ±1–2% noise.</li>
                <li>• Glance at the <strong>Right-Side Live News Panel</strong> or <strong>Discord</strong> only if a red alert fires.</li>
                <li>• Act only on <strong>URGENT RISK (≥ 7/10)</strong>, a <strong>-5% drop</strong>, or a <strong>48h Earnings</strong> heads-up.</li>
              </ul>
            </div>
            <Link
              href="/news"
              className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-400 hover:underline"
            >
              Open News &amp; Alerts <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>

          {/* WEEKLY */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/75 p-4 flex flex-col justify-between space-y-3">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <Badge variant="default">EVERY WEEK</Badge>
                <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                  <Clock className="h-3 w-3" /> 5 min (Sunday)
                </span>
              </div>
              <h3 className="text-sm font-bold text-slate-100">Scan Catalysts &amp; Factor Proof</h3>
              <ul className="space-y-1.5 text-xs leading-relaxed text-slate-300">
                <li>• Open <strong>Top 50 &amp; Radar</strong> for market-wide breaking catalysts &amp; upcoming IPOs.</li>
                <li>• Check your <strong>90d Sandbox Factor Scorecard</strong> to see which signals beat SPY.</li>
                <li>• Check if any held satellite has <strong>earnings next week</strong>.</li>
              </ul>
            </div>
            <Link
              href="/sandbox"
              className="inline-flex items-center gap-1 text-xs font-semibold text-sky-400 hover:underline"
            >
              Open 90d Sandbox Lab <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>

          {/* MONTHLY */}
          <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-4 flex flex-col justify-between space-y-3">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <Badge variant="success">EVERY MONTH</Badge>
                <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
                  <Clock className="h-3 w-3" /> 10 min (Payday)
                </span>
              </div>
              <h3 className="text-sm font-bold text-emerald-200">Execute Your Payday Buy Plan</h3>
              <ul className="space-y-1.5 text-xs leading-relaxed text-slate-200">
                <li>• <strong>Auto-buy {corePct}% Diversified Core</strong> (VOO + VXUS + SCHD) every 1st–5th.</li>
                <li>• Put <strong>{100 - corePct}%</strong> into top <strong>BUY ZONE</strong> satellites above (RSI &lt; 65 &amp; no earnings in 7d).</li>
                <li>• Click any ticker to confirm Traffic Lights are mostly green.</li>
              </ul>
            </div>
            <Link
              href="/discover"
              className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-300 hover:underline"
            >
              Inspect Top 50 Screener <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>

          {/* QUARTERLY */}
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 flex flex-col justify-between space-y-3">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <Badge variant="warning">EVERY QUARTER</Badge>
                <span className="inline-flex items-center gap-1 text-[11px] text-amber-300">
                  <Clock className="h-3 w-3" /> 15 min (Feb/May/Aug/Nov 16)
                </span>
              </div>
              <h3 className="text-sm font-bold text-amber-200">13F Audit, Tax Timer &amp; Trim</h3>
              <ul className="space-y-1.5 text-xs leading-relaxed text-slate-200">
                <li>• Fresh <strong>SEC Form 13F</strong> filings arrive — check if legends exited any satellite below.</li>
                <li>• Check <strong>366-Day Tax Timers</strong> before selling winners (lower long-term tax).</li>
                <li>• If 1 satellite exceeds <strong>15% of total account</strong>, trim excess into Core ETFs.</li>
              </ul>
            </div>
            <Link
              href="/dashboard"
              className="inline-flex items-center gap-1 text-xs font-semibold text-amber-300 hover:underline"
            >
              Open Suggestion List <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        </CardContent>
      </Card>

      {/* 3. Traffic-Light Timeline: Exactly When to Buy In vs. Hold vs. Pull Out */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <ShieldCheck className="h-5 w-5 text-emerald-400" />
            Step 3: Exact Timeline Rules — When to Buy In, Hold, or Pull Out
          </CardTitle>
          <CardDescription>
            Clear, mechanical rules so you never guess emotionally during a market spike or crash.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 lg:grid-cols-3">
          {/* BUY IN */}
          <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-bold text-emerald-300">
              <CheckCircle2 className="h-4 w-4" />
              GREEN LIGHT — WHEN TO BUY IN
            </div>
            <ul className="space-y-2 text-xs leading-relaxed text-slate-200">
              <li>
                <strong>1. Monthly Payday (Core ETFs):</strong> Buy VOO / VXUS / SCHD on the same day every
                month, up or down.
              </li>
              <li>
                <strong>2. Healthy Pullback (Satellites):</strong> Price is <strong>above 200-day MA</strong>,
                pulling back near its <strong>50-day MA</strong> with <strong>RSI 40–62</strong>.
              </li>
              <li>
                <strong>3. Clear of Earnings Coin-Flip:</strong> Avoid buying 1–5 days right before earnings
                — enter 2+ weeks before or 1–2 days after.
              </li>
              <li>
                <strong>4. Seasonal Sale Months:</strong> Historically weak months (like <strong>September</strong>)
                are discount windows for your Core buys.
              </li>
            </ul>
          </div>

          {/* HOLD */}
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/5 p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-bold text-amber-300">
              <PauseCircle className="h-4 w-4" />
              YELLOW LIGHT — WHEN TO HOLD (DO NOTHING)
            </div>
            <ul className="space-y-2 text-xs leading-relaxed text-slate-200">
              <li>
                <strong>1. Never Cap Winners Early:</strong> Do <em>not</em> sell a strong compounder just
                because it&apos;s up +15% or +25% (avoid the Disposition Effect).
              </li>
              <li>
                <strong>2. Respect the 366-Day Tax Clock:</strong> Selling under 366 days triggers higher
                ordinary income tax; holding <strong>366+ days</strong> unlocks lower long-term capital gains
                rates.
              </li>
              <li>
                <strong>3. Ignore Normal Pullbacks:</strong> Even great compounders dip 5–10% several times a
                year while staying above their 200-day MA.
              </li>
            </ul>
          </div>

          {/* PULL OUT */}
          <div className="rounded-xl border border-rose-500/35 bg-rose-500/5 p-4 space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-bold text-rose-300">
              <ShieldAlert className="h-4 w-4" />
              RED LIGHT — WHEN TO PULL OUT / TRIM
            </div>
            <ul className="space-y-2 text-xs leading-relaxed text-slate-200">
              <li>
                <strong>1. Trailing Stop Hit (Satellites ONLY):</strong> Falls <strong>-15% to -20%</strong>{" "}
                below its highest peak since you bought it (locks in gains &amp; caps losses; never apply to Core ETFs).
              </li>
              <li>
                <strong>2. Urgent Fundamental Break:</strong> Live News / Discord flags{" "}
                <strong>URGENT RISK (≥ 7/10)</strong> (fraud, SEC probe, moat broken).
              </li>
              <li>
                <strong>3. Trend Breakdown:</strong> Drops <strong>below 200-day MA</strong> AND{" "}
                <strong>12–1 Momentum turns negative</strong> through a quarterly review.
              </li>
              <li>
                <strong>4. Legend Mass Exit or Oversized Trim:</strong> Multiple 13F legends fully exit, OR 1
                stock grows <strong>&gt; 15% of total account</strong> (trim profit into Core ETFs).
              </li>
            </ul>
          </div>
        </CardContent>
      </Card>

      {/* 4. 1-Year / 3-Year / 5-Year Monthly DCA Simulator */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-emerald-400" />
            1-Year, 3-Year &amp; 5-Year Compounding Projection ({formatCurrency(safeBudget, 0)}/Month)
          </CardTitle>
          <CardDescription>
            Historical-average benchmark comparison: Cash (~4%), 100% SPY (~10%), 100% QQQ (~14%, higher
            tech drawdown), and Core-Satellite (~{((corePct / 100) * 10 + ((100 - corePct) / 100) * 13.5).toFixed(1)}%
            blended). Always verify live returns against BOTH SPY &amp; QQQ in your Sandbox Lab!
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
                    SPY: {formatCurrency(row.sp500, 0)} · QQQ: {formatCurrency(row.qqq, 0)} · Cash:{" "}
                    {formatCurrency(row.cash, 0)}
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
                  name="Diversified Core + QM/13F Satellites"
                  stroke="#10b981"
                  fill="#10b981"
                  fillOpacity={0.18}
                  strokeWidth={2.5}
                />
                <Area
                  type="monotone"
                  dataKey="qqq"
                  name="100% QQQ Benchmark (~14% hist)"
                  stroke="#f59e0b"
                  fill="#f59e0b"
                  fillOpacity={0.05}
                  strokeDasharray="3 3"
                  strokeWidth={1.8}
                />
                <Area
                  type="monotone"
                  dataKey="sp500"
                  name="100% SPY Benchmark (~10% hist)"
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

      {/* 5. Official SEC Form 13F Super-Investor Alpha Cloning Tracker */}
      <Card>
        <CardHeader className="space-y-3">
          <div>
            <CardTitle className="flex flex-wrap items-center gap-2">
              <Building2 className="h-4 w-4 text-amber-400" />
              SEC Form 13F Super-Investor Overlap (Official Free SEC EDGAR Data)
              <Badge variant="warning" className="text-[10px]">
                45-Day Filing Lag · Tie-Breaker Only
              </Badge>
            </CardTitle>
            <CardDescription>
              Every U.S. fund managing over $100M must file Form 13F-HR up to <strong>45 days after quarter-end</strong>{" "}
              (positions could have changed or been hedged since). That&apos;s why Price Action leads (~85% weight)
              and we track <strong>only 6 low-turnover multi-year compounders</strong> (Buffett, Ackman, Terry Smith,
              Chuck Akre, Seth Klarman, Li Lu) strictly as a confirmation tie-breaker.
            </CardDescription>
          </div>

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
                          <Link
                            href={`/ticker/${row.symbol}`}
                            className="font-bold text-slate-100 hover:text-emerald-300"
                          >
                            {row.symbol}
                          </Link>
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
                        <td className="py-2.5 pr-3 font-bold text-slate-100">
                          <Link href={`/ticker/${h.symbol}`} className="hover:text-emerald-300">
                            {h.symbol}
                          </Link>
                        </td>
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

      {/* 6. The 4 Peer-Reviewed Academic Studies Behind Stocker */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-sky-400" />
            The 4 Peer-Reviewed Studies Behind This Monthly Strategy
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
              title: "Global Core + Trailing Stops",
              cite: "Modern Portfolio Theory & Disposition Effect",
              body: "Diversifying Core across U.S. (VOO), Global (VXUS), and Value (SCHD) cuts single-country risk while trailing stops let satellite winners run.",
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
