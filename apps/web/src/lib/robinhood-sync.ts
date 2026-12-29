import type { PortfolioLot, SeasonalTop50Pick } from "@/lib/types";
import { computeTaxTimerDays } from "@/lib/utils";

export const CORE_ETF_SET = new Set(["VOO", "VXUS", "SCHD", "QQQM", "SPY", "VTI", "QQQ"]);

export interface ParsedRobinhoodRow {
  externalRef: string;
  activityDate: string; // YYYY-MM-DD
  symbol: string;
  action: "buy" | "sell" | "dividend";
  sleeve: "core" | "satellite";
  shares: number;
  price: number;
  amount: number;
  description: string;
  transCode: string;
}

export interface RobinhoodCsvParseResult {
  rows: ParsedRobinhoodRow[];
  skippedCount: number;
  errors: string[];
}

export interface TransactionRecord {
  id: string;
  symbol: string | null;
  action: "buy" | "sell" | "deposit" | "withdraw" | "dividend";
  shares: number | null;
  price: number | null;
  total_amount: number;
  executed_at: string;
  notes?: string | null;
}

export interface PersonalizedCoreOrder {
  symbol: string;
  name: string;
  role: string;
  fee: string;
  price: number;
  targetPctOfCore: number;
  currentValue: number;
  currentPctOfCore: number;
  baselineUsd: number;
  recommendedUsd: number;
  rebalanceNote: string | null;
}

export interface PersonalizedPlanSummary {
  hasHoldings: boolean;
  totalValue: number;
  totalCost: number;
  totalPnlUsd: number;
  totalPnlPct: number;
  coreValue: number;
  satValue: number;
  corePct: number;
  satPct: number;
  recommendedCoreUsd: number;
  recommendedSatUsd: number;
  coreOrders: PersonalizedCoreOrder[];
  overweightSymbols: { symbol: string; pct: number; marketValue: number }[];
  washSaleLocked: { symbol: string; clearDate: string }[];
  trailingStopAlerts: { symbol: string; pnlPct: number; marketValue: number }[];
  longTermReadyCount: number;
  heldBySymbol: Record<
    string,
    { shares: number; marketValue: number; costBasis: number; pnlPct: number; sleeve: "core" | "satellite" }
  >;
}

/** Parse a single RFC-4180 CSV line handling quoted commas and escaped quotes. */
function splitCsvLine(line: string): string[] {
  const cols: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function parseMoney(raw: string): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  const isNeg = trimmed.startsWith("(") && trimmed.endsWith(")");
  const cleaned = trimmed.replace(/[$,()+\s]/g, "");
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
}

function normalizeDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  // YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // MM/DD/YYYY or M/D/YYYY (Robinhood default)
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (mdy) {
    const m = mdy[1].padStart(2, "0");
    const d = mdy[2].padStart(2, "0");
    const y = mdy[3].length === 2 ? `20${mdy[3]}` : mdy[3];
    return `${y}-${m}-${d}`;
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

/**
 * Deterministic parser for official Robinhood Account Activity CSV exports.
 * Columns: Activity Date, Process Date, Settle Date, Instrument, Description, Trans Code, Quantity, Price, Amount
 * Zero credentials, zero scraping — 100% client-side parsing of user's own exported CSV.
 */
export function parseRobinhoodCsv(csvText: string): RobinhoodCsvParseResult {
  const lines = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return { rows: [], skippedCount: 0, errors: ["CSV file appears empty or missing header row."] };
  }

  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/^"|"$/g, ""));
  const idx = {
    date: header.findIndex((h) => h.includes("activity date") || h === "date"),
    instrument: header.findIndex((h) => h === "instrument" || h === "symbol" || h === "ticker"),
    description: header.findIndex((h) => h.includes("description")),
    transCode: header.findIndex((h) => h.includes("trans code") || h === "action" || h === "type"),
    quantity: header.findIndex((h) => h.includes("quantity") || h === "shares"),
    price: header.findIndex((h) => h === "price"),
    amount: header.findIndex((h) => h === "amount" || h.includes("total")),
  };

  if (idx.date === -1 || idx.instrument === -1 || idx.transCode === -1) {
    return {
      rows: [],
      skippedCount: 0,
      errors: [
        "Could not recognize Robinhood Activity CSV columns. Expected headers like: Activity Date, Instrument, Trans Code, Quantity, Price, Amount.",
      ],
    };
  }

  const rows: ParsedRobinhoodRow[] = [];
  const errors: string[] = [];
  let skippedCount = 0;

  // Track duplicate identical rows within the same CSV (e.g. 2 identical buys on same day)
  const seenRefs = new Map<string, number>();

  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    if (cols.length < 3) {
      skippedCount++;
      continue;
    }

    const rawDate = cols[idx.date] || "";
    const symbol = (cols[idx.instrument] || "").toUpperCase().replace(/[^A-Z0-9.-]/g, "");
    const transCode = (cols[idx.transCode] || "").trim().toUpperCase();
    const description = idx.description >= 0 ? cols[idx.description] || "" : "";

    const activityDate = normalizeDate(rawDate);
    if (!activityDate || !symbol) {
      skippedCount++;
      continue;
    }

    let action: "buy" | "sell" | "dividend" | null = null;
    if (transCode === "BUY" || transCode === "BTO" || transCode === "REINVEST") {
      action = "buy";
    } else if (transCode === "SELL" || transCode === "STC") {
      action = "sell";
    } else if (transCode === "CDIV" || transCode === "DIV" || transCode === "DIVIDEND") {
      action = "dividend";
    } else {
      // Skip ACH transfers, gold fees, interest, journals, etc.
      skippedCount++;
      continue;
    }

    const qty = Math.abs(parseMoney(idx.quantity >= 0 ? cols[idx.quantity] : "0"));
    const price = Math.abs(parseMoney(idx.price >= 0 ? cols[idx.price] : "0"));
    const rawAmount = parseMoney(idx.amount >= 0 ? cols[idx.amount] : "0");
    const amount = Math.abs(rawAmount) > 0 ? Math.abs(rawAmount) : Number((qty * price).toFixed(2));

    if ((action === "buy" || action === "sell") && (qty <= 0 || (price <= 0 && amount <= 0))) {
      errors.push(`Row ${i + 1} (${symbol}): missing quantity or price.`);
      continue;
    }

    const effectivePrice =
      price > 0 ? price : qty > 0 && amount > 0 ? Number((amount / qty).toFixed(4)) : 0;

    const baseRef = `rh:${activityDate}:${action}:${symbol}:${qty.toFixed(6)}:${effectivePrice.toFixed(4)}:${amount.toFixed(2)}`;
    const dupIdx = seenRefs.get(baseRef) ?? 0;
    seenRefs.set(baseRef, dupIdx + 1);
    const externalRef = dupIdx === 0 ? baseRef : `${baseRef}#${dupIdx}`;

    rows.push({
      externalRef,
      activityDate,
      symbol,
      action,
      sleeve: CORE_ETF_SET.has(symbol) ? "core" : "satellite",
      shares: Number(qty.toFixed(6)),
      price: Number(effectivePrice.toFixed(4)),
      amount: Number(amount.toFixed(2)),
      description,
      transCode,
    });
  }

  return { rows, skippedCount, errors };
}

/**
 * Deterministic Owner-Only Next-Month Personal Rebalance Calculator.
 * Uses real logged Robinhood holdings to:
 * 1) Steer next month's deposit toward 70% Core / 30% Satellite WITHOUT selling taxable shares.
 * 2) Route next month's Core dollars toward underweight Core ETFs (55% VOO / 25% VXUS / 20% SCHD).
 * 3) Detect >15% single-stock concentration, 30-day Wash-Sale locks, and -15% trailing stop reviews.
 */
export function computePersonalizedNextMonthPlan(params: {
  openLots: PortfolioLot[];
  recentTransactions: TransactionRecord[];
  livePrices: Record<string, number>;
  monthlyBudget: number;
  coreTargetPct?: number;
}): PersonalizedPlanSummary {
  const { openLots, recentTransactions, livePrices, monthlyBudget, coreTargetPct = 70 } = params;
  const safeBudget = Math.max(50, monthlyBudget);

  let coreValue = 0;
  let satValue = 0;
  let totalCost = 0;
  let longTermReadyCount = 0;

  const heldBySymbol: PersonalizedPlanSummary["heldBySymbol"] = {};

  for (const lot of openLots) {
    if (lot.status === "closed") continue;
    const sym = lot.symbol.toUpperCase();
    const live = livePrices[sym] ?? Number(lot.entry_price);
    const shares = Number(lot.shares);
    const cost = shares * Number(lot.entry_price);
    const val = shares * live;
    totalCost += cost;

    const sleeve: "core" | "satellite" =
      lot.sleeve === "core" || CORE_ETF_SET.has(sym) ? "core" : "satellite";
    if (sleeve === "core") coreValue += val;
    else satValue += val;

    if (computeTaxTimerDays(lot.purchase_date).isLongTerm) {
      longTermReadyCount++;
    }

    const cur = heldBySymbol[sym] ?? {
      shares: 0,
      marketValue: 0,
      costBasis: 0,
      pnlPct: 0,
      sleeve,
    };
    cur.shares += shares;
    cur.marketValue += val;
    cur.costBasis += cost;
    cur.pnlPct = cur.costBasis > 0 ? ((cur.marketValue - cur.costBasis) / cur.costBasis) * 100 : 0;
    heldBySymbol[sym] = cur;
  }

  const totalValue = coreValue + satValue;
  const hasHoldings = totalValue > 0;
  const corePct = hasHoldings ? (coreValue / totalValue) * 100 : coreTargetPct;
  const satPct = hasHoldings ? 100 - corePct : 100 - coreTargetPct;
  const totalPnlUsd = totalValue - totalCost;
  const totalPnlPct = totalCost > 0 ? (totalPnlUsd / totalCost) * 100 : 0;

  // Tax-free monthly steering toward 70/30 (clamped between 50% and 90% Core so both sleeves stay active)
  const baselineCoreUsd = Math.round((safeBudget * coreTargetPct) / 100);
  let recommendedCoreUsd = baselineCoreUsd;
  if (hasHoldings) {
    const projectedTotal = totalValue + safeBudget;
    const idealCoreAfter = projectedTotal * (coreTargetPct / 100);
    const rawCoreNeed = idealCoreAfter - coreValue;
    const minCore = Math.round(safeBudget * 0.5);
    const maxCore = Math.round(safeBudget * 0.9);
    recommendedCoreUsd = Math.round(Math.max(minCore, Math.min(maxCore, rawCoreNeed)));
  }
  const recommendedSatUsd = safeBudget - recommendedCoreUsd;

  // Balanced Boost 3-ETF Growth Global Core (50% VOO / 25% QQQM / 25% VXUS)
  const coreSpecs = [
    {
      symbol: "VOO",
      name: "Vanguard S&P 500 ETF",
      role: "500 top U.S. companies (35.0% of total)",
      fee: "0.03%",
      targetPctOfCore: 50,
    },
    {
      symbol: "QQQM",
      name: "Invesco Nasdaq-100 ETF",
      role: "Top 100 U.S. tech & innovation leaders (17.5% of total)",
      fee: "0.15%",
      targetPctOfCore: 25,
    },
    {
      symbol: "VXUS",
      name: "Vanguard Total International ETF",
      role: "8,500+ Europe, Japan, India & Emerging stocks (17.5%)",
      fee: "0.07%",
      targetPctOfCore: 25,
    },
  ];

  const trackedCoreSum = coreSpecs.reduce(
    (sum, s) => sum + (heldBySymbol[s.symbol]?.marketValue ?? 0),
    0
  );
  const projectedCoreTotal = trackedCoreSum + recommendedCoreUsd;

  const rawDeficits = coreSpecs.map((s) => {
    const curVal = heldBySymbol[s.symbol]?.marketValue ?? 0;
    const desired = projectedCoreTotal * (s.targetPctOfCore / 100);
    return Math.max(0, desired - curVal);
  });
  const totalDeficit = rawDeficits.reduce((a, b) => a + b, 0);

  let allocatedCore = 0;
  const coreOrders: PersonalizedCoreOrder[] = coreSpecs.map((s, i) => {
    const isLast = i === coreSpecs.length - 1;
    const curVal = heldBySymbol[s.symbol]?.marketValue ?? 0;
    const curPctOfCore = trackedCoreSum > 0 ? (curVal / trackedCoreSum) * 100 : s.targetPctOfCore;
    const baselineUsd = Math.round((baselineCoreUsd * s.targetPctOfCore) / 100);

    let recUsd = isLast
      ? Math.max(0, recommendedCoreUsd - allocatedCore)
      : Math.round((recommendedCoreUsd * s.targetPctOfCore) / 100);

    if (hasHoldings && trackedCoreSum > 0 && totalDeficit > 0) {
      recUsd = isLast
        ? Math.max(0, recommendedCoreUsd - allocatedCore)
        : Math.round((recommendedCoreUsd * rawDeficits[i]) / totalDeficit);
    }
    allocatedCore += recUsd;

    let rebalanceNote: string | null = null;
    if (hasHoldings && trackedCoreSum > 0) {
      const diffPct = curPctOfCore - s.targetPctOfCore;
      if (diffPct <= -3) {
        rebalanceNote = `Underweight (${curPctOfCore.toFixed(0)}% vs ${s.targetPctOfCore}%) → boosted buy`;
      } else if (diffPct >= 3) {
        rebalanceNote = `Overweight (${curPctOfCore.toFixed(0)}% vs ${s.targetPctOfCore}%) → trimmed buy`;
      } else {
        rebalanceNote = `On target (${curPctOfCore.toFixed(0)}% vs ${s.targetPctOfCore}%)`;
      }
    }

    return {
      ...s,
      price: livePrices[s.symbol] ?? 100,
      currentValue: curVal,
      currentPctOfCore: curPctOfCore,
      baselineUsd,
      recommendedUsd: recUsd,
      rebalanceNote,
    };
  });

  // Guardrails on held satellites: >15% overweight & -15% trailing-stop review
  const overweightSymbols: PersonalizedPlanSummary["overweightSymbols"] = [];
  const trailingStopAlerts: PersonalizedPlanSummary["trailingStopAlerts"] = [];

  if (hasHoldings) {
    for (const [sym, info] of Object.entries(heldBySymbol)) {
      if (info.sleeve !== "satellite") continue;
      const pct = (info.marketValue / totalValue) * 100;
      if (pct > 15 && totalValue >= 1500) {
        overweightSymbols.push({ symbol: sym, pct, marketValue: info.marketValue });
      }
      if (info.pnlPct <= -15) {
        trailingStopAlerts.push({ symbol: sym, pnlPct: info.pnlPct, marketValue: info.marketValue });
      }
    }
  }

  // 30-day Wash-Sale check from recent sell transactions
  const washSaleLocked: PersonalizedPlanSummary["washSaleLocked"] = [];
  const nowMs = Date.now();
  const seenWash = new Set<string>();
  for (const tx of recentTransactions) {
    if (tx.action !== "sell" || !tx.symbol) continue;
    const txMs = Date.parse(tx.executed_at);
    if (Number.isNaN(txMs)) continue;
    const daysSince = Math.floor((nowMs - txMs) / (1000 * 60 * 60 * 24));
    if (daysSince >= 0 && daysSince < 30 && !seenWash.has(tx.symbol.toUpperCase())) {
      seenWash.add(tx.symbol.toUpperCase());
      const clearMs = txMs + 31 * 24 * 60 * 60 * 1000;
      washSaleLocked.push({
        symbol: tx.symbol.toUpperCase(),
        clearDate: new Date(clearMs).toISOString().slice(0, 10),
      });
    }
  }

  return {
    hasHoldings,
    totalValue,
    totalCost,
    totalPnlUsd,
    totalPnlPct,
    coreValue,
    satValue,
    corePct,
    satPct,
    recommendedCoreUsd,
    recommendedSatUsd,
    coreOrders,
    overweightSymbols,
    washSaleLocked,
    trailingStopAlerts,
    longTermReadyCount,
    heldBySymbol,
  };
}

/** Map granular sector labels into macro correlation buckets so 3 satellites never double up on the same sector (e.g. AMD + TXN both in Semis). */
export function normalizeMacroSector(sector: string | null | undefined, symbol: string): string {
  const s = (sector || "").toLowerCase();
  if (s.includes("semi") || s.includes("ai") || s.includes("cloud") || s.includes("software") || s.includes("tech") || s.includes("network") || s.includes("digital")) {
    return "tech_semis";
  }
  if (s.includes("health") || s.includes("biotech") || s.includes("pharma")) {
    return "healthcare";
  }
  if (s.includes("payment") || s.includes("financial") || s.includes("bank") || s.includes("fintech")) {
    return "financials";
  }
  if (s.includes("travel") || s.includes("airline") || s.includes("hotel") || s.includes("mobility") || s.includes("dining")) {
    return "travel_leisure";
  }
  if (s.includes("retail") || s.includes("holiday") || s.includes("staples") || s.includes("apparel") || s.includes("consumer")) {
    return "consumer";
  }
  if (s.includes("energy") || s.includes("oil")) {
    return "energy";
  }
  if (s.includes("defense") || s.includes("industrial") || s.includes("aerospace")) {
    return "industrials_defense";
  }
  if (s.includes("precious") || s.includes("treasury") || s.includes("bond") || s.includes("gold") || s.includes("silver")) {
    return "crisis_hedge";
  }
  return s || symbol.toLowerCase();
}

/** Pick concentrated sector-diverse satellites with "Water the Flowers" winner pyramiding, overweight (>15%), wash-sale, and volatility guardrails. */
export function selectPersonalizedSatellites(params: {
  top50: SeasonalTop50Pick[];
  count: number;
  satelliteUsd: number;
  blockedSymbols: Set<string>;
  heldBySymbol?: PersonalizedPlanSummary["heldBySymbol"];
}) {
  const { top50, count, satelliteUsd, blockedSymbols, heldBySymbol } = params;
  const individuals = top50.filter((p) => !CORE_ETF_SET.has(p.symbol.toUpperCase()));
  // Automated Price-Action-First + Volatility Drawdown Guard + 13F Tie-Breaker (zero UI toggles needed)
  const compositeRank = (p: SeasonalTop50Pick) => {
    const base = Number(p.quality_momentum_score ?? p.all_year_score ?? 50);
    const worst90 = Number(p.stress_worst_90d_pct ?? -20);
    // Wall Street Risk Parity Penalty: penalize extreme -35%+ 90d crashers so calmer compounders win close ties
    const crashPenalty = worst90 < -35 ? (Math.abs(worst90) - 35) * 0.8 : 0;
    return base - crashPenalty;
  };
  const ranked = [...individuals].sort((a, b) => compositeRank(b) - compositeRank(a));

  const chosen: (SeasonalTop50Pick & { isWaterWinner: boolean })[] = [];
  const seenSectors = new Set<string>();
  const waitPicks: { symbol: string; reason: string }[] = [];

  // Water-the-Flowers (Winner Pyramiding): reserve Slot #1 for best open Satellite up >= +15% still in healthy uptrend
  if (heldBySymbol && count >= 1) {
    const openWinners = Object.entries(heldBySymbol)
      .filter(
        ([sym, info]) =>
          info.sleeve === "satellite" &&
          info.pnlPct >= 15 &&
          !blockedSymbols.has(sym.toUpperCase())
      )
      .sort((a, b) => b[1].pnlPct - a[1].pnlPct);

    for (const [sym] of openWinners) {
      const match = ranked.find((r) => r.symbol.toUpperCase() === sym.toUpperCase());
      if (!match) continue;
      const rsi = match.rsi_14 ?? 50;
      const mom = match.momentum_12_1_pct ?? 0;
      if (rsi <= 68 && mom > 0) {
        chosen.push({ ...match, isWaterWinner: true });
        seenSectors.add(normalizeMacroSector(match.sector, sym));
        break;
      }
    }
  }

  for (const p of ranked) {
    if (chosen.length >= count) break;
    const sym = p.symbol.toUpperCase();
    if (chosen.some((c) => c.symbol.toUpperCase() === sym)) continue;
    const rsi = p.rsi_14 ?? 50;
    const mom = p.momentum_12_1_pct ?? 0;
    const macroSector = normalizeMacroSector(p.sector, sym);

    if (blockedSymbols.has(sym)) {
      waitPicks.push({
        symbol: sym,
        reason: "Skipped automatically (>15% overweight or 30-day wash-sale lock)",
      });
      continue;
    }

    if (rsi > 68) {
      if (waitPicks.length < 2) {
        waitPicks.push({ symbol: sym, reason: `RSI ${rsi.toFixed(0)} (overheated — wait under 65)` });
      }
      continue;
    }
    if (mom < 0) {
      if ((p.superinvestor_count ?? 0) >= 2 && waitPicks.length < 4) {
        waitPicks.push({
          symbol: sym,
          reason: `${p.superinvestor_count}/6 Legends, 12–1 Mom ${mom.toFixed(1)}% (wait for uptrend flip)`,
        });
      }
      continue;
    }
    if (seenSectors.has(macroSector)) continue;

    chosen.push({ ...p, isWaterWinner: false });
    seenSectors.add(macroSector);
  }

  for (const sym of ["GOOGL", "NVDA"]) {
    const match = ranked.find((r) => r.symbol === sym);
    if (match && !chosen.some((c) => c.symbol === sym) && !waitPicks.some((w) => w.symbol === sym)) {
      waitPicks.push({
        symbol: sym,
        reason:
          sym === "GOOGL"
            ? `${match.superinvestor_count ?? 4}/6 Legends, 12–1 Mom ${(match.momentum_12_1_pct ?? 0).toFixed(1)}% (wait for momentum flip)`
            : `12–1 Mom ${(match.momentum_12_1_pct ?? 0).toFixed(1)}% (wait for trend recovery)`,
      });
    }
  }

  const perStock = chosen.length > 0 ? Math.round(satelliteUsd / chosen.length) : 0;
  return {
    satelliteOrders: chosen.map((p, idx) => ({
      ...p,
      usd: idx === chosen.length - 1 ? Math.max(0, satelliteUsd - perStock * idx) : perStock,
    })),
    waitPicks: waitPicks.slice(0, 4),
  };
}

export interface SystemicMarketRegime {
  regime: "bull" | "correction" | "systemic_crash";
  label: string;
  spyPrice: number;
  spyMa200: number | null;
  spyHigh52w: number | null;
  drawdownPct: number;
  belowMa200: boolean;
  actionSummary: string;
}

/** Deterministic Price-Action Systemic Crash Detector (2008 Housing / 2020 COVID / 2022 Rate Crash). */
export function computeSystemicMarketRegime(params: {
  spyPrice: number;
  spyMa200: number | null;
  spyHigh52w: number | null;
}): SystemicMarketRegime {
  const { spyPrice, spyMa200, spyHigh52w } = params;
  const ddPct =
    spyPrice > 0 && spyHigh52w && spyHigh52w > 0
      ? Number((((spyPrice - spyHigh52w) / spyHigh52w) * 100).toFixed(1))
      : 0;
  const belowMa200 = Boolean(spyPrice > 0 && spyMa200 && spyMa200 > 0 && spyPrice < spyMa200);

  if (ddPct <= -20) {
    return {
      regime: "systemic_crash",
      label: "SYSTEMIC CRASH / 2008-COVID ZONE",
      spyPrice,
      spyMa200,
      spyHigh52w,
      drawdownPct: ddPct,
      belowMa200,
      actionSummary:
        "Contrarian Wealth Zone: SPY is down ≥20% from 52W highs. NEVER panic-sell Core ETFs — keep monthly Core buys running AND deploy saved SGOV T-Bills back into VOO/quality stocks in 3 staged tranches (-20%, -30%, -40% or when SPY reclaims 50-MA).",
    };
  }

  if (belowMa200 || ddPct <= -10) {
    return {
      regime: "correction",
      label: "CORRECTION / EARLY WARNING",
      spyPrice,
      spyMa200,
      spyHigh52w,
      drawdownPct: ddPct,
      belowMa200,
      actionSummary:
        "Price Action Caught It First: SPY broke below its 200-day MA or -10% drawdown. Keep auto-buying Core ETFs cheap, PAUSE new Satellite buys, park 30% Satellite cash in SGOV T-Bills, and hold quality compounders unless a fundamental URGENT RISK breaks.",
    };
  }

  return {
    regime: "bull",
    label: "BULL REGIME (NORMAL 70/30 PLAN)",
    spyPrice,
    spyMa200,
    spyHigh52w,
    drawdownPct: ddPct,
    belowMa200,
    actionSummary:
      "Healthy Trend: SPY is above its 200-day MA and within 10% of 52W highs. Run your full 70% Diversified Core + 30% Top Filtered Satellites plan.",
  };
}

export const CRISIS_HEDGE_SYMBOLS = ["GLD", "SLV", "ITA", "LMT", "TLT", "IEF", "SGOV"] as const;

export interface MacroHedgeRow {
  symbol: string;
  companyName: string;
  sector: string;
  price: number;
  mom121: number;
  rsi14: number;
  status: "BUY / HEDGE ZONE" | "OVERHEATED — WAIT" | "CASH BUNKER" | "LAGGING — SKIP";
}

export interface MacroRotationSignal {
  hasActiveUrgentAlert: boolean;
  alertHeadline: string | null;
  alertSymbol: string | null;
  alertSeverity: number | null;
  actionTitle: string;
  actionDetail: string;
  topHedge: MacroHedgeRow | null;
  hedges: MacroHedgeRow[];
}

/** Deterministic Macro & Crisis Rotation Signal (Gold, Silver, U.S. Treasuries, Defense). */
export function computeLiveMacroHedgeSignal(
  top50: SeasonalTop50Pick[],
  recentUrgentAlerts: { symbol: string; headline: string; severity_score: number; published_at: string }[]
): MacroRotationSignal {
  const hedgeSet = new Set<string>(CRISIS_HEDGE_SYMBOLS);
  const rawHedges = top50.filter(
    (p) => hedgeSet.has(p.symbol.toUpperCase()) || p.season_bucket === "crisis_hedge"
  );

  const hedges: MacroHedgeRow[] = rawHedges
    .map((p) => {
      const sym = p.symbol.toUpperCase();
      const mom = Number(p.momentum_12_1_pct ?? 0);
      const rsi = Number(p.rsi_14 ?? 50);
      let status: MacroHedgeRow["status"] = "LAGGING — SKIP";
      if (sym === "SGOV") {
        status = "CASH BUNKER";
      } else if (rsi > 70) {
        status = "OVERHEATED — WAIT";
      } else if (mom >= 8) {
        status = "BUY / HEDGE ZONE";
      }
      return {
        symbol: sym,
        companyName: p.company_name,
        sector: p.sector,
        price: Number(p.last_price ?? 0),
        mom121: mom,
        rsi14: rsi,
        status,
      };
    })
    .sort((a, b) => {
      const score = (h: MacroHedgeRow) => {
        const pen = Math.max(0, (h.rsi14 - 70) * 3);
        const floor = h.symbol === "SGOV" ? 12 : 0;
        return Math.max(floor, h.mom121) - pen;
      };
      return score(b) - score(a);
    });

  const topHedge = hedges[0] ?? null;
  const latestAlert = recentUrgentAlerts[0] ?? null;
  const hasActiveUrgentAlert = Boolean(latestAlert && latestAlert.severity_score >= 7);

  const topLabel = topHedge
    ? `${topHedge.symbol} (12–1 Mom ${topHedge.mom121 >= 0 ? "+" : ""}${topHedge.mom121.toFixed(1)}%, RSI ${topHedge.rsi14.toFixed(0)})`
    : "SGOV (0–3M T-Bills)";

  if (hasActiveUrgentAlert && latestAlert) {
    const isBroad = CORE_ETF_SET.has(latestAlert.symbol.toUpperCase());
    if (isBroad) {
      return {
        hasActiveUrgentAlert: true,
        alertHeadline: latestAlert.headline,
        alertSymbol: latestAlert.symbol.toUpperCase(),
        alertSeverity: latestAlert.severity_score,
        actionTitle: `HOLD CORE ${latestAlert.symbol.toUpperCase()} · HEDGE NEW CASH IN ${topHedge?.symbol || "SGOV"}`,
        actionDetail: `Active ${latestAlert.severity_score}/10 macro risk alert. Do NOT panic-sell long-term Core ETFs (historically recover after geopolitical shocks & selling triggers taxes). Route defensive cash or trim overheated satellites into ${topLabel} or SGOV T-Bills while volatility settles.`,
        topHedge,
        hedges,
      };
    }
    return {
      hasActiveUrgentAlert: true,
      alertHeadline: latestAlert.headline,
      alertSymbol: latestAlert.symbol.toUpperCase(),
      alertSeverity: latestAlert.severity_score,
      actionTitle: `REVIEW / TIGHTEN STOP (-15%) ON ${latestAlert.symbol.toUpperCase()} · HEDGE ${topHedge?.symbol || "SGOV"}`,
      actionDetail: `Active ${latestAlert.severity_score}/10 risk on ${latestAlert.symbol.toUpperCase()}. Avoid adding new shares until thesis is verified; if rotating out, data favors ${topLabel} or Core ETFs.`,
      topHedge,
      hedges,
    };
  }

  return {
    hasActiveUrgentAlert: false,
    alertHeadline: null,
    alertSymbol: null,
    alertSeverity: null,
    actionTitle: `NORMAL REGIME · KEEP 70/30 PLAN (TOP HEDGE: ${topHedge?.symbol || "GLD"})`,
    actionDetail: `No urgent macro shock in the last 48h. Stick to your monthly Core + Satellite plan; if you want built-in war/inflation insurance, keep 5–10% in ${topLabel} or SGOV T-Bills.`,
    topHedge,
    hedges,
  };
}
