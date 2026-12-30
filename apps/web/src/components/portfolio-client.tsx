"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Briefcase,
  Calculator,
  CheckSquare,
  ClipboardList,
  Clock,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import {
  classifySleeve,
  computePersonalizedNextMonthPlan,
  computeSystemicMarketRegime,
  getTodayNewYorkIso,
  selectPersonalizedSatellites,
  type SleeveType,
  type SqlWashSaleLock,
  type TransactionRecord,
} from "@/lib/robinhood-sync";
import type { PortfolioLot, Profile, SeasonalTop50Pick } from "@/lib/types";
import { computeTaxTimerDays, formatCurrency, formatPercent } from "@/lib/utils";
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
  DialogTrigger,
} from "@/components/ui/dialog";
import { RobinhoodCsvImporter } from "@/components/robinhood-csv-importer";

import { isFreshRegularObservation, type SqlPortfolioSummaryRow } from "@/lib/robinhood-sync";


interface PortfolioClientProps {
  profile: Profile;
  initialLots: PortfolioLot[];
  top50?: SeasonalTop50Pick[];
  recentTransactions?: TransactionRecord[];
  sqlWashSaleLocks?: SqlWashSaleLock[];
  sqlPortfolioSummary?: SqlPortfolioSummaryRow[];
  washSaleUnavailable?: boolean;
  summaryUnavailable?: boolean;
  ledgerLoadError?: string | null;
  spyMa200?: number | null;
  spyHigh52w?: number | null;
  spyQuoteStale?: boolean;
  livePrices: Record<string, number>;
  previewMode: boolean;
}

const STARTING_CAPITAL = 2000;
const CORE_TARGET_MIN = 65;
const CORE_TARGET_MAX = 75;
const CORE_IDEAL = 70;

const BEFORE_YOU_BUY_QUESTIONS = [
  "Can I explain how this company makes money in 2 plain sentences?",
  "Does this buy keep my 2027 portfolio aligned with 70% Core / 30% Satellite Balanced Boost?",
  "Am I comfortable holding this lot for 366+ days for long-term tax treatment?",
  "Have I reviewed the Traffic Lights and Biggest Risk without chasing green candles?",
];

export function PortfolioClient({
  profile,
  initialLots,
  top50 = [],
  recentTransactions: initialTransactions = [],
  sqlWashSaleLocks: initialWashLocks = [],
  sqlPortfolioSummary: initialSqlSummary = [],
  washSaleUnavailable: initialWashUnavailable = false,
  summaryUnavailable: initialSummaryUnavailable = false,
  ledgerLoadError: initialLedgerError = null,
  spyMa200 = null,
  spyHigh52w = null,
  spyQuoteStale = false,
  livePrices: initialLivePrices,
  previewMode,
}: PortfolioClientProps) {
  const [lots, setLots] = useState<PortfolioLot[]>(initialLots);
  const [recentTransactions, setRecentTransactions] =
    useState<TransactionRecord[]>(initialTransactions);
  const [sqlWashSaleLocks, setSqlWashSaleLocks] = useState<SqlWashSaleLock[]>(initialWashLocks);
  const [sqlPortfolioSummary, setSqlPortfolioSummary] =
    useState<SqlPortfolioSummaryRow[]>(initialSqlSummary);
  const [washSaleUnavailable, setWashSaleUnavailable] = useState<boolean>(initialWashUnavailable);
  const [summaryUnavailable, setSummaryUnavailable] = useState<boolean>(initialSummaryUnavailable);
  const [ledgerLoadError, setLedgerLoadError] = useState<string | null>(initialLedgerError);
  const [refreshingLedger, setRefreshingLedger] = useState(false);
  const [liveSpyStale, setLiveSpyStale] = useState(spyQuoteStale);
  const [livePrices, setLivePrices] = useState<Record<string, number>>(initialLivePrices);
  const [archivedSymbols, setArchivedSymbols] = useState<Set<string>>(() => new Set());
  const [monthlyCash, setMonthlyCash] = useState<string>("500");

  // R3: Monotonic request sequence prevents stale async SQL responses from overwriting newer portfolio data!
  const ledgerVersion = useRef(0);
  const quoteVersion = useRef(0);
  const livePricesRef = useRef<Record<string, number>>(initialLivePrices);
  useEffect(() => {
    livePricesRef.current = livePrices;
  }, [livePrices]);

  const refreshAuthoritativeSummary = useCallback(
    async (pricesOverride?: Record<string, number>) => {
      if (previewMode) return;
      const supabase = createBrowserSupabaseClient();
      if (!supabase) return;
      const reqId = ++quoteVersion.current;
      const pricePayload = pricesOverride ?? livePricesRef.current;
      setSummaryUnavailable(true);
      const { data, error } = await Promise.resolve(supabase.rpc("get_owner_portfolio_summary", {
        p_live_prices: pricePayload,
      })).catch(() => ({data: null, error: {message: "Summary request failed"}}));
      if (reqId !== quoteVersion.current) return; // Stale response discarded!
      if (error) {
        setSummaryUnavailable(true);
        setLedgerLoadError((prev) => prev || `Authoritative P&L refresh failed: ${error.message}`);
        return;
      }
      setSqlPortfolioSummary((data as SqlPortfolioSummaryRow[] | null) ?? []);
      setSummaryUnavailable(false);
    },
    [previewMode]
  );

  // R3 & R4d: Coordinated full refresh of lots, recent sales, wash-sale locks, and SQL summary together!
  const refreshFullLedgerState = useCallback(
    async (pricesOverride?: Record<string, number>) => {
      if (previewMode) return;
      const supabase = createBrowserSupabaseClient();
      setLedgerLoadError("Refreshing committed ledger.");
      if (!supabase) return;
      const summaryId = ++quoteVersion.current;
      const reqId = ++ledgerVersion.current;
      setRefreshingLedger(true);
      try {
        const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
        const pricePayload = pricesOverride ?? livePricesRef.current;
        const [lotsRes, txRes, washRes, sumRes] = await Promise.all([
          supabase
            .from("portfolio_lots")
            .select("*")
            .order("purchase_date", { ascending: false }),
          supabase
            .from("transactions")
            .select("id,symbol,action,shares,price,total_amount,realized_pnl,executed_at,notes")
            .eq("action", "sell")
            .gte("executed_at", fortyFiveDaysAgo)
            .order("executed_at", { ascending: false }),
          supabase.rpc("get_active_wash_sale_locks"),
          supabase.rpc("get_owner_portfolio_summary", { p_live_prices: pricePayload }),
        ]);
        if (reqId !== ledgerVersion.current) return; // Stale response discarded!
        if (lotsRes.error || txRes.error || washRes.error || sumRes.error) {
          setWashSaleUnavailable(Boolean(washRes.error || txRes.error));
          setSummaryUnavailable(Boolean(sumRes.error));
          setLedgerLoadError(
            washRes.error?.message ||
              lotsRes.error?.message ||
              txRes.error?.message ||
              sumRes.error?.message ||
              "Could not refresh authoritative ledger state."
          );
          return;
        }
        setLots((lotsRes.data as PortfolioLot[] | null) ?? []);
        setRecentTransactions((txRes.data as TransactionRecord[] | null) ?? []);
        setSqlWashSaleLocks((washRes.data as SqlWashSaleLock[] | null) ?? []);
        if (summaryId === quoteVersion.current) {
          setSqlPortfolioSummary((sumRes.data as SqlPortfolioSummaryRow[] | null) ?? []);
          setSummaryUnavailable(false);
        }
        setWashSaleUnavailable(false);
        setLedgerLoadError(null);
      } catch {
        if (reqId === ledgerVersion.current) setLedgerLoadError("Ledger refresh failed.");
      } finally {
        if (reqId === ledgerVersion.current) {
          setRefreshingLedger(false);
        }
      }
    },
    [previewMode]
  );

  useEffect(() => {
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const channel = supabase
      .channel("portfolio-live-prices")
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "shared_tickers" },
        (payload) => {
          const row = payload.new as { symbol?: string; status?: string; last_price?: number | null; regular_price_updated_at?: string };
          if (row.symbol) {
            const sym = row.symbol.toUpperCase();
            const px = Number(row.last_price);
            const nextPrices = { ...livePricesRef.current };
            const fresh = isFreshRegularObservation(row.regular_price_updated_at);
            if (String(row.status || "").toLowerCase() === "archived") {
              setArchivedSymbols((prev) => {
                if (prev.has(sym)) return prev;
                const next = new Set(prev);
                next.add(sym);
                return next;
              });
            }
            if (sym === "SPY") setLiveSpyStale(!fresh);
            if (fresh && row.status === "active" && Number.isFinite(px) && px > 0) nextPrices[sym] = px;
            else delete nextPrices[sym];
            livePricesRef.current = nextPrices;
            setLivePrices(nextPrices);
            // R3: Re-query authoritative PostgreSQL summary so live P&L preserves prorated acquisition fees!
            void refreshAuthoritativeSummary(nextPrices);
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [previewMode, refreshAuthoritativeSummary]);

  const todayEt = getTodayNewYorkIso();
  // 4-question "Before You Buy" modal + Manual Staged Order Ticket
  const [buyModalOpen, setBuyModalOpen] = useState(false);
  const [checks, setChecks] = useState<boolean[]>([false, false, false, false]);
  const [ticketSymbol, setTicketSymbol] = useState("VOO");
  const [ticketSleeve, setTicketSleeve] = useState<SleeveType>("core");
  const [ticketDate, setTicketDate] = useState<string>(todayEt);
  const [ticketShares, setTicketShares] = useState("1");
  const [ticketPrice, setTicketPrice] = useState("548.40");
  const [ticketFees, setTicketFees] = useState("0.00");
  const [ticketStopPct, setTicketStopPct] = useState("10");
  const [ticketTargetPct, setTicketTargetPct] = useState("25");
  const [ticketSaved, setTicketSaved] = useState<string | null>(null);
  const [ticketError, setTicketError] = useState<string | null>(null);

  // R7: Exclude closed AND any future-dated lots from current open portfolio valuations
  const openLots = useMemo(
    () =>
      lots.filter(
        (l) => l.status !== "closed" && (!l.purchase_date || l.purchase_date.slice(0, 10) <= todayEt)
      ),
    [lots, todayEt]
  );

  const sqlByLotId = useMemo(() => {
    const m = new Map<string, SqlPortfolioSummaryRow>();
    for (const row of sqlPortfolioSummary) {
      if (row.lot_id) m.set(row.lot_id, row);
    }
    return m;
  }, [sqlPortfolioSummary]);

  const metrics = useMemo(() => {
    let coreValue = 0;
    let satValue = 0;
    let reserveValue = 0;
    let totalCost = 0;
    let pricedCost = 0;
    let missingQuoteCount = 0;

    const rows = openLots.map((lot) => {
      // R3 & M9: Authoritative PostgreSQL-computed prorated basis, market value, P&L & IRS tax timer!
      const sqlRow = sqlByLotId.get(lot.id);
      const rawLive = livePrices[lot.symbol.toUpperCase()];
      const live: number | null =
        Number.isFinite(rawLive) && rawLive > 0
          ? rawLive
          : null;

      const useSqlExact = Boolean(
        sqlRow &&
          Number(sqlRow.shares) === Number(lot.shares) &&
          Number(sqlRow.entry_price) === Number(lot.entry_price) &&
          Number(sqlRow.acquisition_fees) === Number(lot.acquisition_fees ?? 0) &&
          ((live === null && sqlRow.live_price === null) ||
            (live !== null &&
              sqlRow.live_price !== null &&
              Math.abs(live - Number(sqlRow.live_price)) < 0.0001))
      );

      const costBasis = useSqlExact ? Number(sqlRow!.cost_basis) : NaN;
      const marketValue = useSqlExact ? sqlRow!.market_value : null;
      const pnlUsd = useSqlExact ? sqlRow!.pnl_usd : null;
      const pnlPct = useSqlExact ? sqlRow!.pnl_pct : null;

      const tax = useSqlExact && sqlRow
        ? {
            daysHeld: Number(sqlRow.days_held),
            daysRemaining: Number(sqlRow.days_remaining),
            isLongTerm: Boolean(sqlRow.is_long_term),
            eligibleDate: String(sqlRow.eligible_date),
          }
        : null;

      const effectiveSleeve = classifySleeve(lot.symbol, lot.sleeve);
      if (marketValue === null) {
        missingQuoteCount += 1;
      } else if (effectiveSleeve === "reserve") {
        reserveValue += marketValue;
      } else {
        totalCost += costBasis;
        pricedCost += costBasis;
        if (effectiveSleeve === "core") coreValue += marketValue;
        else satValue += marketValue;
      }

      return { ...lot, live, costBasis, marketValue, pnlUsd, pnlPct, tax };
    });

    const totalValue = coreValue + satValue;
    const corePct = totalValue > 0 ? (coreValue / totalValue) * 100 : 0;
    const satPct = totalValue > 0 ? (satValue / totalValue) * 100 : 0;
    const totalPnl = rows.filter(row => classifySleeve(row.symbol, row.sleeve) !== "reserve")
      .reduce((sum, row) => sum + Number(row.pnlUsd ?? NaN), 0);
    const totalPnlPct = pricedCost > 0 ? (totalPnl / pricedCost) * 100 : 0;

    return {
      rows,
      coreValue,
      satValue,
      reserveValue,
      totalCost,
      totalValue,
      corePct,
      satPct,
      totalPnl,
      totalPnlPct,
      missingQuoteCount,
    };
  }, [openLots, livePrices, sqlByLotId, todayEt]);

  // H5, R4b, R4c, R4d: Unified Balanced Boost Monthly Cash Allocator — ALWAYS calls selectPersonalizedSatellites
  // (including empty top50!) and fails closed when wash-sale / ledger RPC data is unavailable!
  const deposit = Math.max(0, Math.round(Number(monthlyCash) || 0));
  const allocatorPaused = Boolean(!previewMode && (washSaleUnavailable || ledgerLoadError || refreshingLedger || summaryUnavailable || metrics.missingQuoteCount > 0));
  const allocator = useMemo(() => {
    if (deposit <= 0 || allocatorPaused) {
      return {
        addToCore: 0,
        addToSat: 0,
        addToReserve: 0,
        reserveSymbol: "SGOV",
        regime: "unknown" as const,
        projectedCorePct: metrics.totalValue > 0 ? metrics.corePct : CORE_IDEAL,
        projectedSatPct: metrics.totalValue > 0 ? metrics.satPct : 100 - CORE_IDEAL,
      };
    }
    const regime = computeSystemicMarketRegime({
      spyPrice: livePrices.SPY || 0,
      spyMa200,
      spyHigh52w,
      spyQuoteStale: liveSpyStale,
    });
    const plan = computePersonalizedNextMonthPlan({
      openLots,
      sqlSummary: sqlPortfolioSummary,
      recentTransactions,
      sqlWashSaleLocks,
      livePrices,
      monthlyBudget: deposit,
      coreTargetPct: CORE_IDEAL,
      asOfDateStr: todayEt,
    });
    const addToCore = Math.max(0, plan.recommendedCoreUsd - plan.lockedCoreReserveUsd);
    const blocked = new Set<string>([
      ...plan.overweightSymbols.map((o) => o.symbol),
      ...plan.washSaleLocked.map((w) => w.symbol),
    ]);
    // R4c: ALWAYS run the shared Satellite allocator (even when top50 is empty!) so Portfolio,
    // Quick View, and Strategy produce 100% identical Core / Satellite / Reserve splits!
    const activeTop50 = top50.filter((p) => !archivedSymbols.has((p.symbol || "").toUpperCase()));
    const satSelection = selectPersonalizedSatellites({
      top50: activeTop50,
      count: 2,
      satelliteUsd: plan.recommendedSatUsd,
      blockedSymbols: blocked,
      heldBySymbol: plan.heldBySymbol,
      currentInvestedTotal: plan.totalValue,
      coreAllocatedUsd: addToCore,
      monthlyBudget: deposit,
      reserveSymbol: plan.reserveSymbol,
      marketRegime: regime.regime,
      maxSingleStockPct: 15,
    });

    const addToSat = satSelection.satelliteOrders.reduce((s, o) => s + o.usd, 0);
    const addToReserve = plan.lockedCoreReserveUsd + satSelection.unallocatedReserveUsd;

    const newTotal = metrics.totalValue + addToCore + addToSat;
    const projectedCorePct =
      newTotal > 0 ? ((metrics.coreValue + addToCore) / newTotal) * 100 : CORE_IDEAL;
    const projectedSatPct = 100 - projectedCorePct;
    return {
      addToCore,
      addToSat,
      addToReserve,
      reserveSymbol: plan.reserveSymbol,
      regime: regime.regime,
      projectedCorePct,
      projectedSatPct,
    };
  }, [
    openLots,
    top50,
    archivedSymbols,
    recentTransactions,
    sqlWashSaleLocks,
    livePrices,
    spyMa200,
    spyHigh52w,
    liveSpyStale,
    todayEt,
    allocatorPaused,
    sqlPortfolioSummary,
    metrics.totalValue,
    metrics.coreValue,
    metrics.corePct,
    metrics.satPct,
    deposit,
  ]);

  const allChecked = checks.every(Boolean);
  const inTargetBand = metrics.corePct >= CORE_TARGET_MIN && metrics.corePct <= CORE_TARGET_MAX;

  async function recordManualOrderLot(e: React.FormEvent) {
    e.preventDefault();
    if (!allChecked) return;
    setTicketSaved(null);
    setTicketError(null);

    const sym = ticketSymbol.trim().toUpperCase();
    const shares = Number((Number(ticketShares) || 0).toFixed(8));
    const price = Number((Number(ticketPrice) || 0).toFixed(4));
    const fees = Number(Math.max(0, Number(ticketFees) || 0).toFixed(4));
    const effectiveSleeve = classifySleeve(sym, ticketSleeve);

    if (!sym || shares <= 0 || price <= 0) {
      setTicketError("Enter a valid symbol, positive shares, and positive fill price.");
      return;
    }

    // R7: Reject future execution dates using America/New_York market calendar
    const currentEtDate = getTodayNewYorkIso();
    if (!ticketDate || ticketDate > currentEtDate) {
      setTicketError(
        `Execution date (${ticketDate || "empty"}) cannot be in the future (today is ${currentEtDate} ET). Keep planned future buys separate from confirmed fills.`
      );
      return;
    }

    const externalRef = `manual:${ticketDate}:${sym}:${shares.toFixed(8)}:${price.toFixed(4)}:${fees.toFixed(2)}`;

    const newLot: PortfolioLot = {
      id: `local-${Date.now()}`,
      user_id: profile.id,
      symbol: sym,
      sleeve: effectiveSleeve,
      shares,
      entry_price: price,
      purchase_date: ticketDate,
      target_weight_pct: effectiveSleeve === "core" ? 25 : effectiveSleeve === "reserve" ? 0 : 10,
      profit_target_pct: effectiveSleeve === "reserve" ? null : Number(ticketTargetPct) || 25,
      stop_loss_pct: effectiveSleeve === "reserve" ? null : Number(ticketStopPct) || 10,
      status: "open",
      notes: "Manually executed via Staged Order Ticket",
    };

    if (previewMode) {
      setLots((prev) => [newLot, ...prev]);
      setTicketSaved(`Staged lot recorded locally for ${sym} (${shares} sh @ ${formatCurrency(price)}).`);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setTicketError("Supabase client unavailable.");
      return;
    }

    // C3: Route ALL manual fills through the exact same atomic PostgreSQL RPC as Quick View!
    const { data: rpcSummary, error: rpcErr } = await supabase.rpc("record_confirmed_fills", {
      p_fills: [
        {
          symbol: sym,
          sleeve: effectiveSleeve,
          purchaseDate: ticketDate,
          shares,
          price,
          fees,
          externalRef,
        },
      ],
    });

    if (rpcErr) {
      setTicketError(`Atomic fill failed (zero partial writes): ${rpcErr.message}`);
      return;
    }

    // R3 & R4d: Refresh lots, summaries, recent sales, and wash-sale locks together!
    await refreshFullLedgerState();

    const summaryObj = (rpcSummary ?? {}) as { inserted?: number; skipped?: number };
    setTicketSaved(
      (summaryObj.skipped ?? 0) > 0
        ? `Duplicate fill skipped cleanly (already recorded for ${sym}).`
        : `Atomically logged confirmed fill to portfolio_lots & transactions for ${sym}.`
    );
  }

  return (
    <div className="space-y-6">
      {(ledgerLoadError || washSaleUnavailable || summaryUnavailable) && !previewMode && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-rose-400" />
            <div>
              <div className="font-semibold">
                Authoritative Ledger or Tax-Lock Data Unavailable (Automated Allocator Paused)
              </div>
              <div className="text-rose-200/80">
                {ledgerLoadError ||
                  "Wash-sale locks or SQL summary RPC could not be verified. Automated buy recommendations are paused fail-closed until refreshed."}
              </div>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void refreshFullLedgerState()}
            disabled={refreshingLedger}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingLedger ? "animate-spin" : ""}`} />
            Retry Refresh
          </Button>
        </div>
      )}

      {/* Top KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Total Portfolio Value (Base {formatCurrency(STARTING_CAPITAL, 0)})</CardDescription>
            <CardTitle className="text-2xl">
              {summaryUnavailable || metrics.missingQuoteCount > 0 ? "Unavailable" : formatCurrency(metrics.totalValue)}
            </CardTitle>
            {metrics.missingQuoteCount > 0 && (
              <p className="text-[11px] text-amber-300">
                {metrics.missingQuoteCount} lot(s) awaiting live market quote
              </p>
            )}
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Total Unrealized P&amp;L</CardDescription>
            <CardTitle
              className={`text-2xl ${metrics.totalPnl >= 0 ? "text-emerald-400" : "text-rose-400"}`}
            >
              {summaryUnavailable || metrics.missingQuoteCount > 0
                ? "Unavailable"
                : `${formatCurrency(metrics.totalPnl)} (${formatPercent(metrics.totalPnlPct)})`}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Core Sleeve (Target 70%)</CardDescription>
            <CardTitle className="text-2xl text-emerald-300">
              {metrics.missingQuoteCount ? "Unavailable" : `${metrics.corePct.toFixed(1)}%`}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Satellite Sleeve (Target 30%)</CardDescription>
            <CardTitle className="text-2xl text-sky-300">
              {metrics.missingQuoteCount ? "Unavailable" : `${metrics.satPct.toFixed(1)}%`}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {/* Robinhood Official CSV Sync (Owner-Only, $0, Zero Credentials) */}
      <RobinhoodCsvImporter
        userId={profile.id}
        previewMode={previewMode}
        existingLots={lots}
        onImported={(updatedLots) => {
          if (updatedLots) setLots(updatedLots);
          // R3 & R4d: Refresh SQL summary, recent sales, and wash-sale locks together after CSV commit!
          void refreshFullLedgerState();
        }}
      />

      {/* Allocation Bar + Monthly Cash Allocator */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Briefcase className="h-4 w-4 text-emerald-400" />
                2027 Core vs. Satellite Split
              </CardTitle>
              <CardDescription>
                Balanced Boost target: 70% Core ETFs + 30% Concentrated Satellites (SGOV Reserve tracked separately).
              </CardDescription>
            </div>
            <Badge variant={inTargetBand ? "success" : "warning"}>
              {inTargetBand ? "On Target" : "Drift Alert"}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex h-5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="bg-emerald-500 transition-all"
                style={{ width: `${Math.min(100, metrics.corePct)}%` }}
                title={`Core: ${metrics.missingQuoteCount ? "Unavailable" : `${metrics.corePct.toFixed(1)}%`}`}
              />
              <div
                className="bg-sky-500 transition-all"
                style={{ width: `${Math.min(100, metrics.satPct)}%` }}
                title={`Satellite: ${metrics.missingQuoteCount ? "Unavailable" : `${metrics.satPct.toFixed(1)}%`}`}
              />
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Core: {metrics.missingQuoteCount ? "Unavailable" : formatCurrency(metrics.coreValue)} ({metrics.missingQuoteCount ? "Unavailable" : `${metrics.corePct.toFixed(1)}%`})</span>
              <span>Satellite: {metrics.missingQuoteCount ? "Unavailable" : formatCurrency(metrics.satValue)} ({metrics.missingQuoteCount ? "Unavailable" : `${metrics.satPct.toFixed(1)}%`})</span>
            </div>

            <div className="pt-2">
              <Dialog open={buyModalOpen} onOpenChange={setBuyModalOpen}>
                <DialogTrigger asChild>
                  <Button className="w-full">
                    <ClipboardList className="h-4 w-4" />
                    Before You Buy Checklist &amp; Staged Order Ticket
                  </Button>
                </DialogTrigger>
                <DialogContent className="max-w-xl">
                  <DialogHeader>
                    <DialogTitle>Before You Buy — 4-Question Discipline Gate</DialogTitle>
                    <DialogDescription>
                      Manual execution only (no brokerage scraping). Complete all 4 checks to unlock
                      your Staged Order Ticket and record the filled lot.
                    </DialogDescription>
                  </DialogHeader>

                  <form onSubmit={recordManualOrderLot} className="space-y-4">
                    <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950 p-3">
                      {BEFORE_YOU_BUY_QUESTIONS.map((q, idx) => (
                        <label
                          key={idx}
                          className="flex items-start gap-2.5 text-xs text-slate-200 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checks[idx]}
                            onChange={(e) => {
                              const next = [...checks];
                              next[idx] = e.target.checked;
                              setChecks(next);
                            }}
                            className="mt-0.5 h-4 w-4 accent-emerald-500"
                          />
                          <span>
                            <strong>Q{idx + 1}:</strong> {q}
                          </span>
                        </label>
                      ))}
                    </div>

                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      <div>
                        <label className="text-xs text-slate-400">Symbol</label>
                        <Input
                          value={ticketSymbol}
                          onChange={(e) => setTicketSymbol(e.target.value.toUpperCase())}
                          required
                        />
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Sleeve</label>
                        <select
                          value={ticketSleeve}
                          onChange={(e) => setTicketSleeve(e.target.value as SleeveType)}
                          className="flex h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-100"
                        >
                          <option value="core">Core (70%)</option>
                          <option value="satellite">Satellite (30%)</option>
                          <option value="reserve">Reserve (SGOV / T-Bills)</option>
                        </select>
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Fill Date (ET)</label>
                        <Input
                          type="date"
                          max={todayEt}
                          value={ticketDate}
                          onChange={(e) => setTicketDate(e.target.value)}
                          required
                        />
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Filled Shares (8-dec)</label>
                        <Input
                          type="number"
                          step="0.00000001"
                          value={ticketShares}
                          onChange={(e) => setTicketShares(e.target.value)}
                          required
                        />
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Actual Fill Price ($)</label>
                        <Input
                          type="number"
                          step="0.0001"
                          value={ticketPrice}
                          onChange={(e) => setTicketPrice(e.target.value)}
                          required
                        />
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Fees ($)</label>
                        <Input
                          type="number"
                          step="0.01"
                          min="0"
                          value={ticketFees}
                          onChange={(e) => setTicketFees(e.target.value)}
                        />
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Target (%)</label>
                        <Input
                          type="number"
                          value={ticketTargetPct}
                          onChange={(e) => setTicketTargetPct(e.target.value)}
                        />
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Stop-Loss (%)</label>
                        <Input
                          type="number"
                          value={ticketStopPct}
                          onChange={(e) => setTicketStopPct(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-3 text-xs text-emerald-100">
                      <div className="font-semibold mb-1 flex items-center gap-1.5">
                        <CheckSquare className="h-3.5 w-3.5" /> Manual Staged Order Ticket Preview
                      </div>
                      BUY {ticketShares || "0"} shares of <strong>{ticketSymbol || "—"}</strong>{" "}
                      ({classifySleeve(ticketSymbol, ticketSleeve).toUpperCase()}) at{" "}
                      {formatCurrency(Number(ticketPrice) || 0)} (+ {formatCurrency(Number(ticketFees) || 0)} fees) ={" "}
                      <strong>
                        {formatCurrency(
                          (Number(ticketShares) || 0) * (Number(ticketPrice) || 0) +
                            (Number(ticketFees) || 0)
                        )}
                      </strong>{" "}
                      total. Place manually in Robinhood, then log your confirmed fill below.
                    </div>

                    {ticketError && (
                      <p className="text-xs text-rose-300">{ticketError}</p>
                    )}
                    {ticketSaved && (
                      <p className="text-xs text-emerald-300">{ticketSaved}</p>
                    )}

                    <div className="flex justify-end gap-2">
                      <Button type="button" variant="outline" onClick={() => setBuyModalOpen(false)}>
                        Close
                      </Button>
                      <Button type="submit" disabled={!allChecked}>
                        {allChecked ? "Log Manual Fill to Portfolio" : "Complete All 4 Checks First"}
                      </Button>
                    </div>
                  </form>
                </DialogContent>
              </Dialog>
            </div>
          </CardContent>
        </Card>

        {/* Monthly Cash Allocator */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Calculator className="h-4 w-4 text-emerald-400" />
              Monthly Cash Allocator
            </CardTitle>
            <CardDescription>
              Enter your monthly deposit to compute exact Core vs. Satellite buys that steer back
              toward your 70% Core / 30% Satellite Balanced Boost target without selling taxable winners.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center gap-3">
              <label className="text-xs font-medium text-slate-300 shrink-0">
                Monthly Deposit ($)
              </label>
              <Input
                type="number"
                min="0"
                step="50"
                value={monthlyCash}
                onChange={(e) => setMonthlyCash(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 p-3">
                <div className="text-xs text-emerald-300">Allocate to Core</div>
                <div className="text-xl font-bold text-slate-100">
                  {formatCurrency(allocator.addToCore)}
                </div>
                <div className="text-[11px] text-slate-400">
                  New Core Weight: {allocator.projectedCorePct.toFixed(1)}%
                </div>
              </div>
              <div className="rounded-lg border border-sky-500/20 bg-sky-500/10 p-3">
                <div className="text-xs text-sky-300">Allocate to Satellite</div>
                <div className="text-xl font-bold text-slate-100">
                  {formatCurrency(allocator.addToSat)}
                </div>
                <div className="text-[11px] text-slate-400">
                  New Satellite Weight: {allocator.projectedSatPct.toFixed(1)}%
                </div>
              </div>
              <div className="rounded-lg border border-amber-500/20 bg-amber-500/10 p-3">
                <div className="text-xs text-amber-300">
                  Route to {allocator.reserveSymbol} Reserve
                </div>
                <div className="text-xl font-bold text-slate-100">
                  {formatCurrency(allocator.addToReserve)}
                </div>
                <div className="text-[11px] text-slate-400">
                  Cap / regime / wash-sale overflow
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Lot-Level P&L & 366-Day Tax Timer Table */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            Private Tax-Lot Ledger &amp; 366-Day Long-Term Tax Timer
          </CardTitle>
          <CardDescription>
            Protected by strict owner-only Supabase RLS. Every lot tracks deterministic holding days
            toward long-term capital gains (&gt; 365 days).
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                  <th className="py-2.5 pr-4">Symbol</th>
                  <th className="py-2.5 px-3">Sleeve</th>
                  <th className="py-2.5 px-3">Shares</th>
                  <th className="py-2.5 px-3">Entry / Live</th>
                  <th className="py-2.5 px-3">Market Value</th>
                  <th className="py-2.5 px-3">Lot P&amp;L</th>
                  <th className="py-2.5 pl-3">366-Day Tax Timer</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {metrics.rows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-400">
                      No open portfolio lots yet. Use the Before You Buy checklist above to stage
                      and log your first lot.
                    </td>
                  </tr>
                ) : (
                  metrics.rows.map((row) => (
                    <tr key={row.id}>
                      <td className="py-3 pr-4 font-semibold text-slate-100">{row.symbol}</td>
                      <td className="py-3 px-3">
                        <Badge variant={row.sleeve === "core" ? "success" : "secondary"}>
                          {row.sleeve}
                        </Badge>
                      </td>
                      <td className="py-3 px-3 text-slate-200">{row.shares}</td>
                      <td className="py-3 px-3 text-slate-300">
                        {formatCurrency(row.entry_price)} →{" "}
                        {row.live !== null ? formatCurrency(row.live) : "Quote unavailable"}
                      </td>
                      <td className="py-3 px-3 font-medium text-slate-100">
                        {row.marketValue !== null ? formatCurrency(row.marketValue) : "Pending quote"}
                      </td>
                      <td
                        className={`py-3 px-3 font-semibold ${
                          row.pnlUsd === null
                            ? "text-slate-400"
                            : row.pnlUsd >= 0
                            ? "text-emerald-400"
                            : "text-rose-400"
                        }`}
                      >
                        {row.pnlUsd !== null && row.pnlPct !== null
                          ? `${formatCurrency(row.pnlUsd)} (${formatPercent(row.pnlPct)})`
                          : "Unavailable"}
                      </td>
                      <td className="py-3 pl-3">
                        {!row.tax ? "Unavailable" : row.tax.isLongTerm ? (
                          <Badge variant="success">Long-Term Qualified ({row.tax.daysHeld}d)</Badge>
                        ) : (
                          <Badge variant="warning" className="gap-1">
                            <Clock className="h-3 w-3" />
                            Short-Term · {row.tax.daysRemaining}d left
                          </Badge>
                        )}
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
