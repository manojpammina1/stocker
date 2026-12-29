"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Briefcase,
  Calculator,
  CheckSquare,
  ClipboardList,
  Clock,
  ShieldCheck,
} from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { PortfolioLot, Profile } from "@/lib/types";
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

interface PortfolioClientProps {
  profile: Profile;
  initialLots: PortfolioLot[];
  livePrices: Record<string, number>;
  previewMode: boolean;
}

const STARTING_CAPITAL = 2000;
const CORE_TARGET_MIN = 65;
const CORE_TARGET_MAX = 75;
const CORE_IDEAL = 70;

const BEFORE_YOU_BUY_QUESTIONS = [
  "Can I explain how this company makes money in 2 plain sentences?",
  "Does this buy keep my 2027 portfolio inside Core (70–80%) / Satellite (20–30%)?",
  "Am I comfortable holding this lot for 366+ days for long-term tax treatment?",
  "Have I reviewed the Traffic Lights and Biggest Risk without chasing green candles?",
];

export function PortfolioClient({
  profile,
  initialLots,
  livePrices: initialLivePrices,
  previewMode,
}: PortfolioClientProps) {
  const [lots, setLots] = useState<PortfolioLot[]>(initialLots);
  const [livePrices, setLivePrices] = useState<Record<string, number>>(initialLivePrices);
  const [monthlyCash, setMonthlyCash] = useState<string>("500");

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
          const row = payload.new as { symbol?: string; status?: string; last_price?: number | null };
          if (row.symbol && row.status === "active" && row.last_price != null) {
            setLivePrices((prev) => ({ ...prev, [row.symbol!]: Number(row.last_price) }));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [previewMode]);

  // 4-question "Before You Buy" modal + Manual Staged Order Ticket
  const [buyModalOpen, setBuyModalOpen] = useState(false);
  const [checks, setChecks] = useState<boolean[]>([false, false, false, false]);
  const [ticketSymbol, setTicketSymbol] = useState("VOO");
  const [ticketSleeve, setTicketSleeve] = useState<"core" | "satellite">("core");
  const [ticketShares, setTicketShares] = useState("1");
  const [ticketPrice, setTicketPrice] = useState("548.40");
  const [ticketStopPct, setTicketStopPct] = useState("10");
  const [ticketTargetPct, setTicketTargetPct] = useState("25");
  const [ticketSaved, setTicketSaved] = useState<string | null>(null);

  const openLots = useMemo(() => lots.filter((l) => l.status !== "closed"), [lots]);

  const metrics = useMemo(() => {
    let coreValue = 0;
    let satValue = 0;
    let reserveValue = 0;
    let totalCost = 0;

    const rows = openLots.map((lot) => {
      const live = livePrices[lot.symbol] ?? lot.entry_price;
      const costBasis = lot.shares * lot.entry_price;
      const marketValue = lot.shares * live;
      const pnlUsd = marketValue - costBasis;
      const pnlPct = costBasis > 0 ? (pnlUsd / costBasis) * 100 : 0;
      const tax = computeTaxTimerDays(lot.purchase_date);

      if (lot.sleeve === "reserve" || lot.symbol.toUpperCase() === "SGOV") {
        reserveValue += marketValue;
      } else {
        totalCost += costBasis;
        if (lot.sleeve === "core") coreValue += marketValue;
        else satValue += marketValue;
      }

      return { ...lot, live, costBasis, marketValue, pnlUsd, pnlPct, tax };
    });

    const totalValue = coreValue + satValue;
    const corePct = totalValue > 0 ? (coreValue / totalValue) * 100 : 0;
    const satPct = totalValue > 0 ? (satValue / totalValue) * 100 : 0;
    const totalPnl = totalValue - totalCost;
    const totalPnlPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;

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
    };
  }, [openLots, livePrices]);

  // Monthly Cash Allocator toward 70% Core / 30% Satellite Balanced Boost target
  const deposit = Math.max(0, Number(monthlyCash) || 0);
  const allocator = useMemo(() => {
    const newTotal = metrics.totalValue + deposit;
    const desiredCore = newTotal * (CORE_IDEAL / 100);
    const coreNeed = Math.max(0, desiredCore - metrics.coreValue);
    const addToCore = Math.min(deposit, coreNeed);
    const addToSat = Math.max(0, deposit - addToCore);
    const projectedCorePct = newTotal > 0 ? ((metrics.coreValue + addToCore) / newTotal) * 100 : 70;
    const projectedSatPct = 100 - projectedCorePct;
    return { addToCore, addToSat, projectedCorePct, projectedSatPct };
  }, [metrics.totalValue, metrics.coreValue, deposit]);

  const allChecked = checks.every(Boolean);
  const inTargetBand = metrics.corePct >= CORE_TARGET_MIN && metrics.corePct <= CORE_TARGET_MAX;

  async function recordManualOrderLot(e: React.FormEvent) {
    e.preventDefault();
    if (!allChecked) return;

    const sym = ticketSymbol.trim().toUpperCase();
    const shares = Math.max(0.0001, Number(ticketShares) || 0);
    const price = Math.max(0.01, Number(ticketPrice) || 0);
    const today = new Date().toISOString().slice(0, 10);

    const newLot: PortfolioLot = {
      id: `local-${Date.now()}`,
      user_id: profile.id,
      symbol: sym,
      sleeve: ticketSleeve,
      shares,
      entry_price: price,
      purchase_date: today,
      target_weight_pct: ticketSleeve === "core" ? 25 : 10,
      profit_target_pct: Number(ticketTargetPct) || 25,
      stop_loss_pct: Number(ticketStopPct) || 10,
      status: "open",
      notes: "Manually executed via Staged Order Ticket",
    };

    if (previewMode) {
      setLots((prev) => [newLot, ...prev]);
      setTicketSaved(`Staged lot recorded locally for ${sym} (${shares} sh @ ${formatCurrency(price)}).`);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const { data, error } = await supabase
      .from("portfolio_lots")
      .insert({
        user_id: profile.id,
        symbol: sym,
        sleeve: ticketSleeve,
        shares,
        entry_price: price,
        purchase_date: today,
        target_weight_pct: newLot.target_weight_pct,
        profit_target_pct: newLot.profit_target_pct,
        stop_loss_pct: newLot.stop_loss_pct,
        status: "open",
        notes: newLot.notes,
      })
      .select("*")
      .single();

    if (error) {
      setTicketSaved(`Error: ${error.message}`);
      return;
    }

    await supabase.from("transactions").insert({
      user_id: profile.id,
      lot_id: data.id,
      symbol: sym,
      action: "buy",
      shares,
      price,
      total_amount: Number((shares * price).toFixed(2)),
      notes: "Manual execution after 4-question Before You Buy checklist",
    });

    setLots((prev) => [data as PortfolioLot, ...prev]);
    setTicketSaved(`Manual lot logged to portfolio_lots & transactions for ${sym}.`);
  }

  return (
    <div className="space-y-6">
      {/* Top KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Total Portfolio Value (Base {formatCurrency(STARTING_CAPITAL, 0)})</CardDescription>
            <CardTitle className="text-2xl">{formatCurrency(metrics.totalValue)}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Total Unrealized P&amp;L</CardDescription>
            <CardTitle
              className={`text-2xl ${metrics.totalPnl >= 0 ? "text-emerald-400" : "text-rose-400"}`}
            >
              {formatCurrency(metrics.totalPnl)} ({formatPercent(metrics.totalPnlPct)})
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Core Sleeve (Target 70–80%)</CardDescription>
            <CardTitle className="text-2xl text-emerald-300">
              {metrics.corePct.toFixed(1)}%
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Satellite Sleeve (Target 20–30%)</CardDescription>
            <CardTitle className="text-2xl text-sky-300">
              {metrics.satPct.toFixed(1)}%
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {/* Robinhood Official CSV Sync (Owner-Only, $0, Zero Credentials) */}
      <RobinhoodCsvImporter
        userId={profile.id}
        previewMode={previewMode}
        existingLots={lots}
        onImported={(updatedLots) => setLots(updatedLots)}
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
                Keep Core index/compounders at 70–80% and high-conviction Satellites at 20–30%.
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
                title={`Core: ${metrics.corePct.toFixed(1)}%`}
              />
              <div
                className="bg-sky-500 transition-all"
                style={{ width: `${Math.min(100, metrics.satPct)}%` }}
                title={`Satellite: ${metrics.satPct.toFixed(1)}%`}
              />
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Core: {formatCurrency(metrics.coreValue)} ({metrics.corePct.toFixed(1)}%)</span>
              <span>Satellite: {formatCurrency(metrics.satValue)} ({metrics.satPct.toFixed(1)}%)</span>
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
                          onChange={(e) => setTicketSleeve(e.target.value as "core" | "satellite")}
                          className="flex h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-100"
                        >
                          <option value="core">Core (70–80%)</option>
                          <option value="satellite">Satellite (20–30%)</option>
                        </select>
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Shares</label>
                        <Input
                          type="number"
                          step="0.0001"
                          value={ticketShares}
                          onChange={(e) => setTicketShares(e.target.value)}
                          required
                        />
                      </div>
                      <div>
                        <label className="text-xs text-slate-400">Limit / Fill Price ($)</label>
                        <Input
                          type="number"
                          step="0.01"
                          value={ticketPrice}
                          onChange={(e) => setTicketPrice(e.target.value)}
                          required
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
                      ({ticketSleeve.toUpperCase()}) at limit{" "}
                      {formatCurrency(Number(ticketPrice) || 0)} ={" "}
                      <strong>
                        {formatCurrency((Number(ticketShares) || 0) * (Number(ticketPrice) || 0))}
                      </strong>{" "}
                      total. Place manually in your brokerage app, then save below.
                    </div>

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
              toward a 75% / 25% target without selling taxable winners.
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

            <div className="grid grid-cols-2 gap-3">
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
                        {formatCurrency(row.entry_price)} → {formatCurrency(row.live)}
                      </td>
                      <td className="py-3 px-3 font-medium text-slate-100">
                        {formatCurrency(row.marketValue)}
                      </td>
                      <td
                        className={`py-3 px-3 font-semibold ${
                          row.pnlUsd >= 0 ? "text-emerald-400" : "text-rose-400"
                        }`}
                      >
                        {formatCurrency(row.pnlUsd)} ({formatPercent(row.pnlPct)})
                      </td>
                      <td className="py-3 pl-3">
                        {row.tax.isLongTerm ? (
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
