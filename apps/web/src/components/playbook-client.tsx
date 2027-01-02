"use client";

import { PendingSatelliteBudget, type SatelliteFundingSyncState } from "@/components/pending-satellite-budget";
import { BrokerEvidenceNotice, useOrderQuotes } from "@/components/order-safety";
import { incompleteValuation, type SqlPortfolioSummaryRow } from "@/lib/robinhood-sync";

import { useCallback, useEffect, useMemo, useState } from "react";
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
  getTodayNewYorkIso,
  selectPersonalizedSatellites,
  type SqlWashSaleLock,
  type TransactionRecord,
} from "@/lib/robinhood-sync";
import type { PortfolioLot, SeasonalTop50Pick } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatCurrency, formatPercent } from "@/lib/utils";

interface PlaybookClientProps {
  sqlSummary?: SqlPortfolioSummaryRow[];
  userId: string;
  isOwner: boolean;
  previewMode: boolean;
  top50: SeasonalTop50Pick[];
  livePrices: Record<string, number>;
  spyMa200: number | null;
  spyHigh52w: number | null;
  spyQuoteStale?: boolean;
  initialOwnerLots: PortfolioLot[];
  recentTransactions: TransactionRecord[];
  sqlWashSaleLocks?: SqlWashSaleLock[];
  inactiveSymbols?: string[];
  washSaleUnavailable?: boolean;
  ledgerLoadError?: string | null;
  recentUrgentAlerts: {
    symbol: string;
    headline: string;
    severity_score: number;
    published_at: string;
  }[];
}

const ROBINHOOD_CHECKLIST = [
  {
    id: "rh_drip",
    title: "1. Turn ON Dividend Reinvestment (DRIP) in Robinhood",
    detail: "Account → Settings → Investing → Dividend Reinvestment → ON.",
  },
  {
    id: "rh_month1_core",
    title: "2. Buy Month 1 Growth Core ($350) — Thu Dec 31 or Mon Jan 4 (3:30–3:50 PM ET)",
    detail: "Use Buy in Dollars: VOO ($175) · QQQM ($88) · VXUS ($87).",
  },
  {
    id: "rh_month1_sats",
    title: "3. Buy Top 2 Concentrated Satellites ($150) — 3:30–3:50 PM ET (or ≤ VWAP)",
    detail: "Use Buy in Dollars: TXN ($75) · LLY ($75).",
  },
  {
    id: "rh_sgov_park",
    title: "4. Park Remaining $1,625 in SGOV (0–3M U.S. T-Bills)",
    detail:
      "$1,500 reserved for Jan/Feb/Mar ($500×3) + $125 Dip Sniper cash. Earns ~4–5% yield vs 0% idle cash.",
  },
  {
    id: "rh_log_stocker",
    title: "5. Click 'Log These 5 Orders' in Stocker",
    detail: "Starts 366-day long-term tax timers, winner pyramiding, and tax-free Month 2 rebalancing.",
  },
];

const KEY_DATES_2027 = [
  {
    date: "Thu, Dec 31 / Mon, Jan 4",
    badge: "LAUNCH",
    variant: "success" as const,
    title: "Month 1 Balanced Boost ($500 + $1,625 SGOV)",
    detail:
      "Buy Growth Core ($175 VOO / $88 QQQM / $87 VXUS) + Top 2 Satellites ($75 each) during 3:30–3:50 PM ET; park $1,625 in SGOV.",
  },
  {
    date: "Jan 25 – Feb 8",
    badge: "EARNINGS",
    variant: "warning" as const,
    title: "Q4 Earnings Wave",
    detail:
      "TXN (Jan 25), V/AAPL (Jan 27), LLY/GOOGL (Feb 2), AMZN (Feb 3), MAR/KO (Feb 8). Hold unless URGENT RISK thesis break fires.",
  },
  {
    date: "Fri, Jan 29",
    badge: "MONTH 2",
    variant: "default" as const,
    title: "Last Trading Day of January",
    detail:
      "Month 2 rebalance buy window (3:30–3:50 PM ET) — ahead of Feb 1st 401(k)/pension inflows.",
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
      "Compare your 90d Sandbox Factor Scorecard live against BOTH SPY and QQQ.",
  },
  {
    date: "Fri, Apr 30",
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
      "Do NOT pause your Robinhood Core buys in September — red weeks buy discounted shares.",
  },
  {
    date: "Jan 2028",
    badge: "TAX UNLOCK",
    variant: "success" as const,
    title: "First 366-Day Long-Term Capital Gains Unlock",
    detail:
      "Month 1 shares drop from short-term income tax to lower 0%–15% long-term tax. Safe window to trim >15% winners.",
  },
];

export function PlaybookClient({
  userId,
  isOwner,
  previewMode,
  top50: ranked,
  inactiveSymbols = [],
  livePrices: initialPrices,
  spyMa200,
  spyHigh52w,
  spyQuoteStale: initialSpyStale = false,
  initialOwnerLots,
  sqlSummary: initialSummary = [],
  recentTransactions: initialTransactions,
  sqlWashSaleLocks: initialWashLocks = [],
  washSaleUnavailable: initialWashUnavailable = false,
  ledgerLoadError: initialLedgerError = null,
  recentUrgentAlerts,
}: PlaybookClientProps) {
  const router = useRouter();
  const { prices: livePrices, top50, unavailable, spyChanged } = useOrderQuotes(
    "playbook-live-prices", previewMode, ranked, initialPrices, inactiveSymbols
  );
  const spyQuoteStale = spyChanged ? !livePrices.SPY : initialSpyStale;
  const todayEt = getTodayNewYorkIso();
  const [viewTab, setViewTab] = useState<"everyday" | "playbook">("everyday");
  const [hasFundedSatelliteCycle, setHasFundedSatelliteCycle] = useState(false);
  const [fundingSync, setFundingSync] = useState<SatelliteFundingSyncState | null>(null);
  const handleFundedCycle = useCallback((funded: boolean, sync?: SatelliteFundingSyncState) => {
    setHasFundedSatelliteCycle(funded);
    setFundingSync((prev) => {
      if (!sync) return prev;
      if (
        prev &&
        prev.fundedCycle === sync.fundedCycle &&
        prev.optionalReserveRecorded === sync.optionalReserveRecorded &&
        prev.coreCommitmentRemaining === sync.coreCommitmentRemaining
      ) {
        return prev;
      }
      return sync;
    });
  }, []);
  const [phase, setPhase] = useState<"jan_apr" | "may_ramp">("jan_apr");
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [sqlSummary, setSummary] = useState(initialSummary);
  const [ownerLots, setOwnerLots] = useState<PortfolioLot[]>(initialOwnerLots);
  const [recentTransactions, setRecentTransactions] =
    useState<TransactionRecord[]>(initialTransactions);
  const [sqlWashSaleLocks, setSqlWashSaleLocks] = useState<SqlWashSaleLock[]>(initialWashLocks);
  const [washSaleUnavailable, setWashSaleUnavailable] = useState<boolean>(initialWashUnavailable);
  const [ledgerLoadError, setLedgerLoadError] = useState<string | null>(initialLedgerError);
  const [retryingLedger, setRetryingLedger] = useState(false);
  const [logBusy, setLogBusy] = useState(false);
  const [logMessage, setLogMessage] = useState<string | null>(null);
  const [fillModalOpen, setFillModalOpen] = useState(false);
  const [fillsConfirmed, setFillsConfirmed] = useState(false);
  const [fillDate, setFillDate] = useState<string>(todayEt);
  const [draftFills, setDraftFills] = useState<
    {
      symbol: string;
      sleeve: "core" | "satellite" | "reserve";
      shares: string;
      price: string;
      fees: string;
      included: boolean;
      missingQuote?: boolean;
    }[]
  >([]);
  const [fillError, setFillError] = useState<string | null>(null);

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

  async function refreshOwnerLedger() {
    if (!isOwner || previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;
    setRetryingLedger(true);
    setLedgerLoadError("Refreshing ledger.");
    try {
      const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      const [lotsRes, txRes, washRes, sumRes] = await Promise.all([
        supabase
          .from("portfolio_lots")
          .select("*")
          .neq("status", "closed")
          .order("purchase_date", { ascending: false }),
        supabase
          .from("transactions")
          .select("id,symbol,action,shares,price,total_amount,realized_pnl,executed_at,notes")
          .eq("action", "sell")
          .gte("executed_at", fortyFiveDaysAgo)
          .order("executed_at", { ascending: false }),
        supabase.rpc("get_active_wash_sale_locks"),
        supabase.rpc("get_owner_portfolio_summary", { p_live_prices: livePrices }),
      ]);
      if (sumRes.error || lotsRes.error || txRes.error || washRes.error || !Array.isArray(washRes.data)) {
        setWashSaleUnavailable(Boolean(washRes.error || txRes.error));
        setLedgerLoadError(
          washRes.error?.message ||
            lotsRes.error?.message ||
            txRes.error?.message ||
            "Could not refresh owner holdings or wash-sale locks."
        );
        return;
      }
      setSummary(sumRes.data ?? []);
      setOwnerLots((lotsRes.data as PortfolioLot[] | null) ?? []);
      setRecentTransactions((txRes.data as TransactionRecord[] | null) ?? []);
      setSqlWashSaleLocks((washRes.data as SqlWashSaleLock[] | null) ?? []);
      setWashSaleUnavailable(false);
      setLedgerLoadError(null);
    } catch {
      setLedgerLoadError("Could not refresh ledger.");
    } finally {
      setRetryingLedger(false);
    }
  }

  const ordersPausedForSafety = Boolean(
    isOwner && !previewMode && (washSaleUnavailable || ledgerLoadError || incompleteValuation(ownerLots, livePrices, sqlSummary, todayEt))
  );
  const monthlyBudget = phase === "jan_apr" ? 500 : 1000;
  // H5: Consistent Top 2 Concentrated Balanced Boost policy across $500 and $1,000
  const satCount = 2;

  const marketRegime = useMemo(
    () =>
      computeSystemicMarketRegime({
        spyPrice: livePrices.SPY || 0,
        spyMa200,
        spyHigh52w,
        spyQuoteStale,
      }),
    [livePrices.SPY, spyMa200, spyHigh52w, spyQuoteStale]
  );

  const personalPlan = useMemo(
    () =>
      computePersonalizedNextMonthPlan({
        sqlSummary,
        openLots: isOwner ? ownerLots : [],
        recentTransactions: isOwner ? recentTransactions : [],
        sqlWashSaleLocks: isOwner ? sqlWashSaleLocks : [],
        unavailableSymbols: unavailable,
        livePrices,
        monthlyBudget: ordersPausedForSafety ? 0 : monthlyBudget,
        coreTargetPct: 70,
        asOfDateStr: todayEt,
      }),
    [
      isOwner,
      sqlSummary,
      ownerLots,
      recentTransactions,
      sqlWashSaleLocks,
      unavailable,
      livePrices,
      monthlyBudget,
      ordersPausedForSafety,
      todayEt,
    ]
  );

  const blockedSatelliteSymbols = useMemo(() => {
    const s = new Set<string>();
    for (const o of personalPlan.overweightSymbols) s.add(o.symbol);
    for (const w of personalPlan.washSaleLocked) s.add(w.symbol);
    return s;
  }, [personalPlan.overweightSymbols, personalPlan.washSaleLocked]);

  const allocatableCoreUsd = Math.max(
    0,
    personalPlan.recommendedCoreUsd - personalPlan.lockedCoreReserveUsd
  );

  const { satelliteOrders, waitPicks, unallocatedReserveUsd, reserveRoutingNote } = useMemo(
    () =>
      selectPersonalizedSatellites({
        top50,
        count: satCount,
        satelliteUsd: hasFundedSatelliteCycle ? 0 : personalPlan.recommendedSatUsd,
        blockedSymbols: blockedSatelliteSymbols,
        heldBySymbol: isOwner ? personalPlan.heldBySymbol : undefined,
        currentInvestedTotal: isOwner ? personalPlan.totalValue : 0,
        coreAllocatedUsd: allocatableCoreUsd,
        monthlyBudget,
        reserveSymbol: personalPlan.reserveSymbol,
        marketRegime: marketRegime.regime,
        maxSingleStockPct: 15,
      }),
    [
      top50,
      satCount,
      personalPlan.recommendedSatUsd,
      hasFundedSatelliteCycle,
      personalPlan.heldBySymbol,
      personalPlan.totalValue,
      personalPlan.reserveSymbol,
      allocatableCoreUsd,
      blockedSatelliteSymbols,
      isOwner,
      monthlyBudget,
      marketRegime.regime,
    ]
  );

  const macroSignal = useMemo(
    () =>
      computeLiveMacroHedgeSignal(top50, recentUrgentAlerts, {
        reserveSymbol: personalPlan.reserveSymbol,
        blockedSymbols: blockedSatelliteSymbols,
      }),
    [top50, recentUrgentAlerts, personalPlan.reserveSymbol, blockedSatelliteSymbols]
  );

  // Dynamic Launch Checklist always synchronized with live Balanced Boost orders & reserveSymbol (L1, N4, R12)
  const dynamicChecklist = useMemo(() => {
    const activeCoreOrders = personalPlan.coreOrders.filter((c) => c.recommendedUsd > 0);
    const activeCoreTotal = activeCoreOrders.reduce((s, c) => s + c.recommendedUsd, 0);
    const activeSatTotal = satelliteOrders.reduce((s, o) => s + o.usd, 0);
    const totalReserveOverflow = unallocatedReserveUsd + personalPlan.lockedCoreReserveUsd;
    const reserveDest =
      personalPlan.reserveSymbol === "CASH"
        ? "Robinhood Brokerage CASH (SGOV & SHV unavailable)"
        : `${personalPlan.reserveSymbol} (Treasury ETF)`;

    const coreSummary =
      activeCoreOrders.length > 0
        ? activeCoreOrders.map((c) => `${c.symbol} ($${c.recommendedUsd})`).join(" · ")
        : `No eligible Core orders → parked in ${reserveDest} ($${personalPlan.lockedCoreReserveUsd})`;
    const satSummary =
      satelliteOrders.length > 0
        ? satelliteOrders.map((s) => `${s.symbol} ($${s.usd})`).join(" · ")
        : `Paused into ${reserveDest} ($${unallocatedReserveUsd})`;

    return ROBINHOOD_CHECKLIST.filter(item => !ordersPausedForSafety || item.id === "rh_log_stocker").map((item) => {
      if (item.id === "rh_month1_core") {
        return {
          ...item,
          title: `2. Buy Growth Core ($${activeCoreTotal}) — Month-End Window (3:30–3:50 PM ET)`,
          detail: `Use Buy in Dollars: ${coreSummary}.`,
        };
      }
      if (item.id === "rh_month1_sats") {
        return {
          ...item,
          title: `3. Buy Top ${satelliteOrders.length || satCount} Concentrated Satellites ($${activeSatTotal}) — 3:30–3:50 PM ET (or ≤ VWAP)`,
          detail: `Use Buy in Dollars: ${satSummary}.`,
        };
      }
      if (item.id === "rh_sgov_park") {
        if (personalPlan.reserveSymbol === "CASH") {
          return {
            ...item,
            title:
              totalReserveOverflow > 0
                ? `4. Hold Remaining Cash + $${totalReserveOverflow} Monthly Overflow in Brokerage Cash`
                : "4. Hold Remaining Cash in Robinhood Brokerage CASH (SGOV & SHV unavailable)",
            detail:
              "Neither reserve ETF is eligible. Keep the reserve in CASH until eligibility is verified.",
          };
        }
        return {
          ...item,
          title:
            totalReserveOverflow > 0
              ? `4. Park Optional Initial Reserve + $${totalReserveOverflow} Monthly Overflow in ${personalPlan.reserveSymbol}`
              : `4. Park Optional Initial Idle Cash Reserve in ${personalPlan.reserveSymbol} (Treasury ETF)`,
          detail:
            totalReserveOverflow > 0
              ? `Recurring monthly overflow: $${totalReserveOverflow} from this month's $${monthlyBudget} budget. Optional one-time $1,625 cash park is tracked separately.`
              : `Optional one-time $1,625 cash reserve kept separate from your $${monthlyBudget}/mo recurring plan.`,
        };
      }
      if (item.id === "rh_log_stocker") {
        return {
          ...item,
          title: "5. Confirm Your Actual Robinhood Fills in Stocker",
          detail:
            "Enter your real filled prices/shares (or import CSV on Portfolio) so tax timers & Month 2 rebalancing stay exact.",
        };
      }
      return item;
    });
  }, [
    ordersPausedForSafety,
    personalPlan.coreOrders,
    personalPlan.lockedCoreReserveUsd,
    personalPlan.reserveSymbol,
    satelliteOrders,
    satCount,
    unallocatedReserveUsd,
    monthlyBudget,
  ]);

  const dynamicKeyDates = useMemo(() => {
    const activeCore = personalPlan.coreOrders.filter((c) => c.recommendedUsd > 0);
    const coreText =
      activeCore.length > 0
        ? activeCore.map((c) => `$${c.recommendedUsd} ${c.symbol}`).join(" / ")
        : `Core paused ($${personalPlan.lockedCoreReserveUsd} -> ${personalPlan.reserveSymbol})`;
    const satText =
      satelliteOrders.length > 0
        ? satelliteOrders.map((s) => `$${s.usd} ${s.symbol}`).join(" / ")
        : `Satellites paused ($${unallocatedReserveUsd} -> ${personalPlan.reserveSymbol})`;
    return KEY_DATES_2027.filter(item => !ordersPausedForSafety || item.badge !== "LAUNCH").map((item) =>
      item.badge === "LAUNCH"
        ? {
            ...item,
            title: `Month 1 Balanced Boost ($${monthlyBudget} + ${personalPlan.reserveSymbol} Reserve)`,
            detail: `Buy Core (${coreText}) + Satellites (${satText}) during 3:30–3:50 PM ET; park idle cash in ${personalPlan.reserveSymbol}.`,
          }
        : item
    );
  }, [
    ordersPausedForSafety,
    personalPlan.coreOrders,
    personalPlan.lockedCoreReserveUsd,
    personalPlan.reserveSymbol,
    satelliteOrders,
    unallocatedReserveUsd,
    monthlyBudget,
  ]);

  function openConfirmFillsModal() {
    const today = getTodayNewYorkIso();
    setFillDate(today);
    setFillsConfirmed(false);
    setFillError(null);
    const reserveTotal = unallocatedReserveUsd + personalPlan.lockedCoreReserveUsd;
    const resSym = personalPlan.reserveSymbol === "CASH" ? null : personalPlan.reserveSymbol;
    const resLivePx = resSym ? Number(livePrices[resSym] || 0) : 0;

    const coreAlreadyFulfilled =
      hasFundedSatelliteCycle &&
      fundingSync?.coreCommitmentRemaining !== null &&
      fundingSync?.coreCommitmentRemaining !== undefined &&
      fundingSync.coreCommitmentRemaining <= 0;
    const estimatedCoreTotal = personalPlan.coreOrders.reduce((total, order) => total + order.recommendedUsd, 0);
    const needsActualCoreShares = hasFundedSatelliteCycle &&
      (fundingSync?.coreCommitmentRemaining == null || fundingSync.coreCommitmentRemaining < estimatedCoreTotal);

    // C3, E20, R12: NEVER populate fake fallback prices ($100 / $100.37) or create a ticker row for CASH!
    // Keep recurring monthly overflow separate from optional one-time initial cash park.
    const rows: {
      symbol: string;
      sleeve: "core" | "satellite" | "reserve";
      shares: string;
      price: string;
      fees: string;
      included: boolean;
      missingQuote?: boolean;
    }[] = [
      ...(coreAlreadyFulfilled ? [] : personalPlan.coreOrders)
        .filter((c) => c.recommendedUsd > 0)
        .map((c) => {
          const hasPx = Number.isFinite(c.price) && c.price > 0;
          return {
            symbol: c.symbol,
            sleeve: "core" as const,
            shares: hasPx && !needsActualCoreShares ? (c.recommendedUsd / c.price).toFixed(8) : "",
            price: hasPx ? c.price.toFixed(4) : "",
            fees: "0.00",
            included: true,
            missingQuote: !hasPx,
          };
        }),
      ...satelliteOrders
        .filter((s) => s.usd > 0)
        .map((s) => {
          const px = Number(s.last_price || 0);
          const hasPx = Number.isFinite(px) && px > 0;
          return {
            symbol: s.symbol.toUpperCase(),
            sleeve: "satellite" as const,
            shares: hasPx ? (s.usd / px).toFixed(8) : "",
            price: hasPx ? px.toFixed(4) : "",
            fees: "0.00",
            included: true,
            missingQuote: !hasPx,
          };
        }),
      ...(resSym && reserveTotal > 0
        ? [
            {
              symbol: resSym,
              sleeve: "reserve" as const,
              shares: resLivePx > 0 ? (reserveTotal / resLivePx).toFixed(8) : "",
              price: resLivePx > 0 ? resLivePx.toFixed(4) : "",
              fees: "0.00",
              included: true,
              missingQuote: resLivePx <= 0,
            },
          ]
        : []),
    ];
    // R4d: When automated orders are paused, still allow manual entry of an independently verified fill!
    if (rows.length === 0) {
      rows.push({
        symbol: "",
        sleeve: "satellite",
        shares: "",
        price: "",
        fees: "0.00",
        included: true,
        missingQuote: true,
      });
    }
    setDraftFills(rows);
    setFillModalOpen(true);
  }

  async function submitConfirmedFills(e: React.FormEvent) {
    e.preventDefault();
    if (!isOwner || !fillsConfirmed) return;
    setLogBusy(true);
    setLogMessage(null);
    setFillError(null);

    // R7: Reject future execution dates using America/New_York market calendar!
    const currentEtDate = getTodayNewYorkIso();
    if (!fillDate || fillDate > currentEtDate) {
      setFillError(
        `Execution date (${fillDate || "empty"}) cannot be in the future (today is ${currentEtDate} ET). Keep planned orders separate from confirmed fills.`
      );
      setLogBusy(false);
      return;
    }

    const includedRows = draftFills.filter((r) => r.included);
    if (includedRows.length === 0) {
      setFillError("Select at least one executed order to record.");
      setLogBusy(false);
      return;
    }

    // C3: Validate EVERY included row strictly — NEVER silently drop an invalid row while committing the rest!
    for (const r of includedRows) {
      const sym = r.symbol.trim().toUpperCase();
      const rawShares = Number(r.shares);
      const rawPrice = Number(r.price);
      const rawFees = Number(r.fees || 0);
      if (
        !/^[A-Z][A-Z0-9.-]*$/.test(sym) || sym === "CASH" ||
        !Number.isFinite(rawShares) ||
        rawShares <= 0 ||
        !Number.isFinite(rawPrice) ||
        rawPrice <= 0 ||
        !Number.isFinite(rawFees) ||
        rawFees < 0
      ) {
        setFillError(
          `Invalid fill values for ${sym || "row"}: enter positive executed shares, positive fill price, and non-negative fees (or uncheck the row). Zero rows were saved.`
        );
        setLogBusy(false);
        return;
      }
    }

    // Order-independent deterministic externalRef (independent of checkbox ordering)
    const refCounts = new Map<string, number>();
    const activeRows = includedRows.map((r) => {
      const sym = r.symbol.trim().toUpperCase();
      const shares = Number(Number(r.shares).toFixed(8));
      const price = Number(Number(r.price).toFixed(4));
      const fees = Number(Math.max(0, Number(r.fees) || 0).toFixed(4));
      const baseRef = `manual:${fillDate}:${sym}:${shares.toFixed(8)}:${price.toFixed(4)}:${fees.toFixed(2)}`;
      const count = refCounts.get(baseRef) ?? 0;
      refCounts.set(baseRef, count + 1);
      const externalRef = count === 0 ? baseRef : `${baseRef}#${count}`;
      return {
        symbol: sym,
        sleeve: r.sleeve,
        purchaseDate: fillDate,
        shares,
        price,
        fees,
        externalRef,
      };
    });

    const totalFilledUsd = activeRows.reduce((sum, r) => sum + r.shares * r.price + r.fees, 0);

    if (previewMode) {
      const localLots: PortfolioLot[] = activeRows.map((item, idx) => ({
        id: `local-rh-${Date.now()}-${idx}`,
        user_id: userId,
        symbol: item.symbol,
        sleeve: item.sleeve,
        shares: item.shares,
        entry_price: item.price,
        purchase_date: item.purchaseDate,
        target_weight_pct: item.sleeve === "core" ? 25 : item.sleeve === "reserve" ? 0 : 10,
        profit_target_pct: item.sleeve === "reserve" ? null : 25,
        stop_loss_pct: item.sleeve === "reserve" ? null : item.sleeve === "core" ? 20 : 15,
        status: "open",
        notes: "Confirmed Robinhood execution",
      }));
      setOwnerLots((prev) => [...localLots, ...prev]);
      setLogMessage(
        `Preview mode: Logged ${localLots.length} confirmed fills (${formatCurrency(totalFilledUsd)}).`
      );
      setFillModalOpen(false);
      setLogBusy(false);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setLogBusy(false);
      return;
    }

    try {
      // C3: Atomic idempotent PostgreSQL RPC for confirmed actual execution fills
      const { data: rpcSummary, error: rpcErr } = await supabase.rpc("record_confirmed_fills", {
        p_fills: activeRows,
      });
      if (rpcErr) throw rpcErr;

      // R3 & R4d: Refresh lots, recent sales, AND wash-sale locks together after confirmed fills!
      await refreshOwnerLedger();

      const res = (rpcSummary ?? {}) as { inserted?: number; skipped?: number };
      setLogMessage(
        `Confirmed ${res.inserted ?? 0} fills (${formatCurrency(totalFilledUsd)} actual total` +
          `${(res.skipped ?? 0) > 0 ? `, ${res.skipped} already recorded` : ""}). Rebalance math updated live.`
      );
      setFillModalOpen(false);
      router.refresh();
    } catch (err) {
      setLogMessage(
        `Could not record fills (rolled back cleanly): ${
          err instanceof Error ? err.message : "Unknown error"
        }`
      );
    } finally {
      setLogBusy(false);
    }
  }

  const completedCount = dynamicChecklist.filter((c) => checked[c.id]).length;

  return (
    <div className="space-y-5">
      {isOwner && <BrokerEvidenceNotice locks={sqlWashSaleLocks} />}
      {isOwner && !previewMode && viewTab === "everyday" && (
        <PendingSatelliteBudget userId={userId} ordersPaused={ordersPausedForSafety} onFundedCycle={handleFundedCycle} />
      )}

      {/* Clean Header + 2-Tab Switch (Everyday Orders vs Long-Term Playbook) */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="success">BALANCED BOOST (70/30)</Badge>
            <Badge variant="secondary">MONTH 1: THU DEC 31 / MON JAN 4</Badge>
            <Badge
              variant={
                marketRegime.regime === "systemic_crash"
                  ? "danger"
                  : marketRegime.regime === "correction" || marketRegime.regime === "unknown"
                  ? "warning"
                  : "success"
              }
            >
              {marketRegime.regime === "systemic_crash"
                ? "🔴 2008 / COVID CRASH MODE"
                : marketRegime.regime === "correction"
                ? "🟡 CORRECTION WARNING"
                : marketRegime.regime === "unknown"
                ? "⚪ REGIME DATA UNAVAILABLE"
                : "🟢 BULL REGIME"}
            </Badge>
          </div>
          {ordersPausedForSafety && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              <span>
                <strong>Safety Fail-Closed:</strong> {ledgerLoadError || "Wash-sale locks or holdings could not be verified."} Automated orders are paused until refreshed (independently verified fills can still be logged manually).
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void refreshOwnerLedger()}
                disabled={retryingLedger}
              >
                {retryingLedger ? "Retrying..." : "Retry Tax & Ledger Check"}
              </Button>
            </div>
          )}
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-100 sm:text-3xl">
            Stocker Quick View
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            SPY {formatCurrency(marketRegime.spyPrice)}
            {marketRegime.spyMa200
              ? ` vs 200-MA ${formatCurrency(marketRegime.spyMa200)} (${
                  marketRegime.belowMa200 ? "BELOW" : "ABOVE"
                })`
              : ""}
            {marketRegime.spyHigh52w
              ? ` · ${marketRegime.drawdownPct.toFixed(1)}% from 52W High`
              : ""}{" "}
            · Best buy window: <strong>Last trading day of month, 3:30–3:50 PM ET (or &le; VWAP)</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5">
            <button
              type="button"
              onClick={() => setViewTab("everyday")}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                viewTab === "everyday"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : "text-slate-400 hover:text-slate-100"
              }`}
            >
              Today&apos;s Orders
            </button>
            <button
              type="button"
              onClick={() => setViewTab("playbook")}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                viewTab === "playbook"
                  ? "bg-sky-500/20 text-sky-300"
                  : "text-slate-400 hover:text-slate-100"
              }`}
            >
              Rules &amp; 2027 Playbook
            </button>
          </div>

          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5">
            <button
              type="button"
              onClick={() => setPhase("jan_apr")}
              className={`rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                phase === "jan_apr"
                  ? "bg-slate-800 text-emerald-300"
                  : "text-slate-400 hover:text-slate-100"
              }`}
            >
              $500/mo
            </button>
            <button
              type="button"
              onClick={() => setPhase("may_ramp")}
              className={`rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                phase === "may_ramp"
                  ? "bg-slate-800 text-sky-300"
                  : "text-slate-400 hover:text-slate-100"
              }`}
            >
              $1,000/mo
            </button>
          </div>
        </div>
      </div>

      {/* ===================================================================== */}
      {/* TAB 1: EVERYDAY CLEAN VIEW (Today's Exact Orders + Live Status Only)  */}
      {/* ===================================================================== */}
      {viewTab === "everyday" ? (
        <div className="space-y-5">
          {/* Owner-Only Private Robinhood Live Sync Bar */}
          {isOwner && (
            <Card className="border-emerald-500/35 bg-emerald-500/[0.04]">
              <CardContent className="p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="success">
                      <Lock className="mr-1 h-3 w-3" />
                      MY ROBINHOOD (OWNER ONLY)
                    </Badge>
                    {ordersPausedForSafety ? <span>Portfolio valuation unavailable.</span> : personalPlan.hasHoldings || personalPlan.reserveValue > 0 ? (
                      <span className="text-xs text-slate-200">
                        Invested <strong>{formatCurrency(personalPlan.totalValue)}</strong> (
                        <span
                          className={
                            personalPlan.totalPnlUsd >= 0 ? "text-emerald-400" : "text-rose-400"
                          }
                        >
                          {formatPercent(personalPlan.totalPnlPct)}
                        </span>
                        ) · Split{" "}
                        <strong>
                          {personalPlan.corePct.toFixed(0)}/{personalPlan.satPct.toFixed(0)}
                        </strong>
                        {personalPlan.reserveValue > 0
                          ? ` · Reserve ${formatCurrency(personalPlan.reserveValue, 0)}`
                          : ""}{" "}
                        · {ownerLots.length} lots ({personalPlan.longTermReadyCount} LT)
                      </span>
                    ) : (
                      <span className="text-xs text-slate-300">
                        Place your buys in Robinhood, then click{" "}
                        <strong className="text-emerald-300">Confirm Actual Fills</strong> (or import
                        CSV) to record exact execution prices.
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href="/portfolio"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-slate-950 px-2.5 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/10"
                    >
                      <FileSpreadsheet className="h-3.5 w-3.5" />
                      Import CSV
                    </Link>
                    <Button size="sm" onClick={openConfirmFillsModal} disabled={logBusy}>
                      {logBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      )}
                      Confirm Actual Fills
                    </Button>
                  </div>
                </div>

                {logMessage && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
                    {logMessage}
                  </div>
                )}

                {(personalPlan.overweightSymbols.length > 0 ||
                  personalPlan.washSaleLocked.length > 0 ||
                  personalPlan.trailingStopAlerts.length > 0) && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 space-y-1 text-xs text-amber-200">
                    <div className="font-semibold flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Active Robinhood Guardrails
                    </div>
                    {personalPlan.overweightSymbols.map((o) => (
                      <div key={o.symbol}>
                        • <strong>{o.symbol}</strong> is {o.pct.toFixed(1)}% (&gt;15% cap) — auto-skipped.
                      </div>
                    ))}
                    {personalPlan.washSaleLocked.map((w) => (
                      <div key={w.symbol}>
                        • <strong>{w.symbol}</strong> — {w.clearDate === null ? "Broker reconciliation required" : "Wash-sale lock until " + w.clearDate}.
                      </div>
                    ))}
                    {personalPlan.trailingStopAlerts.map((t) => (
                      <div key={t.symbol}>
                        • <strong>{t.symbol}</strong> down {t.pnlPct.toFixed(1)}% — check Discord fundamentals (hold normal market dips; sell ONLY on thesis break).
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* Exact Robinhood Order Ticket (Side by Side: 70% Core + 30% Satellites) */}
          <div className="grid gap-4 lg:grid-cols-12">
            {/* Core ETFs Ticket */}
            <Card className="lg:col-span-5 border-emerald-500/30">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <Badge variant="success">
                    {personalPlan.hasHoldings
                      ? "NEXT MONTH TAX-FREE CORE"
                      : "ROBINHOOD AUTO-CORE (70%)"}
                  </Badge>
                  <span className="text-lg font-bold text-emerald-300">
                    {formatCurrency(personalPlan.recommendedCoreUsd, 0)}/mo
                  </span>
                </div>
                <CardTitle className="text-base pt-1">3-ETF Growth Global Core</CardTitle>
                <CardDescription className="text-xs">
                  Only stage eligible orders with a positive dollar amount. Review the current locks first.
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
                        {etf.price > 0
                          ? `~${(etf.recommendedUsd / etf.price).toFixed(2)} sh @ ${formatCurrency(etf.price)}`
                          : "Quote unavailable — share estimate paused"}
                      </div>
                    </div>
                  </div>
                ))}

                {personalPlan.lockedCoreReserveUsd > 0 && (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    No eligible Core ETFs —{" "}
                    {formatCurrency(personalPlan.lockedCoreReserveUsd, 0)} parked safely in{" "}
                    {personalPlan.reserveSymbol === "CASH"
                      ? "Robinhood Brokerage Cash (SGOV & SHV locked)"
                      : `${personalPlan.reserveSymbol} Reserve`}{" "}
                    until lock clears.
                  </div>
                )}

                {/* R12: Optional one-time $1,625 initial cash reserve (hidden once recorded in PendingSatelliteBudget; honors SGOV -> SHV -> CASH!) */}
                {!ordersPausedForSafety && (isOwner && !previewMode ? fundingSync !== null && !fundingSync.optionalReserveRecorded : true) && <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] p-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {personalPlan.reserveSymbol === "CASH" ? (
                        <span className="text-base font-bold text-amber-200">BROKERAGE CASH</span>
                      ) : (
                        <Link
                          href={`/ticker/${personalPlan.reserveSymbol}`}
                          className="text-base font-bold text-amber-200 hover:text-amber-100"
                        >
                          {personalPlan.reserveSymbol}
                        </Link>
                      )}
                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                        Optional One-Time Cash Park
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-300 truncate">
                      {personalPlan.reserveSymbol === "CASH"
                        ? "SGOV and SHV unavailable. Keep the reserve in CASH."
                        : "Optional $1,500 (Jan–Mar) + $125 Dip Sniper · separate from monthly overflow"}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-base font-bold text-amber-300">$1,625</div>
                    <div className="text-[10px] text-slate-400">
                      {personalPlan.reserveSymbol === "CASH"
                        ? "Hold as Cash (no ticker order)"
                        : (livePrices[personalPlan.reserveSymbol] ?? 0) > 0
                        ? `~${(1625 / livePrices[personalPlan.reserveSymbol]).toFixed(2)} sh @ ${formatCurrency(livePrices[personalPlan.reserveSymbol])}`
                        : "Quote unavailable"}
                    </div>
                  </div>
                </div>}
              </CardContent>
            </Card>

            {/* Satellite Ticket */}
            <Card className="lg:col-span-7 border-sky-500/30">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <Badge variant="default">ROBINHOOD SATELLITES (30%)</Badge>
                  <span className="text-lg font-bold text-sky-300">
                    {hasFundedSatelliteCycle
                      ? "Managed in Pending Budget"
                      : `${formatCurrency(personalPlan.recommendedSatUsd, 0)}/mo`}
                  </span>
                </div>
                <CardTitle className="text-base pt-1">
                  {hasFundedSatelliteCycle
                    ? "Active Cycle Tracked Above in Pending Satellite Budget"
                    : `Top ${satelliteOrders.length} Concentrated Picks (3:30–3:50 PM ET or \u2264 VWAP)`}
                </CardTitle>
                <CardDescription className="text-xs">
                  {hasFundedSatelliteCycle
                    ? "Confirmed satellite budget, cash verification, and live 15-minute opportunity alerts are active in the Pending Satellite Budget card above."
                    : `Balanced Boost: Top ${satelliteOrders.length} sector-diverse leaders + auto winner pyramiding (RSI \u2264 68). Hold winners through normal dips.`}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {reserveRoutingNote && (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    {reserveRoutingNote}
                  </div>
                )}
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {satelliteOrders.map((pick) => {
                    const existingHeld = personalPlan.heldBySymbol[pick.symbol.toUpperCase()];
                    const livePx = Number(pick.last_price || 0);
                    const limitPx = livePx > 0 ? livePx * 1.001 : 0;
                    const highVol = Number(pick.stress_worst_90d_pct ?? -20) <= -35;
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
                              variant={
                                pick.isWaterWinner
                                  ? "success"
                                  : (pick.rsi_14 ?? 50) < 64
                                  ? "success"
                                  : "warning"
                              }
                              className="text-[10px]"
                            >
                              {pick.isWaterWinner
                                ? "WATER WINNER"
                                : (pick.rsi_14 ?? 50) < 64
                                ? "BUY ZONE"
                                : "SCALE IN"}
                            </Badge>
                          </div>
                          <span className="text-base font-bold text-emerald-400">
                            {formatCurrency(pick.usd, 0)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
                          <span className="text-slate-400">{pick.sector}</span>
                          {pick.momentum_12_1_pct != null && (
                            <span className="text-sky-300 font-semibold">
                              12–1 {formatPercent(pick.momentum_12_1_pct)}
                            </span>
                          )}
                          {pick.rsi_14 != null && (
                            <span className="text-slate-400">RSI {pick.rsi_14.toFixed(0)}</span>
                          )}
                        </div>
                        <div className="text-[10px] text-emerald-300/90">
                          Live {formatCurrency(livePx)} · Pro Limit ≤ {formatCurrency(limitPx)} (avoid market spikes)
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                          {(pick.superinvestor_count ?? 0) > 0 && (
                            <Badge variant="warning" className="text-[10px]">
                              <Building2 className="mr-1 h-2.5 w-2.5" />
                              {pick.superinvestor_count}/6 13F
                            </Badge>
                          )}
                          {highVol && (
                            <Badge variant="danger" className="text-[10px]">
                              HIGH VOL · LIMIT ONLY
                            </Badge>
                          )}
                          {existingHeld && (
                            <span className="rounded bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 text-emerald-300">
                              Held: {formatCurrency(existingHeld.marketValue, 0)}
                            </span>
                          )}
                          {pick.next_earnings_date && (
                            <span className="rounded bg-slate-900 px-1.5 py-0.5 text-slate-400">
                              Earn: {pick.next_earnings_date}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {waitPicks.length > 0 && (
                  <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 space-y-1">
                    <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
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

          {/* Compact Live Crisis & Macro Hedge Strip */}
          <div
            className={`rounded-xl border px-4 py-3 space-y-2.5 ${
              marketRegime.regime === "systemic_crash"
                ? "border-rose-500/50 bg-rose-500/[0.08]"
                : marketRegime.regime === "correction" || macroSignal.hasActiveUrgentAlert
                ? "border-amber-500/40 bg-amber-500/[0.05]"
                : "border-slate-800 bg-slate-900/40"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={macroSignal.hasActiveUrgentAlert ? "danger" : "secondary"}>
                  {macroSignal.hasActiveUrgentAlert
                    ? `ALERT ${macroSignal.alertSeverity}/10 (${macroSignal.alertSymbol})`
                    : "HEDGE RADAR"}
                </Badge>
                <span className="text-xs font-semibold text-amber-200">{ordersPausedForSafety ? "Orders paused pending verification" : macroSignal.actionTitle}</span>
              </div>
              <button
                type="button"
                onClick={() => setViewTab("playbook")}
                className="text-xs font-semibold text-sky-400 hover:underline"
              >
                Checklist &amp; Rules ({completedCount}/{ROBINHOOD_CHECKLIST.length}) →
              </button>
            </div>
            {!ordersPausedForSafety && macroSignal.hedges.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {macroSignal.hedges.slice(0, 4).map((h) => (
                  <div
                    key={h.symbol}
                    className="rounded-lg border border-slate-800 bg-slate-950/80 px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <Link
                      href={`/ticker/${h.symbol}`}
                      className="font-bold text-xs text-slate-100 hover:text-amber-300"
                    >
                      {h.symbol}
                    </Link>
                    <div className="text-right text-[11px]">
                      <span className="font-semibold text-slate-200 mr-1.5">
                        {formatCurrency(h.price)}
                      </span>
                      <span className={h.mom121 >= 0 ? "text-emerald-300" : "text-rose-300"}>
                        {h.mom121 >= 0 ? "+" : ""}
                        {h.mom121.toFixed(0)}%
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* =================================================================== */
        /* TAB 2: LONG-TERM PLAYBOOK, WALL STREET RULES, CHECKLIST & CALENDAR  */
        /* =================================================================== */
        <div className="space-y-5">
          {/* 10-Second Casual Overview */}
          <div className="grid gap-3 md:grid-cols-3">
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-1">
              <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                What Stocker Is
              </div>
              <p className="text-xs leading-relaxed text-slate-300">
                An automated monthly investing command center combining Global Index Core ETFs,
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
                Price Action leads (~85%: 12–1 Mom, 200-MA Crash Guard, Drawdown filter), SEC 13F is
                strictly a tie-breaker, and every idea is live-benchmarked vs. <strong>SPY &amp; QQQ</strong>.
              </p>
            </div>
          </div>

          {/* Checklist + 4-Speed Routine */}
          <div className="grid gap-4 lg:grid-cols-12">
            <Card className="lg:col-span-6">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <BookmarkCheck className="h-4 w-4 text-emerald-400" />
                    Robinhood Launch Checklist
                  </CardTitle>
                  <Badge variant={completedCount === dynamicChecklist.length ? "success" : "secondary"}>
                    {completedCount}/{dynamicChecklist.length} Done
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-2">
                {dynamicChecklist.map((item) => {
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

            <Card className="lg:col-span-6">
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Clock className="h-4 w-4 text-sky-400" />
                  Daily / Weekly / Monthly / Quarterly Routine
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2.5">
                {[
                  {
                    tag: "DAILY (0–2m)",
                    variant: "secondary" as const,
                    text: "Ignore normal ±1–2% noise. Check Right-Side Live News or Discord ONLY if URGENT RISK (≥7), -5% drop, or 200-MA regime alert fires.",
                    href: "/news",
                  },
                  {
                    tag: "WEEKLY (5m)",
                    variant: "default" as const,
                    text: "Sunday check: glance at Top 50 & Radar for catalysts/IPOs and Sandbox Factor Scorecard vs. SPY & QQQ.",
                    href: "/sandbox",
                  },
                  {
                    tag: "MONTHLY (10m)",
                    variant: "success" as const,
                    text: "Last trading day (3:30–3:50 PM ET): Robinhood buys 70% Core + 30% top BUY ZONE Satellites (limit orders) → click Log Orders.",
                    href: "/strategy",
                  },
                  {
                    tag: "QUARTERLY (15m)",
                    variant: "warning" as const,
                    text: "Feb 16 / May 16 / Aug 16 / Nov 16: Audit SEC 13F exits, check 366-Day Tax Timers, and trim any stock > 15% of account.",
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
                    >
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                  </div>
                ))}
              </CardContent>
            </Card>
          </div>

          {/* Wall Street Institutional Execution Rulebook + Traffic Lights */}
          <div className="grid gap-4 md:grid-cols-3">
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-4 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-emerald-300">
                <CheckCircle2 className="h-4 w-4" />
                Wall Street Entry &amp; Fill Rules
              </div>
              <ul className="space-y-1.5 text-xs text-slate-200">
                <li>• <strong>Month-End Edge:</strong> Buy on last trading day (beat 1st-day inflows over 15Y).</li>
                <li>• <strong>Execution Window:</strong> Buy at/below <strong>VWAP</strong> early day OR <strong>3:30–3:50 PM ET</strong> (skip opening 30m &amp; final 10m auction).</li>
                <li>• <strong>Limit Orders:</strong> Use tight Limit Orders (Last + 0.1%) on stocks to prevent spread slippage.</li>
                <li>• <strong>Earnings Rule:</strong> Skip buying 1–5 days right before earnings.</li>
              </ul>
            </div>

            <div className="rounded-xl border border-amber-500/35 bg-amber-500/5 p-4 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-amber-300">
                <ShieldCheck className="h-4 w-4" />
                Hold, Risk Parity &amp; Tax Rules
              </div>
              <ul className="space-y-1.5 text-xs text-slate-200">
                <li>• <strong>Never Cap Winners:</strong> Don&apos;t sell a great stock just because it&apos;s up +15%.</li>
                <li>• <strong>Average Down Core ONLY:</strong> Eagerly buy dips in Core ETFs; <em>never</em> average down on a crashing single stock below 200-MA (Paul Tudor Jones).</li>
                <li>• <strong>Correlation Cap:</strong> Max 1 stock per macro sector in your monthly Satellites.</li>
                <li>• <strong>366d Tax + 30d Wash-Sale:</strong> Hold winners &ge; 366d; never rebuy within 30d of selling at a loss.</li>
                <li>• <strong>Emergency Cash + 12m Audit:</strong> Keep 3–6 mos living expenses outside Robinhood, and audit returns vs. SPY &amp; QQQ every 12 months.</li>
              </ul>
            </div>

            <div className="rounded-xl border border-rose-500/35 bg-rose-500/5 p-4 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-rose-300">
                <ShieldAlert className="h-4 w-4" />
                Pull-Out &amp; 2008 / COVID Crash Rules
              </div>
              <ul className="space-y-1.5 text-xs text-slate-200">
                <li>• <strong>Hold Compounders on Normal Dips:</strong> Do NOT auto-sell a healthy stock on routine -15%/-20% pullbacks (10Y test proved mechanical stops cut off 10x winners).</li>
                <li>• <strong>Sell Trigger 1 — Broken Thesis:</strong> Exit a Satellite ONLY if Discord flags <strong>URGENT RISK (&ge; 7/10)</strong> (fraud, SEC probe, broken moat).</li>
                <li>• <strong>Sell Trigger 2 — Oversized Trim:</strong> Any 1 stock &gt; 15% of account → trim excess into Core <em>after 366 days</em>.</li>
                <li>• <strong>Correction (`SPY &lt; 200-MA`) / Crash (`&le; -20%`):</strong> Pause new Satellite buys. Check current reserve routing before moving cash.</li>
              </ul>
            </div>
          </div>

          {/* Mid-Month Dip Sniper Rule (How to Catch Dips Without Missing Gains) */}
          <Card className="border-sky-500/30 bg-sky-500/[0.04]">
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-base">
                <TrendingUp className="h-4 w-4 text-sky-400" />
                Mid-Month Dip Rule: What If a Stock Drops Before Month-End?
              </CardTitle>
              <CardDescription className="text-xs">
                Schwab&apos;s 20-year study proves holding back your regular monthly deposit to wait for a
                dip loses ~70% of the time. Use these 3 clean rules instead:
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3 md:grid-cols-3 text-xs">
              <div className="rounded-lg border border-slate-800 bg-slate-950/75 p-3 space-y-1">
                <div className="font-bold text-emerald-300">1. Never Delay Regular Monthly Buys</div>
                <p className="text-slate-300 leading-relaxed">
                  Always invest your scheduled $500/$1,000 on month-end (or split bi-weekly $250 × 2
                  on the 15th &amp; month-end if you want automatic mid-month averaging).
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/75 p-3 space-y-1">
                <div className="font-bold text-sky-300">2. Park Extra Cash in the Verified Reserve &ldquo;Dip Sniper&rdquo;</div>
                <p className="text-slate-300 leading-relaxed">
                  Keep extra savings in <strong>{ordersPausedForSafety ? "brokerage cash" : personalPlan.reserveSymbol}</strong>.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/75 p-3 space-y-1">
                <div className="font-bold text-amber-300">3. Only Pull the Trigger on Real Dips</div>
                <p className="text-slate-300 leading-relaxed">
                  Ignore tiny -1% to -2% noise. Deploy available reserve cash mid-month ONLY if Core drops{" "}
                  <strong>≥ -5%</strong> (RSI &lt; 38) OR a healthy Satellite pulls back{" "}
                  <strong>-5% to -8%</strong> to its 50-MA while still above its 200-MA (no fraud alert).
                </p>
              </div>
            </CardContent>
          </Card>

          {/* 2027 Key Dates Timeline */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <Calendar className="h-4 w-4 text-emerald-400" />
                Your 2027 Key Dates Timeline
              </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {dynamicKeyDates.map((item) => (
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
                  Institutional &amp; Academic Research Backing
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
                  12-month winners (skipping last month) outperform laggards over the next 3–12 months.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                <div className="font-bold text-slate-100">200-MA Crash Regime</div>
                <div className="text-[11px] text-emerald-400">Meb Faber TAA Framework</div>
                <p className="mt-1 text-[11px] text-slate-400">
                  Price breaking below 200-day MA warns of 2008/2020-style crashes before news admits it.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                <div className="font-bold text-slate-100">Turn-of-Month &amp; VWAP</div>
                <div className="text-[11px] text-emerald-400">Lakonishok &amp; Institutional Desks</div>
                <p className="mt-1 text-[11px] text-slate-400">
                  Month-end buys (3:30–3:50 PM ET or ≤ VWAP) capture fund rebalancing ahead of 1st-day inflows.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                <div className="font-bold text-slate-100">Low-Turnover 13F &amp; Tax</div>
                <div className="text-[11px] text-emerald-400">Odean (1998) &amp; SEC EDGAR</div>
                <p className="mt-1 text-[11px] text-slate-400">
                  Trailing stops + 366d holding protect compounding; 13F (45d lag) acts only as a tie-breaker.
                </p>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {isOwner && (
        <Dialog
          open={fillModalOpen && !draftFills.some(row => unavailable.has(row.symbol) ||
            personalPlan.washSaleLocked.some(lock => lock.symbol === row.symbol))}
          onOpenChange={setFillModalOpen}
        >
          <DialogContent className="max-w-2xl bg-slate-950 border-slate-800 text-slate-100">
            <DialogHeader>
              <DialogTitle>Confirm Actual Robinhood Executed Fills</DialogTitle>
              <DialogDescription className="text-xs text-slate-400">
                Enter your real filled shares, execution prices, and fees from Robinhood. Saved
                atomically with idempotent references that auto-reconcile with future CSV imports.
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={submitConfirmedFills} className="space-y-3">
              <div className="flex items-center gap-3 text-xs">
                <label className="text-slate-400 font-medium">Execution Date (ET):</label>
                <Input
                  type="date"
                  max={todayEt}
                  value={fillDate}
                  onChange={(e) => setFillDate(e.target.value)}
                  className="h-8 w-40 text-xs"
                  required
                />
              </div>

              <div className="max-h-72 overflow-y-auto space-y-2">
                {draftFills.map((row, idx) => (
                  <div
                    key={idx}
                    className="grid grid-cols-12 items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-2 text-xs"
                  >
                    <label className="col-span-3 flex items-center gap-2 font-bold text-slate-100">
                      <input
                        type="checkbox"
                        checked={row.included}
                        onChange={(e) =>
                          setDraftFills((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, included: e.target.checked } : item
                            )
                          )
                        }
                      />
                      {ordersPausedForSafety ? <Input aria-label="Executed symbol" value={row.symbol}
                        onChange={e => setDraftFills(prev => prev.map((item, i) =>
                          i === idx ? { ...item, symbol: e.target.value.toUpperCase() } : item))} /> : row.symbol}
                      <span className="text-[10px] font-normal text-slate-400">({row.sleeve})</span>
                    </label>
                    <div className="col-span-3">
                      <div className="text-[10px] text-slate-500">Filled Shares (8-dec)</div>
                      <Input
                        type="number"
                        step="0.00000001"
                        min="0"
                        value={row.shares}
                        disabled={!row.included}
                        onChange={(e) =>
                          setDraftFills((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, shares: e.target.value } : item
                            )
                          )
                        }
                        className="h-7 text-xs"
                      />
                    </div>
                    <div className="col-span-3">
                      <div className="text-[10px] text-slate-500">Fill Price ($)</div>
                      <Input
                        type="number"
                        step="0.0001"
                        min="0"
                        value={row.price}
                        disabled={!row.included}
                        onChange={(e) =>
                          setDraftFills((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, price: e.target.value } : item
                            )
                          )
                        }
                        className="h-7 text-xs"
                      />
                    </div>
                    <div className="col-span-3">
                      <div className="text-[10px] text-slate-500">Fees ($)</div>
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        value={row.fees}
                        disabled={!row.included}
                        onChange={(e) =>
                          setDraftFills((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, fees: e.target.value } : item
                            )
                          )
                        }
                        className="h-7 text-xs"
                      />
                    </div>
                  </div>
                ))}
              </div>

              {fillError && (
                <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  {fillError}
                </div>
              )}

              <label className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={fillsConfirmed}
                  onChange={(e) => setFillsConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-emerald-500"
                />
                <span>
                  I confirm I manually executed these orders in Robinhood and verified the actual
                  filled shares, fill prices, and fees above (not pre-filled estimates).
                </span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setFillModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={logBusy || !fillsConfirmed}>
                  {logBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Save Confirmed Fills
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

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
