"use client";

import { BrokerEvidenceNotice, useOrderQuotes } from "@/components/order-safety";
import { incompleteValuation, type SqlPortfolioSummaryRow } from "@/lib/robinhood-sync";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Building2,
  Calculator,
  Check,
  FlaskConical,
  Loader2,
  PauseCircle,
  Plus,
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
import {
  computePersonalizedNextMonthPlan,
  computeSystemicMarketRegime,
  getTodayNewYorkIso,
  selectPersonalizedSatellites,
  type SqlWashSaleLock,
  type TransactionRecord,
} from "@/lib/robinhood-sync";
import type { PortfolioLot, Profile, SeasonalTop50Pick, SuperInvestorHolding } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatCurrency, formatPercent } from "@/lib/utils";

interface StrategyClientProps {
  profile: Profile;
  sqlSummary?: SqlPortfolioSummaryRow[];
  isOwner?: boolean;
  ownerLots?: PortfolioLot[];
  recentTransactions?: TransactionRecord[];
  sqlWashSaleLocks?: SqlWashSaleLock[];
  inactiveSymbols?: string[];
  washSaleUnavailable?: boolean;
  ledgerLoadError?: string | null;
  top50: SeasonalTop50Pick[];
  holdings: SuperInvestorHolding[];
  corePrices: Record<string, number>;
  spyPrice: number;
  spyMa200?: number | null;
  spyHigh52w?: number | null;
  spyQuoteStale?: boolean;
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
    label: "3-ETF Global Diversified Core (Defensive)",
    shortLabel: "Global Defensive (VOO/VXUS/SCHD)",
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
    label: "3-ETF Growth Global Core (Balanced Boost — Recommended)",
    shortLabel: "Balanced Boost (VOO/QQQM/VXUS)",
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
  isOwner = false,
  ownerLots = [],
  sqlSummary = [],
  recentTransactions = [],
  sqlWashSaleLocks = [],
  washSaleUnavailable = false,
  ledgerLoadError = null,
  top50: ranked,
  inactiveSymbols = [],
  holdings,
  corePrices: initialPrices,
  spyPrice: initialSpy,
  spyMa200 = null,
  spyHigh52w = null,
  spyQuoteStale: initialSpyStale = false,
  watchlistSymbols,
  previewMode,
}: StrategyClientProps) {
  const router = useRouter();
  const { prices: corePrices, top50, unavailable, spyChanged } = useOrderQuotes(
    "strategy-live-prices", previewMode, ranked, initialPrices, inactiveSymbols
  );
  const spyQuoteStale = spyChanged ? !corePrices.SPY : initialSpyStale;
  const spyPrice = spyChanged ? corePrices.SPY || 0 : initialSpy;
  const todayEt = getTodayNewYorkIso();
  const [monthlyBudget, setMonthlyBudget] = useState<number>(500);
  const [corePct, setCorePct] = useState<number>(70);
  const [coreBasket, setCoreBasket] = useState<CoreBasketKey>("growth_3etf");
  const [selectedManager, setSelectedManager] = useState<string>("all");
  const [watchedSet, setWatchedSet] = useState<Set<string>>(
    () => new Set(watchlistSymbols.map((s) => s.toUpperCase()))
  );
  const [simBusy, setSimBusy] = useState(false);
  const [watchBusy, setWatchBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const ordersPausedForSafety = Boolean(
    isOwner && !previewMode && (washSaleUnavailable || ledgerLoadError || incompleteValuation(ownerLots, corePrices, sqlSummary, todayEt))
  );
  const safeBudget = ordersPausedForSafety ? 0 : Math.max(0, Math.round(Number(monthlyBudget) || 0));
  const activeBasket = CORE_BASKETS[coreBasket];

  // H4, H5, M2, R4b: Unified holdings-aware & regime-aware engine (100% identical to Quick View!)
  const marketRegime = useMemo(
    () =>
      computeSystemicMarketRegime({
        spyPrice,
        spyMa200,
        spyHigh52w,
        spyQuoteStale,
      }),
    [spyPrice, spyMa200, spyHigh52w, spyQuoteStale]
  );

  const personalPlan = useMemo(
    () =>
      computePersonalizedNextMonthPlan({
        sqlSummary,
        openLots: isOwner ? ownerLots : [],
        recentTransactions: isOwner ? recentTransactions : [],
        sqlWashSaleLocks: isOwner ? sqlWashSaleLocks : [],
        unavailableSymbols: unavailable,
        livePrices: corePrices,
        monthlyBudget: safeBudget,
        coreTargetPct: corePct,
        asOfDateStr: todayEt,
        coreSpecs: activeBasket.slices.map((s) => ({
          symbol: s.symbol,
          name: s.name,
          role: s.role,
          fee: s.fee,
          targetPctOfCore: s.weightOfCore,
        })),
      }),
    [
      isOwner,
      sqlSummary,
      ownerLots,
      recentTransactions,
      sqlWashSaleLocks,
      unavailable,
      corePrices,
      safeBudget,
      corePct,
      todayEt,
      activeBasket,
    ]
  );

  const coreUsd = personalPlan.recommendedCoreUsd;
  const satelliteUsd = personalPlan.recommendedSatUsd;
  const allocatableCoreUsd = Math.max(0, coreUsd - personalPlan.lockedCoreReserveUsd);

  const coreAllocations = useMemo(() => {
    return personalPlan.coreOrders.map((order) => {
      const totalPortfolioPct = Math.round((corePct * order.targetPctOfCore) / 100);
      return {
        symbol: order.symbol,
        name: order.name,
        role: order.role,
        fee: order.fee,
        weightOfCore: order.targetPctOfCore,
        usd: order.recommendedUsd,
        price: order.price,
        estShares: order.price > 0 ? order.recommendedUsd / order.price : 0,
        totalPortfolioPct,
        rebalanceNote: order.rebalanceNote,
        washSaleLocked: order.washSaleLocked,
      };
    });
  }, [personalPlan.coreOrders, corePct]);

  const blockedSatelliteSymbols = useMemo(() => {
    const s = new Set<string>();
    for (const o of personalPlan.overweightSymbols) s.add(o.symbol);
    for (const w of personalPlan.washSaleLocked) s.add(w.symbol);
    return s;
  }, [personalPlan.overweightSymbols, personalPlan.washSaleLocked]);

  // Unified Balanced Boost Satellite Allocator (100% identical to Quick View — fixes H4/H5/H6/M2):
  const { topSatellites, waitList, unallocatedReserveUsd, reserveRoutingNote } = useMemo(() => {
    const res = selectPersonalizedSatellites({
      top50,
      count: 2,
      satelliteUsd,
      blockedSymbols: blockedSatelliteSymbols,
      heldBySymbol: isOwner ? personalPlan.heldBySymbol : undefined,
      currentInvestedTotal: isOwner ? personalPlan.totalValue : 0,
      coreAllocatedUsd: allocatableCoreUsd,
      monthlyBudget: safeBudget,
      reserveSymbol: personalPlan.reserveSymbol,
      marketRegime: marketRegime.regime,
      maxSingleStockPct: 15,
    });

    const enriched = res.satelliteOrders.map((p) => {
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
        allocUsd: p.usd,
        estShares: p.last_price && p.last_price > 0 ? p.usd / p.last_price : 0,
        earnDays,
        entryBadge,
      };
    });

    return {
      topSatellites: enriched,
      waitList: res.waitPicks.map((w) => ({
        pick: { symbol: w.symbol } as SeasonalTop50Pick,
        waitReason: w.reason,
      })),
      unallocatedReserveUsd: res.unallocatedReserveUsd,
      reserveRoutingNote: res.reserveRoutingNote,
    };
  }, [
    top50,
    safeBudget,
    satelliteUsd,
    blockedSatelliteSymbols,
    isOwner,
    personalPlan.heldBySymbol,
    personalPlan.totalValue,
    personalPlan.reserveSymbol,
    allocatableCoreUsd,
    marketRegime.regime,
  ]);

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
      {isOwner && <BrokerEvidenceNotice locks={sqlWashSaleLocks} />}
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
                Monthly Buy Calculator
              </CardTitle>
              <CardDescription>
                Choose your deposit, Core basket, and split. Auto-filters overheated stocks (RSI &gt; 68) and sector duplicates.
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
                          {etf.washSaleLocked ? "Purchase paused" : etf.totalPortfolioPct + "% of total"} · fee {etf.fee}
                        </span>
                      </div>
                      <span className="text-sm font-bold text-emerald-400">
                        {formatCurrency(etf.usd, 0)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>{etf.name}</span>
                      <span>
                        {etf.price > 0
                          ? `~${etf.estShares.toFixed(3)} sh @ ${formatCurrency(etf.price)}`
                          : "Quote unavailable"}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500">{etf.role}</div>
                  </div>
                ))}
              </div>

              {ordersPausedForSafety && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  <span>
                    <strong>Safety Fail-Closed:</strong> {ledgerLoadError || "Wash-sale locks could not be verified."} Recommendations paused.
                  </span>
                  <Button type="button" size="sm" variant="outline" onClick={() => router.refresh()}>
                    Retry
                  </Button>
                </div>
              )}

              {personalPlan.lockedCoreReserveUsd > 0 && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  No eligible Core ETFs —{" "}
                  {formatCurrency(personalPlan.lockedCoreReserveUsd, 0)} parked safely in{" "}
                  {personalPlan.reserveSymbol === "CASH"
                    ? "Robinhood Brokerage Cash (SGOV & SHV locked)"
                    : `${personalPlan.reserveSymbol} Reserve`}.
                </div>
              )}

              <p className="text-[11px] text-emerald-200/80">
                Only stage eligible orders with a positive dollar amount. Review the current locks first.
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

              {unallocatedReserveUsd > 0 && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  {reserveRoutingNote ||
                    `${formatCurrency(unallocatedReserveUsd, 0)} routed to ${
                      personalPlan.reserveSymbol === "CASH"
                        ? "Brokerage CASH (SGOV & SHV unavailable)"
                        : `${personalPlan.reserveSymbol} Reserve`
                    } to enforce the 15% single-stock limit.`}
                </div>
              )}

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

      {/* 2. 1-Year / 3-Year / 5-Year Monthly DCA Simulator */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-emerald-400" />
            1Y / 3Y / 5Y Projection ({formatCurrency(safeBudget, 0)}/mo)
          </CardTitle>
          <CardDescription>
            Cash (~4%) vs. SPY (~10%) vs. QQQ (~14%) vs. Core-Satellite (~{((corePct / 100) * 10 + ((100 - corePct) / 100) * 13.5).toFixed(1)}%). Verify live alpha in Sandbox Lab.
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

      {/* 3. Official SEC Form 13F Super-Investor Overlap */}
      <Card>
        <CardHeader className="space-y-3">
          <div>
            <CardTitle className="flex flex-wrap items-center gap-2">
              <Building2 className="h-4 w-4 text-amber-400" />
              SEC Form 13F Super-Investor Overlap
              <Badge variant="warning" className="text-[10px]">
                45-Day Lag · Tie-Breaker Only
              </Badge>
            </CardTitle>
            <CardDescription>
              6 low-turnover compounders (Buffett, Ackman, Terry Smith, Akre, Klarman, Li Lu). Price action leads (~85%); 13F is strictly a tie-breaker.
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
    </div>
  );
}
