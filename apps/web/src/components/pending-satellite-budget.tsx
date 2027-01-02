"use client";

import Link from "next/link";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { getTodayNewYorkIso } from "@/lib/robinhood-sync";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { formatCurrency } from "@/lib/utils";

interface Opportunity {
  symbol: string;
  generation: number;
  ticket_id?: string;
  requires_funding?: boolean;
  last_price: number;
  regular_price_updated_at: string;
  expires_at: string;
  maximum_amount: number;
  estimated_shares: number;
  remaining_pending: number;
  projected_exposure: number;
}

interface Cycle {
  id: string;
  cycle_month: string;
  confirmed_contribution: number;
  original_allocation: number;
  spent: number;
  adjusted: number;
}

interface PendingReview {
  cycle_id: string | null;
  original_allocation: number;
  previous_unused: number;
  confirmed_purchases: number;
  applied_purchases: number;
  pending: number;
  scheduled_reserve: number;
  dip_reserve: number;
  cash_available: number;
  cash_verified_at: string | null;
  parked: number;
  reserve_loss?: number;
  scheduled_shortfall?: number;
  optional_reserve_recorded?: boolean;
  locations: Record<string, number>;
  reserve_fallback: string;
  core_commitment?: number;
  flagged_purchases: number;
  status: string;
  last_success_at: string | null;
  opportunities: Opportunity[];
  cycles: Cycle[];
}

interface BudgetAuditEntry {
  id: string;
  event_type: string;
  created_at: string;
  details: { amount?: number; actual?: number; cycle_id?: string; discrepancy?: string; reason?: string };
}

const AUDIT_LABELS: Record<string, string> = {
  cash_confirmed: "Settled transfer confirmed",
  cycle_confirmed: "Investment cycle confirmed",
  purchase_linked: "Confirmed stock purchase applied",
  purchase_reconciled: "Purchase funding discrepancy",
  broker_correction: "Broker correction recorded",
  reserve_parked: "Reserve ETF purchase logged",
  reserve_settled: "Reserve sale settlement confirmed",
  settled_cash_verified: "Settled cash verified",
  budget_reduced: "Unused allocation reduced",
};

interface BrokerageEntry {
  id: string;
  symbol: string | null;
  action: string;
  total_amount: number;
  executed_at: string;
  external_ref: string | null;
}

const STATUS: Record<string, string> = {
  no_budget: "No funded satellite budget remains. Confirm a contribution to get started.",
  funding_reconciliation: "A reserve correction left a scheduled contribution short. Review the affected funding before investing.",
  funding_required: "Verify settled brokerage cash before reviewing purchases. Reserve ETF shares may need to be sold manually.",
  regime_unavailable: "Current SPY data is unavailable. Satellite purchases are paused.",
  market_restricted: "Market conditions or an urgent risk currently restrict satellite purchases.",
  screen_stale: "The latest stock screen is stale or unavailable.",
  prices_unavailable: "Current portfolio prices are unavailable. Satellite purchases are paused.",
  portfolio_limit: "The portfolio has reached its satellite exposure limit.",
  cycle_limit: "Two satellite stocks have already been purchased in this cycle.",
  no_candidates: "No stocks currently pass the trend, price, wash-sale and concentration checks.",
  market_closed: "The regular trading session is closed.",
  scan_stale: "Waiting for a fresh monitoring scan.",
  eligible: "Current opportunities are ready to review.",
};

function timeInNewYork(value: string): string {
  return new Date(value).toLocaleTimeString("en-US", {
    timeZone: "America/New_York", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  });
}

function field(form: FormData, name: string): string {
  return String(form.get(name) ?? "").trim();
}

export interface SatelliteFundingSyncState {
  fundedCycle: boolean;
  optionalReserveRecorded: boolean;
  coreCommitmentRemaining: number | null;
}

export function PendingSatelliteBudget({
  userId, ordersPaused, onFundedCycle,
}: {
  userId: string;
  ordersPaused: boolean;
  onFundedCycle: (funded: boolean, sync?: SatelliteFundingSyncState) => void;
}) {
  const [review, setReview] = useState<PendingReview | null>(null);
  const [entries, setEntries] = useState<BrokerageEntry[]>([]);
  const [staged, setStaged] = useState<Opportunity | null>(null);
  const [reviewed, setReviewed] = useState<Opportunity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<BudgetAuditEntry[]>([]);
  const [moreHistory, setMoreHistory] = useState(false);
  const request = useRef(0);
  const [client] = useState(createBrowserSupabaseClient);
  const today = getTodayNewYorkIso();

  const loadReview = useCallback(async () => {
    if (!client) return null;
    const sequence = ++request.current;
    const { data, error: failure } = await client.rpc("get_pending_satellite_review");
    if (sequence !== request.current) return null;
    if (failure || !data || !Array.isArray(data.opportunities) || !Array.isArray(data.cycles)) {
      setError("Pending satellite data is temporarily unavailable.");
      setStaged(null);
      return null;
    }
    const next = data as PendingReview;
    setReview(next);
    const hasCycle = Boolean(next.cycle_id);
    onFundedCycle(hasCycle, {
      fundedCycle: hasCycle,
      optionalReserveRecorded:
        Boolean(next.optional_reserve_recorded) ||
        Number(next.scheduled_reserve ?? 0) > 0 ||
        Number(next.dip_reserve ?? 0) > 0 ||
        Number(next.scheduled_shortfall ?? 0) > 0,
      coreCommitmentRemaining: hasCycle && typeof next.core_commitment === "number" ? next.core_commitment : null,
    });
    setStaged((prior) => {
      if (!prior) return null;
      const current = next.opportunities.find((item) => item.symbol === prior.symbol && item.generation === prior.generation);
      return current && !current.requires_funding && current.maximum_amount === prior.maximum_amount && current.last_price === prior.last_price ? { ...current, ticket_id: prior.ticket_id } : null;
    });
    return next;
  }, [client, onFundedCycle]);

  const loadEntries = useCallback(async () => {
    if (!client) return;
    const [cash, trades] = await Promise.all([
      client.from("transactions").select("id,symbol,action,total_amount,executed_at,external_ref")
        .eq("action", "deposit").like("external_ref", "broker-cash:%").order("executed_at", { ascending: false }).limit(40),
      client.from("transactions").select("id,symbol,action,total_amount,executed_at,external_ref")
        .in("action", ["buy", "sell"]).order("executed_at", { ascending: false }).limit(80),
    ]);
    if (!cash.error && !trades.error) setEntries([...(cash.data ?? []), ...(trades.data ?? [])]);
  }, [client]);

  useEffect(() => {
    if (!client) return;
    void loadReview();
    void loadEntries();
    const filter = "user_id=eq." + userId;
    const channel = client.channel("pending-satellite-" + userId);
    for (const table of ["satellite_budget_cycles", "satellite_budget_debits", "satellite_monitor_runs", "satellite_opportunities", "satellite_cash_verifications", "satellite_reserve_parking", "satellite_reserve_settlements"]) {
      channel.on("postgres_changes", { event: "*", schema: "public", table, filter }, () => void loadReview());
    }
    channel.on("postgres_changes", { event: "*", schema: "public", table: "transactions", filter }, () => {
      void loadReview();
      void loadEntries();
    });
    channel.subscribe();
    const timer = window.setInterval(() => void loadReview(), 20_000);
    return () => {
      request.current++;
      window.clearInterval(timer);
      void client.removeChannel(channel);
    };
  }, [client, userId, loadReview, loadEntries]);

  async function loadHistory(offset = 0) {
    if (!client) return;
    const { data, error: failure } = await client.from("satellite_budget_audit")
      .select("id,event_type,created_at,details")
      .order("created_at", { ascending: false }).order("id", { ascending: false })
      .range(offset, offset + 39);
    if (failure) {
      setError("Could not load satellite accounting history.");
      return;
    }
    const page = (data ?? []) as BudgetAuditEntry[];
    setHistory((prior) => offset === 0 ? page : [...prior, ...page]);
    setMoreHistory(page.length === 40);
  }

  async function call(name: string, params: Record<string, unknown>) {
    if (!client) return;
    setBusy(true);
    setError(null);
    try {
      const result = await client.rpc(name, params);
      if (result.error) throw new Error(result.error.message);
      await Promise.all([loadReview(), loadEntries(), showHistory ? loadHistory() : undefined]);
      if (name === "record_confirmed_satellite_fills" && Number(result.data?.pending_satellite_unlinked ?? 0) > 0) {
        setError("The execution was saved in your ledger. Pending funds were not applied. Check the cycle and use Apply pending budget to purchase when the execution is covered.");
      }
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The confirmation could not be saved.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, name: string, values: (form: FormData) => Record<string, unknown>) {
    event.preventDefault();
    void call(name, values(new FormData(event.currentTarget)));
  }

  async function stage(opportunity: Opportunity) {
    if (ordersPaused || opportunity.requires_funding) return;
    setError(null);
    if (!client) return;
    const response = await client.rpc("review_satellite_order", { p_symbol: opportunity.symbol, p_generation: opportunity.generation });
    const updated = response.data as Opportunity | null;
    if (response.error || !updated || Date.parse(updated.expires_at) <= Date.now()) {
      setError("This opportunity is no longer actionable. Wait for the next successful scan.");
      return;
    }
    setStaged(updated);
    setReviewed(updated);
  }

  async function recordFill(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const symbol = field(form, "symbol").toUpperCase();
    const purchaseDate = field(form, "date");
    const shares = Number(field(form, "shares"));
    const price = Number(field(form, "price"));
    const fees = Number(field(form, "fees") || "0");
    const externalRef = ["manual", purchaseDate, symbol, shares.toFixed(8), price.toFixed(4), fees.toFixed(2)].join(":");
    const saved = await call("record_confirmed_satellite_fills", {
      p_fills: [{ symbol, sleeve: "satellite", purchaseDate, shares, price, fees, externalRef, usePendingSatellite: true, reviewTicketId: reviewed?.symbol === symbol ? reviewed.ticket_id : undefined }],
    });
    if (saved) {
      setStaged(null);
      setReviewed(null);
    }
  }

  const reserveNames = Object.keys(review?.locations ?? {});
  const opportunities = ordersPaused ? [] : (review?.opportunities ?? []).filter((item) => Date.parse(item.expires_at) > Date.now());
  const applied = review?.applied_purchases ?? review?.confirmed_purchases ?? 0;
  const deployed = review ? Math.min(100, Math.round(100 * applied / Math.max(1, review.pending + applied))) : 0;
  const sources = entries.filter((entry) => entry.action === "deposit");
  const reserveBuys = entries.filter((entry) => entry.action === "buy" && ["SGOV", "SHV"].includes(entry.symbol ?? ""));
  const reserveSales = entries.filter((entry) => entry.action === "sell" && ["SGOV", "SHV"].includes(entry.symbol ?? ""));
  const satelliteBuys = entries.filter((entry) => entry.action === "buy" &&
    !["VOO", "VXUS", "SCHD", "QQQM", "SPY", "VTI", "QQQ", "SGOV", "SHV", "BIL", "USFR", "TFLO", "GLD", "SLV", "TLT", "IEF", "ITA"].includes(entry.symbol ?? ""));

  return (
    <Card className="border-sky-500/25">
      <CardHeader>
        <CardTitle className="text-lg">Pending Satellite Budget</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && <p role="alert" className="text-sm text-amber-300">{error}</p>}
        {!review && !error && <p className="text-sm text-slate-400">Loading confirmed funding…</p>}
        {review && (
          <>
            <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
              <div><dt className="text-slate-400">Original allocation</dt><dd>{formatCurrency(review.original_allocation)}</dd></div>
              <div><dt className="text-slate-400">Previous unused budget</dt><dd>{formatCurrency(review.previous_unused)}</dd></div>
              <div><dt className="text-slate-400">Confirmed purchases this cycle</dt><dd>{formatCurrency(review.confirmed_purchases)}</dd></div>
              <div><dt className="text-slate-400">Remaining pending budget</dt><dd className="font-semibold text-sky-300">{formatCurrency(review.pending)}</dd></div>
              <div><dt className="text-slate-400">Scheduled investment reserve</dt><dd>{formatCurrency(review.scheduled_reserve)}</dd></div>
              <div><dt className="text-slate-400">Additional dip reserve</dt><dd>{formatCurrency(review.dip_reserve)}</dd></div>
              <div><dt className="text-slate-400">Verified cash available</dt><dd>{formatCurrency(review.cash_available)}</dd></div>
              <div><dt className="text-slate-400">Reserve location</dt><dd>{reserveNames.length ? reserveNames.join(", ") : "Brokerage cash"}</dd></div>
            </dl>
            <progress className="w-full accent-sky-400" aria-label="Satellite budget deployed" max={100} value={deployed} />
            <p className="text-sm text-slate-400">{deployed}% deployed
              {review.last_success_at ? " · Last successful scan " + timeInNewYork(review.last_success_at) : ""}
              {" · " + opportunities.length + " eligible"}
            </p>
            <p className="text-sm" aria-live="polite">{ordersPaused ? "Portfolio safety checks are pending." :
              (review.status === "eligible" && opportunities.length === 0 ? "Waiting for a fresh opportunity scan." :
                STATUS[review.status] ?? STATUS.scan_stale)}</p>
            {review.parked > 0 && <p className="text-sm text-amber-300">
              {formatCurrency(review.parked)} is still tied to reserve ETF purchases. Confirm any manual sale and cash settlement before investing.
            </p>}
            {(review.reserve_loss ?? 0) > 0 && <p className="text-sm text-amber-300">{formatCurrency(review.reserve_loss ?? 0)} in settled reserve ETF losses reduced the affected earmarks.</p>}
            {(review.scheduled_shortfall ?? 0) > 0 && <p className="text-sm text-amber-300">Scheduled funding shortfall {formatCurrency(review.scheduled_shortfall ?? 0)}. New satellite tickets are paused.</p>}
            {review.flagged_purchases > 0 && <p className="text-sm text-amber-300">Review confirmed purchases that exceeded available funding in the accounting history.</p>}
            <Button type="button" variant="outline" onClick={() => {
              if (!showHistory) void loadHistory();
              setShowHistory(!showHistory);
            }}>
              {showHistory ? "Hide history" : "View history"}
            </Button>
            {showHistory && <ul className="space-y-2 text-sm" aria-label="Satellite cycle history">
              {review.cycles.map((cycle) => <li key={cycle.id}>
                {cycle.cycle_month.slice(0, 7)} · {formatCurrency(cycle.confirmed_contribution)} contribution · {formatCurrency(cycle.original_allocation)} satellite · {formatCurrency(cycle.spent)} used
                {cycle.adjusted > 0 && ' · ' + formatCurrency(cycle.adjusted) + ' adjusted'}
              </li>)}
              {!review.cycles.length && <li>No confirmed cycles.</li>}
            </ul>}
            {showHistory && history.length > 0 && (
              <div className="space-y-2 text-sm">
                <h3 className="font-medium">Accounting activity</h3>
                <ol className="space-y-2" aria-label="Satellite accounting activity">
                  {history.map((entry) => (
                    <li key={entry.id} className="border-b border-slate-800 pb-1">
                      {new Date(entry.created_at).toLocaleDateString("en-US", { timeZone: "America/New_York" })}
                      {" · " + (AUDIT_LABELS[entry.event_type] ?? "Accounting updated")}
                      {entry.details.amount != null || entry.details.actual != null ? " · " + formatCurrency(entry.details.amount ?? entry.details.actual ?? 0) : ""}
                      {entry.details.discrepancy && " · " + entry.details.discrepancy}
                      {entry.details.reason && " · " + entry.details.reason}
                    </li>
                  ))}
                </ol>
                {moreHistory && <Button type="button" variant="outline" onClick={() => void loadHistory(history.length)}>Load earlier activity</Button>}
              </div>
            )}

          </>
        )}

        {opportunities.map((item) => (
          <section className="space-y-2 rounded-lg border border-emerald-500/30 p-3 text-sm" key={item.symbol}>
            <h3 className="font-semibold text-emerald-300">{item.symbol}</h3>
            <p>Observed price {formatCurrency(item.last_price)} at {timeInNewYork(item.regular_price_updated_at)}</p>
            <p>{item.requires_funding ? "Potential maximum after cash verification" : "Maximum"} {formatCurrency(item.maximum_amount)} · estimated {item.estimated_shares} shares</p>
            <p>Stock exposure after purchase {Number(item.projected_exposure).toFixed(1)}% · pending after purchase {formatCurrency(item.remaining_pending)}</p>
            <p className="text-slate-400">Positive momentum, RSI within range, and portfolio and wash-sale checks passed.</p>
            <div className="flex flex-wrap items-center gap-2">
              {item.requires_funding ? <span className="text-amber-300">Verify settled cash to stage</span> : <Button type="button" onClick={() => void stage(item)} disabled={busy}>Review order</Button>}
              <Button type="button" variant="outline" disabled={busy} onClick={() => void call("skip_satellite_opportunity", { p_symbol: item.symbol, p_generation: item.generation })}>Skip</Button>
              <Link className="text-sky-300 underline" href={"/ticker/" + encodeURIComponent(item.symbol)}>View details</Link>
            </div>
          </section>
        ))}

        {staged && !ordersPaused && Date.parse(staged.expires_at) > Date.now() && (
          <section className="space-y-2 rounded-lg border border-sky-500/30 p-3" aria-label="Staged manual satellite order">
            <h3 className="font-semibold">Manual order ticket for {staged.symbol}</h3>
            <p className="text-sm">Buy up to {formatCurrency(staged.maximum_amount)} (about {staged.estimated_shares} shares at the observed price).</p>
            <p className="text-sm text-slate-400">Verify the current price and settled cash in your brokerage. Place the order yourself, then record the actual fill below.</p>
            <Button type="button" variant="outline" onClick={() => setStaged(null)}>Close ticket</Button>
          </section>
        )}

        <details open={staged ? true : undefined} className="space-y-3">
          <summary className="cursor-pointer text-sm font-medium">Record a confirmed satellite purchase</summary>
          <form className="grid gap-2 sm:grid-cols-2" key={reviewed?.symbol ?? "manual"} onSubmit={recordFill}>
            <label>Stock symbol<Input name="symbol" required defaultValue={reviewed?.symbol ?? ""} pattern="[A-Za-z][A-Za-z0-9.\-]*" /></label>
            <label>Executed date (ET)<Input name="date" type="date" defaultValue={today} max={today} required /></label>
            <label>Actual filled shares<Input name="shares" type="number" step="0.00000001" min="0.00000001" required /></label>
            <label>Actual fill price<Input name="price" type="number" min="0.0001" step="0.0001" required /></label>
            <label>Actual fees<Input name="fees" type="number" min="0" step="0.0001" defaultValue="0" /></label>
            <label className="self-center"><input type="checkbox" required /> I placed this order and verified the fill.</label>
            <Button type="submit" disabled={busy}>Confirm executed purchase</Button>
          </form>
          {satelliteBuys.length > 0 && <form className="grid gap-2 sm:grid-cols-2" onSubmit={(event) =>
            submit(event, "link_confirmed_satellite_purchase", (data) => ({ p_transaction_id: field(data, "trade") }))}>
            <label>Purchase already in Stocker<select required name="trade" className="block w-full rounded border border-slate-700 bg-slate-950 p-2 text-sm">
              <option value="">Select a confirmed purchase</option>
              {satelliteBuys.map((entry) => <option key={entry.id} value={entry.id}>{entry.symbol} · {formatCurrency(entry.total_amount)} · {entry.executed_at.slice(0, 10)}</option>)}
            </select></label>
            <Button type="submit" className="self-end" disabled={busy}>Apply pending budget to purchase</Button>
          </form>}
        </details>

        <details className="space-y-3">
          <summary className="cursor-pointer text-sm font-medium">Confirm contribution and reserve funding</summary>
          <form className="grid gap-2 sm:grid-cols-2" onSubmit={(event) => submit(event, "confirm_satellite_cash_source", (data) => ({
            p_broker_reference: field(data, "reference"), p_settled_date: field(data, "date"),
            p_amount: field(data, "amount"), p_scheduled: field(data, "scheduled") || "0", p_dip: field(data, "dip") || "0",
          }))}>
            <label>Settled brokerage transfer reference<Input name="reference" required minLength={3} maxLength={120} /></label>
            <label>Settlement date<Input name="date" type="date" defaultValue={today} max={today} required /></label>
            <label>Transfer amount<Input name="amount" type="number" min="0.01" step="0.01" required /></label>
            <label>For future scheduled contributions<Input name="scheduled" type="number" min="0" step="0.01" defaultValue="0" /></label>
            <label>For additional dips<Input name="dip" type="number" min="0" step="0.01" defaultValue="0" /></label>
            <Button type="submit" className="self-end" disabled={busy}>Confirm settled transfer</Button>
          </form>
          {sources.length > 0 && <form className="grid gap-2 sm:grid-cols-2" onSubmit={(event) => submit(event, "confirm_satellite_cycle", (data) => ({
            p_cycle_month: field(data, "month") + "-01", p_source_id: field(data, "source"),
            p_contribution: field(data, "amount"), p_from_scheduled: data.has("scheduled"),
          }))}>
            <label>Investment cycle<Input name="month" type="month" defaultValue={today.slice(0, 7)} required /></label>
            <label>Funding transfer<select required name="source" className="block w-full rounded border border-slate-700 bg-slate-950 p-2 text-sm">
              <option value="">Select a confirmed transfer</option>
              {sources.map((entry) => <option key={entry.id} value={entry.id}>{entry.external_ref?.slice(12)} · {formatCurrency(entry.total_amount)}</option>)}
            </select></label>
            <label>Contribution amount<Input name="amount" type="number" min="0.01" step="0.01" required /></label>
            <label className="self-center"><input type="checkbox" name="scheduled" /> Fund from the scheduled reserve</label>
            <Button type="submit" disabled={busy}>Confirm investment cycle</Button>
          </form>}
        </details>

        {review && review.cycles.length > 0 && <details className="space-y-3">
          <summary className="cursor-pointer text-sm font-medium">Reduce an unused allocation</summary>
          <form className="grid gap-2 sm:grid-cols-2" onSubmit={(event) => submit(event, "reduce_satellite_budget", (data) => ({
            p_cycle: field(data, "cycle"), p_amount: field(data, "amount"), p_reference: field(data, "reference"),
            p_reason: field(data, "reason"),
          }))}>
            <label>Investment cycle<select required name="cycle" className="block w-full rounded border border-slate-700 bg-slate-950 p-2 text-sm">
              {review.cycles.map((cycle) => <option key={cycle.id} value={cycle.id}>{cycle.cycle_month.slice(0, 7)}</option>)}
            </select></label>
            <label>Reduction amount<Input name="amount" type="number" min="0.01" step="0.01" required /></label>
            <label>Correction reference<Input name="reference" minLength={3} maxLength={120} required /></label>
            <label>Reason<Input name="reason" minLength={3} maxLength={250} required /></label>
            <Button type="submit" disabled={busy}>Confirm reduction</Button>
          </form>
        </details>}

        <details className="space-y-3">
          <summary className="cursor-pointer text-sm font-medium">Verify cash and record reserve ETF activity</summary>
          <p className="text-sm text-slate-400">Preferred location for new reserve purchases is {review?.reserve_fallback === "CASH" ? "brokerage cash" : (review?.reserve_fallback ?? "brokerage cash")}. Enter settled cash only, excluding margin and ETF holdings.</p>
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => submit(event, "verify_satellite_settled_cash", (data) => ({
            p_amount: field(data, "cash"),
          }))}>
            <label>Settled brokerage cash<Input name="cash" type="number" step="0.01" min="0" required /></label>
            <Button type="submit" disabled={busy}>Verify settled cash</Button>
          </form>
          {reserveBuys.length > 0 && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) =>
            submit(event, "confirm_satellite_reserve_parking", (data) => ({ p_transaction_id: field(data, "buy"), p_amount: field(data, "amount"), p_category: field(data, "category") }))}>
            <label>Reserve purchase<select required name="buy" className="block rounded border border-slate-700 bg-slate-950 p-2 text-sm">
              <option value="">Choose a confirmed purchase</option>
              {reserveBuys.map((entry) => <option key={entry.id} value={entry.id}>{entry.symbol} · {formatCurrency(entry.total_amount)} · {entry.executed_at.slice(0, 10)}</option>)}
            </select></label>
            <label>Amount paid from this reserve<Input name="amount" type="number" min="0.01" step="0.01" required /></label>
            <label>Reserve that paid for shares<select required name="category" className="block rounded border border-slate-700 bg-slate-950 p-2 text-sm">
              <option value="pending">Pending satellites</option>
              <option value="scheduled">Scheduled contributions</option>
              <option value="dip">Additional dips</option>
            </select></label>
            <Button type="submit" disabled={busy}>Confirm reserve purchase</Button>
          </form>}
          {reserveBuys.length > 0 && reserveSales.length > 0 && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) =>
            submit(event, "confirm_satellite_reserve_settlement", (data) => ({
              p_buy: field(data, "buy"), p_sell: field(data, "sell"), p_settled_on: field(data, "date"),
            }))}>
            <label>Parked reserve purchase<select required name="buy" className="block rounded border border-slate-700 bg-slate-950 p-2 text-sm">
              <option value="">Choose the reserve purchase</option>
              {reserveBuys.map((entry) => <option key={entry.id} value={entry.id}>{entry.symbol} · {formatCurrency(entry.total_amount)} · {entry.executed_at.slice(0, 10)}</option>)}
            </select></label>
            <label>Confirmed reserve sale<select required name="sell" className="block rounded border border-slate-700 bg-slate-950 p-2 text-sm">
              <option value="">Choose a confirmed sale</option>
              {reserveSales.map((entry) => <option key={entry.id} value={entry.id}>{entry.symbol} · {formatCurrency(entry.total_amount)} · {entry.executed_at.slice(0, 10)}</option>)}
            </select></label>
            <label>Settlement date<Input name="date" type="date" defaultValue={today} max={today} required /></label>
            <Button type="submit" disabled={busy}>Confirm settled reserve sale</Button>
          </form>}
        </details>
      </CardContent>
    </Card>
  );
}
