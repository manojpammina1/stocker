"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  BookmarkCheck,
  BookOpen,
  Building2,
  Calendar,
  CheckCircle2,
  CheckSquare,
  Clock,
  FileSpreadsheet,
  Loader2,
  Lock,
  PauseCircle,
  ShieldAlert,
  ShieldCheck,
  Square,
  TrendingUp,
} from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import {
  computeLiveMacroHedgeSignal,
  computePersonalizedNextMonthPlan,
  computeSystemicMarketRegime,
  selectPersonalizedSatellites,
  type TransactionRecord,
} from "@/lib/robinhood-sync";
import type { PortfolioLot, SeasonalTop50Pick } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatCurrency, formatPercent } from "@/lib/utils";

interface PlaybookClientProps {
  userId: string;
  isOwner: boolean;
  previewMode: boolean;
  top50: SeasonalTop50Pick[];
  livePrices: Record<string, number>;
  spyMa200: number | null;
  spyHigh52w: number | null;
  initialOwnerLots: PortfolioLot[];
  recentTransactions: TransactionRecord[];
  recentUrgentAlerts: {
    symbol: string;
    headline: string;
    severity_score: number;
    published_at: string;
  }[];
}

const ROBINHOOD_CHECKLIST = [
  {
    id: "rh_transfer",
    title: "Transfer $500 into Robinhood (Dec 28–30)",
    detail:
      "Start the bank ACH transfer before New Year's so funds are settled for Monday, Jan 4 (Jan 1 is a market holiday).",
  },
  {
    id: "rh_drip",
    title: "Turn ON Dividend Reinvestment (DRIP)",
    detail:
      "In Robinhood: Account → Settings → Investing → Dividend Reinvestment → ON. Automatically compounds VOO, VXUS, SCHD & stock dividends.",
  },
  {
    id: "rh_recurring_core",
    title: "Set Monthly Recurring Buys for the 3 Core ETFs ($350/mo)",
    detail:
      "Schedule monthly recurring dollar buys on the last trading day of each month (3:30–3:50 PM ET — beat 1st-of-month inflows over 15Y backtest!): VOO ($193), VXUS ($88), SCHD ($69).",
  },
  {
    id: "rh_jan4_satellites",
    title: "Place 3 Manual Satellite Buys on Mon, Jan 4 (3:30–3:50 PM ET or ≤ VWAP)",
    detail:
      "Skip the chaotic opening 30 min and closing 10 min auction. Place fractional-dollar buys ($50 each) at/below VWAP early day or during 3:30–3:50 PM ET.",
  },
  {
    id: "rh_log_stocker",
    title: "Sync Buys Back to Stocker (1-Click or Robinhood CSV)",
    detail:
      "Click 'Log These Robinhood Orders' below or upload your Robinhood Activity CSV on /portfolio so next month auto-rebalances tax-free.",
  },
];

const KEY_DATES_2027 = [
  {
    date: "Mon, Jan 4",
    badge: "LAUNCH DAY",
    variant: "success" as const,
    title: "Month 1 Execution ($500)",
    detail:
      "Auto-buy Core ($193 VOO / $88 VXUS / $69 SCHD) + 3 Satellites ($50 each) after 9:45 AM ET.",
  },
  {
    date: "Jan 25 – Feb 3",
    badge: "EARNINGS",
    variant: "warning" as const,
    title: "Q4 Earnings Wave",
    detail:
      "TXN (Jan 25), META (Jan 26), V/AAPL (Jan 27), AMD (Feb 1), GOOGL (Feb 2), AMZN (Feb 3). Hold unless URGENT RISK fires.",
  },
  {
    date: "Tue, Feb 16",
    badge: "SEC 13F",
    variant: "default" as const,
    title: "Q4 Super-Investor 13F Filings Drop",
    detail:
      "Stocker auto-syncs Buffett, Ackman, Terry Smith, Akre, Klarman & Li Lu — verify no legend mass-exits.",
  },
  {
    date: "Late March",
    badge: "DAY 90",
    variant: "default" as const,
    title: "90-Day Sandbox Lab Graduation",
    detail:
      "Review your 50 open Sandbox trades & Factor Scorecard to see which signals beat SPY live.",
  },
  {
    date: "May 1, 2027",
    badge: "RAMP DECISION",
    variant: "success" as const,
    title: "Decision Point: Stay $500/mo or Scale to $1,000/mo",
    detail:
      "After 4 live months ($2,000 invested), decide whether to keep $500/mo ($6k/yr) or double to $1,000/mo ($10k/yr).",
  },
  {
    date: "Sep 2027",
    badge: "SALE MONTH",
    variant: "warning" as const,
    title: "Historically Weakest Month (Keep Buying!)",
    detail:
      "Do NOT pause your Robinhood auto-buys in September — red weeks buy discounted Core shares.",
  },
  {
    date: "Jan 5, 2028",
    badge: "TAX UNLOCK",
    variant: "success" as const,
    title: "First 366-Day Long-Term Capital Gains Unlock",
    detail:
      "Jan 4, 2027 shares drop from short-term income tax to lower 0%–15% long-term tax. Safe window to trim >15% winners.",
  },
];

export function PlaybookClient({
  userId,
  isOwner,
  previewMode,
  top50,
  livePrices,
  spyMa200,
  spyHigh52w,
  initialOwnerLots,
  recentTransactions,
  recentUrgentAlerts,
}: PlaybookClientProps) {
  const router = useRouter();
  const [phase, setPhase] = useState<"jan_apr" | "may_ramp">("jan_apr");
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [ownerLots, setOwnerLots] = useState<PortfolioLot[]>(initialOwnerLots);
  const [logBusy, setLogBusy] = useState(false);
  const [logMessage, setLogMessage] = useState<string | null>(null);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("stocker_rh_checklist_v1");
      if (saved) setChecked(JSON.parse(saved));
    } catch {
      // ignore storage errors
    }
  }, []);

  function toggleCheck(id: string) {
    setChecked((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try {
        window.localStorage.setItem("stocker_rh_checklist_v1", JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  const monthlyBudget = phase === "jan_apr" ? 500 : 1000;
  const satCount = phase === "jan_apr" ? 3 : 4;

  // Deterministic Personalized Next-Month Rebalance Engine (uses owner's real Robinhood lots if present)
  const personalPlan = useMemo(
    () =>
      computePersonalizedNextMonthPlan({
        openLots: isOwner ? ownerLots : [],
        recentTransactions: isOwner ? recentTransactions : [],
        livePrices,
        monthlyBudget,
        coreTargetPct: 70,
      }),
    [isOwner, ownerLots, recentTransactions, livePrices, monthlyBudget]
  );

  const blockedSatelliteSymbols = useMemo(() => {
    const s = new Set<string>();
    for (const o of personalPlan.overweightSymbols) s.add(o.symbol);
    for (const w of personalPlan.washSaleLocked) s.add(w.symbol);
    return s;
  }, [personalPlan.overweightSymbols, personalPlan.washSaleLocked]);

  const { satelliteOrders, waitPicks } = useMemo(
    () =>
      selectPersonalizedSatellites({
        top50,
        count: satCount,
        satelliteUsd: personalPlan.recommendedSatUsd,
        blockedSymbols: blockedSatelliteSymbols,
      }),
    [top50, satCount, personalPlan.recommendedSatUsd, blockedSatelliteSymbols]
  );

  const macroSignal = useMemo(
    () => computeLiveMacroHedgeSignal(top50, recentUrgentAlerts),
    [top50, recentUrgentAlerts]
  );

  const marketRegime = useMemo(
    () =>
      computeSystemicMarketRegime({
        spyPrice: livePrices.SPY || 740.23,
        spyMa200,
        spyHigh52w,
      }),
    [livePrices.SPY, spyMa200, spyHigh52w]
  );

  async function logThisMonthsRobinhoodOrders() {
    if (!isOwner) return;
    setLogBusy(true);
    setLogMessage(null);

    const today = new Date().toISOString().slice(0, 10);
    const stamp = Date.now();

    const orderItems = [
      ...personalPlan.coreOrders
        .filter((c) => c.recommendedUsd > 0 && c.price > 0)
        .map((c) => ({
          symbol: c.symbol,
          sleeve: "core" as const,
          usd: c.recommendedUsd,
          price: c.price,
          shares: Number((c.recommendedUsd / c.price).toFixed(6)),
          stopLoss: 20,
        })),
      ...satelliteOrders
        .filter((s) => s.usd > 0 && s.last_price && s.last_price > 0)
        .map((s) => ({
          symbol: s.symbol.toUpperCase(),
          sleeve: "satellite" as const,
          usd: s.usd,
          price: Number(s.last_price),
          shares: Number((s.usd / Number(s.last_price)).toFixed(6)),
          stopLoss: 15,
        })),
    ];

    if (previewMode) {
      const localLots: PortfolioLot[] = orderItems.map((item, idx) => ({
        id: `local-rh-${stamp}-${idx}`,
        user_id: userId,
        symbol: item.symbol,
        sleeve: item.sleeve,
        shares: item.shares,
        entry_price: item.price,
        purchase_date: today,
        target_weight_pct: item.sleeve === "core" ? 25 : 10,
        profit_target_pct: 25,
        stop_loss_pct: item.stopLoss,
        status: "open",
        notes: "Logged via 1-Click Robinhood Quick View",
      }));
      setOwnerLots((prev) => [...localLots, ...prev]);
      setLogMessage(`Preview mode: Logged ${localLots.length} Robinhood orders.`);
      setLogBusy(false);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setLogBusy(false);
      return;
    }

    try {
      const lotPayloads = orderItems.map((item) => ({
        user_id: userId,
        symbol: item.symbol,
        sleeve: item.sleeve,
        shares: item.shares,
        entry_price: item.price,
        purchase_date: today,
        target_weight_pct: item.sleeve === "core" ? 25 : 10,
        profit_target_pct: 25,
        stop_loss_pct: item.stopLoss,
        status: "open",
        notes: `Logged from Robinhood Quick View (${formatCurrency(item.usd, 0)} order)`,
      }));

      const { data: insertedLots, error: lotErr } = await supabase
        .from("portfolio_lots")
        .insert(lotPayloads)
        .select("*");

      if (lotErr) throw lotErr;

      const txPayloads = (insertedLots as PortfolioLot[]).map((lot) => ({
        user_id: userId,
        lot_id: lot.id,
        symbol: lot.symbol,
        action: "buy",
        shares: lot.shares,
        price: lot.entry_price,
        total_amount: Number((Number(lot.shares) * Number(lot.entry_price)).toFixed(2)),
        notes: "1-Click Robinhood Quick View monthly execution",
      }));

      await supabase.from("transactions").insert(txPayloads);

      setOwnerLots((prev) => [...(insertedLots as PortfolioLot[]), ...prev]);
      setLogMessage(
        `Logged ${insertedLots.length} Robinhood orders (${formatCurrency(monthlyBudget, 0)} total) to your private 2027 Portfolio! Next month's rebalance math updated live.`
      );
      router.refresh();
    } catch (err) {
      setLogMessage(
        `Could not log orders: ${err instanceof Error ? err.message : "Unknown error"}`
      );
    } finally {
      setLogBusy(false);
    }
  }

  const completedCount = ROBINHOOD_CHECKLIST.filter((c) => checked[c.id]).length;

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="success">ROBINHOOD TAXABLE BROKERAGE</Badge>
            <Badge variant="secondary">LAUNCH: MON, JAN 4, 2027</Badge>
            {isOwner && personalPlan.hasHoldings && (
              <Badge variant="warning">
                <Lock className="mr-1 h-3 w-3" />
                PERSONALIZED FROM YOUR ROBINHOOD LOTS
              </Badge>
            )}
          </div>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-100 sm:text-3xl">
            2027 Quick-View Investing Cheat Sheet
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            One-page summary of your exact Robinhood monthly orders, Jan–Apr ($500/mo) → May
            ($1,000/mo optional ramp) plan, daily/weekly/monthly routine, and research rules.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPhase("jan_apr")}
            className={`rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
              phase === "jan_apr"
                ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
            }`}
          >
            Phase 1: Jan–Apr ($500/mo)
          </button>
          <button
            type="button"
            onClick={() => setPhase("may_ramp")}
            className={`rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
              phase === "may_ramp"
                ? "border-sky-500/60 bg-sky-500/15 text-sky-300"
                : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-100"
            }`}
          >
            Phase 2: May+ Ramp ($1,000/mo)
          </button>
        </div>
      </div>

      {/* 10-Second Casual Overview: What Is Stocker · Who It's For · Its Edge */}
      <div className="grid gap-3 md:grid-cols-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-1">
          <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">
            What Stocker Is
          </div>
          <p className="text-xs leading-relaxed text-slate-300">
            A calm, automated monthly investing command center combining Global Index Core ETFs,
            Price-Action-First stock ranking, and 24/7 crash &amp; risk alerts.
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-1">
          <div className="text-[11px] font-bold uppercase tracking-wider text-sky-300">
            Who It&apos;s For
          </div>
          <p className="text-xs leading-relaxed text-slate-300">
            Busy monthly investors ($500–$1,000/mo) who want long-term compounding and objective
            rules — without staring at charts or chasing hype.
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-1">
          <div className="text-[11px] font-bold uppercase tracking-wider text-amber-300">
            Its Edge vs. Generic Apps
          </div>
          <p className="text-xs leading-relaxed text-slate-300">
            Price Action leads (~85%: 12–1 Momentum, 200-MA Crash Guard, Drawdown filter), SEC 13F
            acts only as a tie-breaker, and every idea is live-benchmarked vs. <strong>SPY &amp; QQQ</strong>.
          </p>
        </div>
      </div>

      {/* Owner-Only Private Robinhood Live Sync Card (NEVER rendered for friend share link) */}
      {isOwner && (
        <Card className="border-emerald-500/40 bg-emerald-500/[0.04]">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <Badge variant="success">
                    <Lock className="mr-1 h-3 w-3" />
                    OWNER ONLY — HIDDEN FROM FRIENDS
                  </Badge>
                  <span className="text-xs text-slate-400">
                    {personalPlan.hasHoldings
                      ? "Next month's orders below are auto-adjusted from your real Robinhood holdings."
                      : "Sync your real Robinhood buys via CSV or 1-Click Log so next month auto-rebalances tax-free."}
                  </span>
                </div>
                <CardTitle className="mt-1.5 text-base">
                  My Connected Robinhood Account Summary
                </CardTitle>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href="/portfolio"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-slate-950 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/10"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  Import Robinhood CSV
                </Link>
                <Button size="sm" onClick={logThisMonthsRobinhoodOrders} disabled={logBusy}>
                  {logBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  Log These {personalPlan.coreOrders.length + satelliteOrders.length} Robinhood Orders
                </Button>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {logMessage && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
                {logMessage}
              </div>
            )}

            {personalPlan.hasHoldings ? (
              <>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-3">
                    <div className="text-[11px] uppercase text-slate-400">Real Robinhood Value</div>
                    <div className="mt-0.5 text-xl font-bold text-slate-100">
                      {formatCurrency(personalPlan.totalValue)}
                    </div>
                    <div
                      className={`text-xs font-medium ${
                        personalPlan.totalPnlUsd >= 0 ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {formatCurrency(personalPlan.totalPnlUsd)} (
                      {formatPercent(personalPlan.totalPnlPct)})
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-3">
                    <div className="text-[11px] uppercase text-slate-400">
                      Live Core vs. Satellite
                    </div>
                    <div className="mt-0.5 text-xl font-bold text-emerald-300">
                      {personalPlan.corePct.toFixed(1)}% / {personalPlan.satPct.toFixed(1)}%
                    </div>
                    <div className="text-xs text-slate-400">
                      Target 70/30 → Next mo: {formatCurrency(personalPlan.recommendedCoreUsd, 0)}{" "}
                      Core / {formatCurrency(personalPlan.recommendedSatUsd, 0)} Sat
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-3">
                    <div className="text-[11px] uppercase text-slate-400">Open Lots Tracked</div>
                    <div className="mt-0.5 text-xl font-bold text-sky-300">
                      {ownerLots.length} lots
                    </div>
                    <div className="text-xs text-slate-400">
                      {personalPlan.longTermReadyCount} already 366d+ Long-Term
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-3">
                    <div className="text-[11px] uppercase text-slate-400">Guardrail Alerts</div>
                    <div className="mt-0.5 text-xl font-bold text-amber-300">
                      {personalPlan.overweightSymbols.length +
                        personalPlan.washSaleLocked.length +
                        personalPlan.trailingStopAlerts.length}{" "}
                      active
                    </div>
                    <div className="text-xs text-slate-400">
                      Overweight, 30d Wash-Sale &amp; Trailing Stop
                    </div>
                  </div>
                </div>

                {(personalPlan.overweightSymbols.length > 0 ||
                  personalPlan.washSaleLocked.length > 0 ||
                  personalPlan.trailingStopAlerts.length > 0) && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-1 text-xs text-amber-200">
                    <div className="font-semibold flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Active Robinhood Account Guardrails
                    </div>
                    {personalPlan.overweightSymbols.map((o) => (
                      <div key={o.symbol}>
                        • <strong>{o.symbol}</strong> is {o.pct.toFixed(1)}% of your account (&gt;15%
                        cap) — auto-skipped from next month&apos;s buys; trim excess after 366d.
                      </div>
                    ))}
                    {personalPlan.washSaleLocked.map((w) => (
                      <div key={w.symbol}>
                        • <strong>{w.symbol}</strong> sold recently —{" "}
                        <strong>30-Day Wash-Sale Lock</strong> active until {w.clearDate}.
                      </div>
                    ))}
                    {personalPlan.trailingStopAlerts.map((t) => (
                      <div key={t.symbol}>
                        • <strong>{t.symbol}</strong> is down {t.pnlPct.toFixed(1)}% (≤ -15% rule) —
                        review thesis on{" "}
                        <Link href={`/ticker/${t.symbol}`} className="underline">
                          /ticker/{t.symbol}
                        </Link>
                        .
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2.5 text-xs text-slate-300">
                No Robinhood lots logged yet. On <strong>Monday, Jan 4</strong> (or anytime you
                export your Robinhood Activity CSV), click{" "}
                <strong className="text-emerald-300">Log These 6 Robinhood Orders</strong> or{" "}
                <strong className="text-emerald-300">Import Robinhood CSV</strong> — from Month 2
                onward, Stocker automatically routes more dollars to whichever Core ETF (`VOO`,
                `VXUS`, `SCHD`) is lagging target weight without selling or paying taxes!
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Top 4 KPI Summary Strip */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
            Active Monthly Plan
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-100">
            {formatCurrency(monthlyBudget, 0)} / mo
          </div>
          <div className="mt-1 text-xs text-slate-400">
            {formatCurrency(personalPlan.recommendedCoreUsd, 0)} Core +{" "}
            {formatCurrency(personalPlan.recommendedSatUsd, 0)} Satellites
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            2027 Annual Cash Target
          </div>
          <div className="mt-1 text-2xl font-bold text-sky-300">$6,000 – $10,000</div>
          <div className="mt-1 text-xs text-slate-400">
            $500×12 = $6k guaranteed · $1k May ramp = $10k
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Robinhood Tax Edge
          </div>
          <div className="mt-1 text-2xl font-bold text-amber-300">366+ Days</div>
          <div className="mt-1 text-xs text-slate-400">
            Hold winners &ge; 366d for 0%–15% tax (vs 22%–37%)
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Satellite Protection Rule
          </div>
          <div className="mt-1 text-2xl font-bold text-rose-300">-15% to -20%</div>
          <div className="mt-1 text-xs text-slate-400">
            Trailing stop off peak on Satellites · Never sell Core
          </div>
        </div>
      </div>

      {/* Exact Robinhood Order Ticket (Side by Side: Core Auto-Buys + Satellite Manual Buys) */}
      <div className="grid gap-4 lg:grid-cols-12">
        {/* Core ETFs Ticket */}
        <Card className="lg:col-span-5 border-emerald-500/30">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <Badge variant="success">
                {personalPlan.hasHoldings
                  ? "NEXT MONTH TAX-FREE REBALANCE CORE"
                  : "ROBINHOOD AUTO-RECURRING (70%)"}
              </Badge>
              <span className="text-lg font-bold text-emerald-300">
                {formatCurrency(personalPlan.recommendedCoreUsd, 0)}/mo
              </span>
            </div>
            <CardTitle className="text-base pt-1">3-ETF Global Diversified Core</CardTitle>
            <CardDescription className="text-xs">
              {personalPlan.hasHoldings
                ? "Auto-adjusted from your real Robinhood balances so underweight ETFs catch up without selling."
                : "Set once on Robinhood Recurring Investments (1st trading day of every month). Never sell."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {personalPlan.coreOrders.map((etf) => (
              <div
                key={etf.symbol}
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/80 p-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Link
                      href={`/ticker/${etf.symbol}`}
                      className="text-base font-bold text-slate-100 hover:text-emerald-300"
                    >
                      {etf.symbol}
                    </Link>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                      fee {etf.fee}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 truncate">{etf.role}</div>
                  {etf.rebalanceNote && (
                    <div className="text-[10px] font-medium text-emerald-300 mt-0.5">
                      {etf.rebalanceNote}
                    </div>
                  )}
                </div>
                <div className="text-right shrink-0">
                  <div className="text-base font-bold text-emerald-400">
                    {formatCurrency(etf.recommendedUsd, 0)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    ~{(etf.recommendedUsd / etf.price).toFixed(2)} sh @ {formatCurrency(etf.price)}
                  </div>
                </div>
              </div>
            ))}
            <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/20 px-3 py-2 text-[11px] text-emerald-200">
              <strong>Why not only VOO?</strong> VOO is 100% U.S. (~32% in 7 tech giants). VXUS adds
              8,500+ global stocks and SCHD adds cash-rich dividend/value ballast.
            </div>
          </CardContent>
        </Card>

        {/* Satellite Ticket */}
        <Card className="lg:col-span-7 border-sky-500/30">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <Badge variant="default">ROBINHOOD MANUAL BUYS (30%)</Badge>
              <span className="text-lg font-bold text-sky-300">
                {formatCurrency(personalPlan.recommendedSatUsd, 0)}/mo
              </span>
            </div>
            <CardTitle className="text-base pt-1">
              Top {satelliteOrders.length} Filtered Satellites (3:30–3:50 PM ET or &le; VWAP)
            </CardTitle>
            <CardDescription className="text-xs">
              Automated Price-Action-First ranking (12–1 Momentum + Drawdown Guard + RSI &le; 68 +
              13F tie-breaker), skipping any &gt;15% overweight or 30d wash-sale symbols.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-2.5 sm:grid-cols-2">
              {satelliteOrders.map((pick) => {
                const existingHeld = personalPlan.heldBySymbol[pick.symbol.toUpperCase()];
                return (
                  <div
                    key={pick.symbol}
                    className="rounded-lg border border-slate-800 bg-slate-950/85 p-3 space-y-1.5"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <Link
                          href={`/ticker/${pick.symbol}`}
                          className="text-base font-bold text-slate-100 hover:text-sky-300"
                        >
                          {pick.symbol}
                        </Link>
                        <Badge
                          variant={(pick.rsi_14 ?? 50) < 64 ? "success" : "warning"}
                          className="text-[10px]"
                        >
                          {(pick.rsi_14 ?? 50) < 64 ? "BUY ZONE" : "SCALE IN"}
                        </Badge>
                      </div>
                      <span className="text-base font-bold text-emerald-400">
                        {formatCurrency(pick.usd, 0)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
                      <span>{formatCurrency(pick.last_price)}</span>
                      {pick.momentum_12_1_pct != null && (
                        <span className="text-sky-300 font-semibold">
                          12–1 Mom {formatPercent(pick.momentum_12_1_pct)}
                        </span>
                      )}
                      {pick.rsi_14 != null && (
                        <span className="text-slate-400">RSI {pick.rsi_14.toFixed(0)}</span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      {(pick.superinvestor_count ?? 0) > 0 && (
                        <Badge variant="warning" className="text-[10px]">
                          <Building2 className="mr-1 h-2.5 w-2.5" />
                          {pick.superinvestor_count}/6 Legends
                        </Badge>
                      )}
                      {existingHeld && (
                        <span className="rounded bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 text-emerald-300">
                          Held: {formatCurrency(existingHeld.marketValue, 0)}
                        </span>
                      )}
                      {pick.next_earnings_date && (
                        <span className="rounded bg-slate-900 px-1.5 py-0.5 text-slate-400">
                          Earnings: {pick.next_earnings_date}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {waitPicks.length > 0 && (
              <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2.5 space-y-1">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                  <PauseCircle className="h-3.5 w-3.5" />
                  Wait List (Auto-Skipped This Month)
                </div>
                <div className="grid gap-1 sm:grid-cols-2 text-[11px] text-slate-300">
                  {waitPicks.map((w) => (
                    <div key={w.symbol}>
                      <Link
                        href={`/ticker/${w.symbol}`}
                        className="font-bold text-amber-200 hover:underline"
                      >
                        {w.symbol}
                      </Link>
                      : <span className="text-slate-400">{w.reason}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Live Systemic Crash Regime (2008 / COVID Price-Action Guard) + Macro & Crisis Hedge Radar */}
      <Card
        className={
          marketRegime.regime === "systemic_crash"
            ? "border-rose-500/50 bg-rose-500/[0.08]"
            : marketRegime.regime === "correction" || macroSignal.hasActiveUrgentAlert
            ? "border-amber-500/45 bg-amber-500/[0.06]"
            : "border-slate-800 bg-slate-900/40"
        }
      >
        <CardHeader className="pb-3 space-y-2.5">
          {/* Systemic Crash Price-Action Regime Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/90 bg-slate-950/75 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={
                  marketRegime.regime === "systemic_crash"
                    ? "danger"
                    : marketRegime.regime === "correction"
                    ? "warning"
                    : "success"
                }
              >
                {marketRegime.regime === "systemic_crash"
                  ? "🔴 2008 / COVID CRASH MODE"
                  : marketRegime.regime === "correction"
                  ? "🟡 CORRECTION WARNING"
                  : "🟢 BULL REGIME"}
              </Badge>
              <span className="text-xs font-semibold text-slate-200">
                SPY {formatCurrency(marketRegime.spyPrice)}
                {marketRegime.spyMa200
                  ? ` · 200-MA ${formatCurrency(marketRegime.spyMa200)} (${
                      marketRegime.belowMa200 ? "BELOW" : "ABOVE"
                    })`
                  : ""}
                {marketRegime.spyHigh52w
                  ? ` · ${marketRegime.drawdownPct.toFixed(1)}% from 52W High`
                  : ""}
              </span>
            </div>
            <span className="text-[11px] text-slate-400">
              Price Action leads headlines (2008 / 2020 COVID auto-detector)
            </span>
          </div>
          <p className="text-xs leading-relaxed text-slate-300">{marketRegime.actionSummary}</p>

          {/* Geopolitical / Urgent News Contrarian & Hedge Signal */}
          <div className="border-t border-slate-800/80 pt-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={macroSignal.hasActiveUrgentAlert ? "danger" : "secondary"}>
                  {macroSignal.hasActiveUrgentAlert
                    ? `ACTIVE ${macroSignal.alertSeverity}/10 MACRO ALERT (${macroSignal.alertSymbol})`
                    : "CRISIS & MACRO HEDGE RADAR"}
                </Badge>
                <span className="text-xs font-bold text-amber-200">{macroSignal.actionTitle}</span>
              </div>
              <Link
                href="/discover"
                className="text-xs font-semibold text-emerald-400 hover:underline"
              >
                View Gold, Bonds &amp; Defense in Top 50 →
              </Link>
            </div>
            {macroSignal.alertHeadline && (
              <div className="mt-1 text-xs font-medium text-rose-200">
                Trigger: &ldquo;{macroSignal.alertHeadline}&rdquo;{" "}
                <span className="text-amber-300 font-normal">
                  (Contrarian check: verify SPY vs. 200-MA before reacting to scary headlines)
                </span>
              </div>
            )}
            <CardDescription className="text-xs text-slate-300 mt-1">
              {macroSignal.actionDetail}
            </CardDescription>
          </div>
        </CardHeader>
        {macroSignal.hedges.length > 0 && (
          <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {macroSignal.hedges.slice(0, 4).map((h) => (
              <div
                key={h.symbol}
                className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5 space-y-1"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <Link
                    href={`/ticker/${h.symbol}`}
                    className="font-bold text-sm text-slate-100 hover:text-amber-300"
                  >
                    {h.symbol}
                  </Link>
                  <Badge
                    variant={
                      h.status === "BUY / HEDGE ZONE"
                        ? "success"
                        : h.status === "CASH BUNKER"
                        ? "default"
                        : h.status === "OVERHEATED — WAIT"
                        ? "warning"
                        : "secondary"
                    }
                    className="text-[9px]"
                  >
                    {h.status}
                  </Badge>
                </div>
                <div className="text-[11px] text-slate-400 truncate">{h.companyName}</div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-200 font-semibold">{formatCurrency(h.price)}</span>
                  <span className={h.mom121 >= 0 ? "text-emerald-300 font-medium" : "text-rose-300"}>
                    12–1 {h.mom121 >= 0 ? "+" : ""}
                    {h.mom121.toFixed(1)}% · RSI {h.rsi14.toFixed(0)}
                  </span>
                </div>
              </div>
            ))}
          </CardContent>
        )}
      </Card>

      {/* Robinhood Pre-Launch Interactive Checklist + Quick Routine Side-by-Side */}
      <div className="grid gap-4 lg:grid-cols-12">
        <Card className="lg:col-span-6">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <CardTitle className="flex items-center gap-2 text-base">
                <BookmarkCheck className="h-4 w-4 text-emerald-400" />
                Robinhood Launch Checklist (Dec 27 – Jan 4)
              </CardTitle>
              <Badge variant={completedCount === ROBINHOOD_CHECKLIST.length ? "success" : "secondary"}>
                {completedCount}/{ROBINHOOD_CHECKLIST.length} Done
              </Badge>
            </div>
            <CardDescription className="text-xs">
              Click each step as you finish it (saved automatically on your browser).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {ROBINHOOD_CHECKLIST.map((item) => {
              const isDone = !!checked[item.id];
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => toggleCheck(item.id)}
                  className={`w-full text-left flex items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                    isDone
                      ? "border-emerald-500/30 bg-emerald-500/10"
                      : "border-slate-800 bg-slate-950/70 hover:bg-slate-900/70"
                  }`}
                >
                  {isDone ? (
                    <CheckSquare className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                  ) : (
                    <Square className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                  )}
                  <div className="space-y-0.5">
                    <div
                      className={`text-xs font-semibold ${
                        isDone ? "line-through text-emerald-300/80" : "text-slate-100"
                      }`}
                    >
                      {item.title}
                    </div>
                    <div className="text-[11px] leading-snug text-slate-400">{item.detail}</div>
                  </div>
                </button>
              );
            })}
          </CardContent>
        </Card>

        {/* Quick 4-Speed Routine */}
        <Card className="lg:col-span-6">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Clock className="h-4 w-4 text-sky-400" />
              What to Check (Daily / Weekly / Monthly / Quarterly)
            </CardTitle>
            <CardDescription className="text-xs">
              Spend 15 minutes a month — let Stocker&apos;s 24/7 worker watch the market for you.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {[
              {
                tag: "DAILY (0–2m)",
                variant: "secondary" as const,
                text: "Do nothing on normal ±1–2% moves. Check Right-Side Live News or Discord ONLY if URGENT RISK (≥7), -5% drop, or 48h Earnings fires.",
                href: "/news",
              },
              {
                tag: "WEEKLY (5m)",
                variant: "default" as const,
                text: "Sunday check: glance at Top 50 & Radar for big catalysts/IPOs and Sandbox Factor Scorecard to see which signals beat SPY.",
                href: "/sandbox",
              },
              {
                tag: "MONTHLY (10m)",
                variant: "success" as const,
                text: "1st trading day: Robinhood auto-buys 70% Core ETFs → you buy 30% into top BUY ZONE satellites (RSI < 65, no earnings in 7d) → sync CSV or click Log Orders.",
                href: "/strategy",
              },
              {
                tag: "QUARTERLY (15m)",
                variant: "warning" as const,
                text: "Feb 16 / May 16 / Aug 16 / Nov 16: Audit fresh SEC 13F exits, check 366-Day Tax Timers, and trim any single stock > 15% of account.",
                href: "/strategy",
              },
            ].map((r) => (
              <div
                key={r.tag}
                className="flex items-start justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3"
              >
                <div className="space-y-1">
                  <Badge variant={r.variant} className="text-[10px]">
                    {r.tag}
                  </Badge>
                  <p className="text-xs leading-relaxed text-slate-300">{r.text}</p>
                </div>
                <Link
                  href={r.href}
                  className="shrink-0 text-emerald-400 hover:text-emerald-300 mt-1"
                  aria-label={`Open ${r.tag}`}
                >
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      {/* Buy vs Pull-Out Rules Quick Strip */}
      <div className="grid gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-4 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-emerald-300">
            <CheckCircle2 className="h-4 w-4" />
            Buy In (Green Lights)
          </div>
          <ul className="space-y-1.5 text-xs text-slate-200">
            <li>• Core ETFs: Auto-buy on <strong>last trading day of month</strong> (beat 1st-day inflows over 15Y).</li>
            <li>• Satellites: Above 200-MA, calm RSI 40–65, 12–1 Mom &ge; +15%.</li>
            <li>• Best fill window: <strong>&le; VWAP</strong> early day OR <strong>3:30–3:50 PM ET</strong> (skip last 10m).</li>
            <li>• Avoid buying 1–5 days right before earnings.</li>
          </ul>
        </div>

        <div className="rounded-xl border border-amber-500/35 bg-amber-500/5 p-4 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-amber-300">
            <ShieldCheck className="h-4 w-4" />
            Hold &amp; Tax Rules (Robinhood)
          </div>
          <ul className="space-y-1.5 text-xs text-slate-200">
            <li>• Never cap winners at +15% — let compounders run.</li>
            <li>
              • Hold winners <strong>&ge; 366 days</strong> for lower 0%–15% long-term tax.
            </li>
            <li>
              • Watch the <strong>30-day Wash-Sale Rule</strong>: if you sell a stock at a loss,
              don&apos;t rebuy it within 30 days.
            </li>
          </ul>
        </div>

        <div className="rounded-xl border border-rose-500/35 bg-rose-500/5 p-4 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-rose-300">
            <ShieldAlert className="h-4 w-4" />
            Pull Out / Trim (Satellites Only)
          </div>
          <ul className="space-y-1.5 text-xs text-slate-200">
            <li>
              • Trailing stop hit: <strong>-15% to -20%</strong> below stock&apos;s peak.
            </li>
            <li>
              • Live News / Discord flags <strong>URGENT RISK (&ge; 7/10)</strong>.
            </li>
            <li>• Breaks below 200-MA + negative 12–1 Mom at quarter check.</li>
            <li>
              • 1 stock exceeds <strong>15% of account</strong> → trim excess into Core.
            </li>
          </ul>
        </div>
      </div>

      {/* 2027 Key Dates Timeline */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Calendar className="h-4 w-4 text-emerald-400" />
            Your 2027 Key Dates Timeline
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          {KEY_DATES_2027.map((item) => (
            <div
              key={item.date}
              className="rounded-lg border border-slate-800 bg-slate-950/75 p-3 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-100">{item.date}</span>
                <Badge variant={item.variant} className="text-[10px]">
                  {item.badge}
                </Badge>
              </div>
              <div className="text-xs font-semibold text-emerald-300">{item.title}</div>
              <p className="text-[11px] leading-snug text-slate-400">{item.detail}</p>
            </div>
          ))}
        </CardContent>
      </Card>

      {/* Compact Research Backing Footer */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <BookOpen className="h-4 w-4 text-sky-400" />
              Research Proof Behind Every Number
            </CardTitle>
            <Link
              href="/strategy"
              className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-400 hover:underline"
            >
              Open Full Simulator &amp; SEC 13F Explorer <TrendingUp className="h-3.5 w-3.5" />
            </Link>
          </div>
        </CardHeader>
        <CardContent className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4 text-xs">
          <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            <div className="font-bold text-slate-100">12–1 Month Momentum</div>
            <div className="text-[11px] text-emerald-400">Jegadeesh &amp; Titman (1993)</div>
            <p className="mt-1 text-[11px] text-slate-400">
              12-month winners (skipping last month) outperform lagging stocks by +8–12%/yr over the
              next 3–12 months.
            </p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            <div className="font-bold text-slate-100">Quality &amp; Profitability</div>
            <div className="text-[11px] text-emerald-400">Fama-French 5F &amp; AQR QMJ</div>
            <p className="mt-1 text-[11px] text-slate-400">
              High cash flow, strong margins, and safe debt outperform weak hype stocks and cushion
              crashes.
            </p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            <div className="font-bold text-slate-100">Low-Turnover SEC 13F</div>
            <div className="text-[11px] text-emerald-400">Official SEC EDGAR Filings</div>
            <p className="mt-1 text-[11px] text-slate-400">
              Multi-year compounders (Buffett, Ackman, Terry Smith, Akre, Klarman, Li Lu) hold 3–10
              yrs so 45d lag stays profitable.
            </p>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            <div className="font-bold text-slate-100">Disposition Effect &amp; Tax</div>
            <div className="text-[11px] text-emerald-400">Odean (1998) &amp; IRS 366d Rule</div>
            <p className="mt-1 text-[11px] text-slate-400">
              Trailing stops protect downside without capping +50% winners, while holding &ge;366d
              cuts federal capital gains tax.
            </p>
          </div>
        </CardContent>
      </Card>

      {!isOwner && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 px-4 py-2.5 text-xs text-slate-400">
          <span className="flex items-center gap-2">
            <Lock className="h-3.5 w-3.5 text-emerald-400" />
            Viewing shared Friend mode — private Robinhood holdings &amp; personalized rebalancing
            are strictly owner-only.
          </span>
          <Link href="/login" className="font-semibold text-emerald-400 hover:underline shrink-0">
            Owner Sign In →
          </Link>
        </div>
      )}
    </div>
  );
}
