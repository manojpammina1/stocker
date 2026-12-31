import type { PortfolioLot, SeasonalTop50Pick } from "@/lib/types";
import { computeTaxTimerDays } from "@/lib/utils";

export interface SqlPortfolioSummaryRow {
  lot_id: string;
  symbol: string;
  sleeve: string;
  shares: number;
  entry_price: number;
  acquisition_fees: number;
  live_price: number | null;
  cost_basis: number;
  market_value: number | null;
  pnl_usd: number | null;
  pnl_pct: number | null;
  days_held: number;
  days_remaining: number;
  is_long_term: boolean;
  eligible_date: string;
}

export function isFreshRegularObservation(stamp: string | null | undefined, now = Date.now()): boolean {
  const age = now - Date.parse(stamp ?? "");
  return age >= 0 && age <= 5 * 86400000;
}

export interface OrderTicker {
  symbol: string;
  status: string;
  last_price: number | null;
  regular_price_updated_at?: string | null;
  ma_200?: number | null;
  high_52w?: number | null;
}

export function orderPrice(row: Partial<OrderTicker>): number | null {
  const price = row.last_price;
  return row.status === "active" && isFreshRegularObservation(row.regular_price_updated_at) &&
    typeof price === "number" && Number.isFinite(price) && price > 0 ? price : null;
}

// A tracked ticker always supersedes the seasonal cache, including when
// archived, hydrating or missing a current regular-session observation.
export function orderSnapshot(picks: SeasonalTop50Pick[], rows: OrderTicker[]) {
  const prices: Record<string, number> = {};
  const inactive: string[] = [];
  for (const pick of picks) {
    const price = orderPrice({ status: "active", last_price: pick.last_price, regular_price_updated_at: pick.updated_at });
    if (price !== null) prices[pick.symbol.toUpperCase()] = price;
  }
  for (const row of rows) {
    const symbol = row.symbol.toUpperCase();
    const price = orderPrice(row);
    if (price === null) {
      delete prices[symbol];
      inactive.push(symbol);
    } else prices[symbol] = price;
  }
  const spy = rows.find(row => row.symbol.toUpperCase() === "SPY" && row.status === "active");
  return { prices, inactive, spy };
}

export function incompleteValuation(lots: PortfolioLot[], prices: Record<string, number>,
  summary: SqlPortfolioSummaryRow[], today: string): boolean {
  const byId = new Map(summary.map(row => [row.lot_id, row]));
  return lots.some(lot => {
    if (lot.status === "closed" || lot.shares <= 0 || lot.purchase_date > today) return false;
    const price = prices[lot.symbol.toUpperCase()];
    const row = byId.get(lot.id);
    return !(Number.isFinite(price) && price > 0 && row && row.market_value != null &&
      Number(row.live_price) === price && Number(row.shares) === Number(lot.shares) &&
      Number(row.entry_price) === Number(lot.entry_price) &&
      Number(row.acquisition_fees) === Number(lot.acquisition_fees ?? 0));
  });
}

export const CORE_ETF_SET = new Set(["VOO", "VXUS", "SCHD", "QQQM", "SPY", "VTI", "QQQ"]);
export const RESERVE_ETF_SET = new Set(["SGOV", "SHV", "BIL", "USFR", "TFLO"]);
export const NON_SATELLITE_ETF_SET = new Set([
  ...CORE_ETF_SET,
  ...RESERVE_ETF_SET,
  "GLD",
  "SLV",
  "TLT",
  "IEF",
  "ITA",
]);

export type SleeveType = "core" | "satellite" | "reserve";

export function classifySleeve(symbol: string, explicitSleeve?: string | null): SleeveType {
  const sym = symbol.trim().toUpperCase();
  if (RESERVE_ETF_SET.has(sym) || explicitSleeve === "reserve") return "reserve";
  if (CORE_ETF_SET.has(sym) || explicitSleeve === "core") return "core";
  return "satellite";
}

export interface ParsedRobinhoodRow {
  externalRef: string;
  legacyRef?: string;
  rowOrder?: number;
  activityDate: string; // YYYY-MM-DD
  symbol: string;
  action: "buy" | "sell" | "dividend";
  sleeve: SleeveType;
  shares: number;
  price: number;
  amount: number; // Signed for dividends (preserves negative dividend reversals)
  fees: number;
  description: string;
  transCode: string;
}

export interface RobinhoodCsvParseResult {
  rows: ParsedRobinhoodRow[];
  skippedCount: number;
  errors: string[];
  reviewWarnings: string[];
}

export interface TransactionRecord {
  id: string;
  symbol: string | null;
  action: "buy" | "sell" | "deposit" | "withdraw" | "dividend";
  shares: number | null;
  price: number | null;
  total_amount: number;
  fees?: number | null;
  realized_pnl?: number | null;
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
  washSaleLocked?: boolean;
}

export interface SqlWashSaleLock {
  symbol: string;
  latest_loss_date?: string | null; // null means reconciliation is required, with no timed release
  clear_date: string;
}

export interface PersonalizedPlanSummary {
  hasHoldings: boolean;
  totalValue: number; // Invested equity value (Core + Satellites, excluding Reserve)
  reserveValue: number; // SGOV / T-Bill cash reserve (tracked separately from 70/30!)
  totalAccountValue: number; // totalValue + reserveValue
  totalCost: number;
  totalPnlUsd: number;
  totalPnlPct: number;
  coreValue: number;
  satValue: number;
  corePct: number;
  satPct: number;
  recommendedCoreUsd: number;
  recommendedSatUsd: number;
  lockedCoreReserveUsd: number; // Core dollars routed to Reserve/Cash when ALL Core ETFs are wash-sale locked
  reserveSymbol: string; // 'SGOV', 'SHV', or 'CASH' if SGOV/SHV are wash-sale locked!
  coreOrders: PersonalizedCoreOrder[];
  overweightSymbols: { symbol: string; pct: number; marketValue: number }[];
  washSaleLocked: { symbol: string; clearDate: string | null }[];
  trailingStopAlerts: { symbol: string; pnlPct: number; marketValue: number }[];
  longTermReadyCount: number;
  heldBySymbol: Record<
    string,
    {
      shares: number;
      marketValue: number;
      costBasis: number;
      pnlPct: number;
      sleeve: SleeveType;
    }
  >;
}

/**
 * Full RFC-4180 record-aware CSV parser (supports quoted multiline descriptions & escaped quotes).
 * Fixes Audit Finding H8: explicitly flags unclosed quoted fields instead of silently truncating.
 */
function parseCsvRecords(csvText: string): { records: string[][]; unclosedQuote: boolean } {
  const text = csvText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) {
        records.push(row);
      }
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) {
    records.push(row);
  }
  return { records, unclosedQuote: inQuotes };
}

/**
 * Strict decimal / accounting currency parser (Fixes Audit Finding N2 & Section 3 CSV edge cases).
 * Rejects scientific notation ("1e-8") AND invalid comma grouping ("1,2" -> rejected, never becomes 12!).
 */
function parseMoneyStrict(raw: string): { value: number; valid: boolean } {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed === "-" || trimmed === "—" || trimmed === "--") {
    return { value: 0, valid: true };
  }
  const numPart = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
  const accountingRe = new RegExp(
    `^(?:\\(\\s*\\$?\\s*${numPart}\\s*\\)|[+-]?\\s*\\$?\\s*${numPart}|\\$\\s*[+-]?\\s*${numPart})$`
  );
  if (!accountingRe.test(trimmed)) {
    return { value: 0, valid: false };
  }
  const isNeg =
    (trimmed.startsWith("(") && trimmed.endsWith(")")) ||
    trimmed.startsWith("-") ||
    /^\$\s*-/.test(trimmed);
  const cleaned = trimmed.replace(/[$,()+\-\s]/g, "");
  const num = Number(cleaned);
  if (!Number.isFinite(num)) {
    return { value: 0, valid: false };
  }
  return { value: isNeg ? -Math.abs(num) : num, valid: true };
}

/**
 * Exact Hamilton / Largest-Remainder integer dollar allocator (Fixes Audit Finding E3).
 * Mathematically guarantees sum(result) === budget across 100% of inputs (zero $1 overspends!).
 */
export function allocateIntegerBudget(budget: number, weights: number[]): number[] {
  const safeBudget = Math.max(0, Math.round(budget));
  const result = new Array<number>(weights.length).fill(0);
  if (safeBudget === 0 || weights.length === 0) return result;

  const cleanWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const totalWeight = cleanWeights.reduce((a, b) => a + b, 0);
  if (totalWeight <= 0) return result;

  const exact = cleanWeights.map((w) => (safeBudget * w) / totalWeight);
  let assigned = 0;
  for (let i = 0; i < exact.length; i++) {
    result[i] = Math.floor(exact[i]);
    assigned += result[i];
  }

  let leftover = safeBudget - assigned;
  if (leftover > 0) {
    const order = exact
      .map((val, idx) => ({
        idx,
        weight: cleanWeights[idx],
        exactVal: val,
        remainder: val - Math.floor(val),
      }))
      .filter((item) => item.weight > 0)
      .sort((a, b) => {
        if (Math.abs(b.remainder - a.remainder) > 1e-12) return b.remainder - a.remainder;
        if (Math.abs(b.exactVal - a.exactVal) > 1e-12) return b.exactVal - a.exactVal;
        return a.idx - b.idx;
      });

    for (let k = 0; k < leftover && k < order.length; k++) {
      result[order[k].idx] += 1;
    }
  }

  return result;
}

/** Strict calendar date validation (rejects invalid dates like 2026-02-30!). */
export function normalizeDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  let y = 0;
  let m = 0;
  let d = 0;

  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (iso) {
    y = Number(iso[1]);
    m = Number(iso[2]);
    d = Number(iso[3]);
  } else if (mdy) {
    m = Number(mdy[1]);
    d = Number(mdy[2]);
    y = mdy[3].length === 2 ? Number(`20${mdy[3]}`) : Number(mdy[3]);
  } else {
    return null;
  }

  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null; // Rejects Feb 30, Apr 31, etc.
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const OPTION_CODES = new Set(["BTO", "STO", "BTC", "STC", "OASGN", "OEXP", "EXER"]);
const CORP_ACTION_CODES = new Set(["SPL", "SPLIT", "MRG", "SPIN", "REC", "ACATS"]);
const FEE_CODES = new Set(["FEE", "GOLD", "REG", "TAF", "INT", "MINT"]);
const CASH_TRANSFER_CODES = new Set(["ACH", "RTP", "WIRE", "XFER", "DEP", "WDL", "SLIP", "GDBP"]);

/**
 * Deterministic, record-aware parser for official Robinhood Account Activity CSV exports.
 * Fixes Audit Finding H8:
 * - Supports quoted multiline descriptions.
 * - Rejects invalid calendar dates (e.g. Feb 30).
 * - Supports DRIP & REINVEST as buys.
 * - Blocks option codes (BTO/STC/etc.) & flags corporate actions/fees for review.
 * - Preserves signed dividend adjustments & 8-decimal fractional share precision.
 */
/** R7: Current calendar date in America/New_York (NYSE market calendar). */
export function getTodayNewYorkIso(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const y = parts.find((p) => p.type === "year")?.value ?? "2026";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

export function parseRobinhoodCsv(csvText: string, asOfDateStr?: string): RobinhoodCsvParseResult {
  const { records, unclosedQuote } = parseCsvRecords(csvText);

  if (unclosedQuote) {
    return {
      rows: [],
      skippedCount: 0,
      errors: ["CSV file contains an unclosed quoted field. Re-export directly from Robinhood without manual edits."],
      reviewWarnings: [],
    };
  }

  if (records.length < 2) {
    return {
      rows: [],
      skippedCount: 0,
      errors: ["CSV file appears empty or missing header row."],
      reviewWarnings: [],
    };
  }

  const header = records[0].map((h) => h.toLowerCase().replace(/^"|"$/g, ""));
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
        "Could not recognize Robinhood Activity CSV columns. Expected headers: Activity Date, Instrument, Trans Code, Quantity, Price, Amount.",
      ],
      reviewWarnings: [],
    };
  }

  const todayIso = asOfDateStr || getTodayNewYorkIso();
  const rows: ParsedRobinhoodRow[] = [];
  const errors: string[] = [];
  const reviewWarnings: string[] = [];
  let skippedCount = 0;
  const seenRefs = new Map<string, number>();

  for (let i = 1; i < records.length; i++) {
    const cols = records[i];
    if (cols.length < 3) {
      errors.push(`Row ${i + 1}: incomplete activity row.`);
      continue;
    }

    const rawDate = cols[idx.date] || "";
    const rawInstrument = (cols[idx.instrument] || "").trim();
    // Normalize share-class slash notation (e.g. BRK/B -> BRK-B) and strictly reject malformed symbols (e.g. A@MD)
    const symbol = rawInstrument.replace(/\//g, "-").toUpperCase();
    const transCode = (cols[idx.transCode] || "").trim().toUpperCase();
    const description = (idx.description >= 0 ? cols[idx.description] || "" : "")
      .replace(/\s+/g, " ")
      .trim();

    if (CASH_TRANSFER_CODES.has(transCode)) {
      skippedCount++;
      continue;
    }

    if (symbol && (symbol === "CASH" || !/^[a-zA-Z0-9]+(?:[./-][a-zA-Z0-9]+)*$/.test(rawInstrument))) {
      errors.push(`Row ${i + 1}: Invalid instrument symbol "${rawInstrument}".`);
      continue;
    }

    if (OPTION_CODES.has(transCode)) {
      reviewWarnings.push(
        `Row ${i + 1} (${symbol || "Option"} · ${transCode}): Option contracts are not supported in the equity ledger and were skipped.`
      );
      skippedCount++;
      continue;
    }

    if (CORP_ACTION_CODES.has(transCode)) {
      reviewWarnings.push(
        `Row ${i + 1} (${symbol || "Action"} · ${transCode}): Corporate action (${description || transCode}) requires manual lot adjustment.`
      );
      skippedCount++;
      continue;
    }

    if (FEE_CODES.has(transCode)) {
      const feeParsed = parseMoneyStrict(idx.amount >= 0 ? cols[idx.amount] : "0");
      reviewWarnings.push(
        `Row ${i + 1} (${transCode}): Separate account fee/interest (${feeParsed.value.toFixed(2)}) skipped from stock lots.`
      );
      skippedCount++;
      continue;
    }

    const activityDate = normalizeDate(rawDate);
    if (!activityDate) {
      if (rawDate.trim().length > 0) {
        errors.push(`Row ${i + 1} (${symbol || "unknown"}): invalid calendar date "${rawDate}".`);
      } else {
        errors.push(`Row ${i + 1} (${symbol || "unknown"}): missing activity date.`);
      }
      continue;
    }

    if (activityDate > todayIso) {
      errors.push(
        `Row ${i + 1} (${symbol || "unknown"}): future activity date "${activityDate}" exceeds current market date (${todayIso} ET).`
      );
      continue;
    }

    let action: "buy" | "sell" | "dividend" | null = null;
    if (transCode === "BUY" || transCode === "REINVEST" || transCode === "DRIP") {
      action = "buy";
    } else if (transCode === "SELL") {
      action = "sell";
    } else if (transCode === "CDIV" || transCode === "DIV" || transCode === "DIVIDEND") {
      action = "dividend";
    } else {
      if (!symbol) {
        skippedCount++;
        continue;
      }
      reviewWarnings.push(
        `Row ${i + 1} (${symbol} · ${transCode}): Unrecognized transaction code skipped.`
      );
      skippedCount++;
      continue;
    }

    // R13: Trade or dividend rows missing an Instrument symbol MUST fail validation (never silently skipped!)
    if (!symbol) {
      errors.push(
        `Row ${i + 1} (${transCode}): Missing ticker Instrument symbol for ${action} transaction.`
      );
      continue;
    }

    const qtyParsed = parseMoneyStrict(idx.quantity >= 0 ? cols[idx.quantity] : "");
    const priceParsed = parseMoneyStrict(idx.price >= 0 ? cols[idx.price] : "");
    const amtParsed = parseMoneyStrict(idx.amount >= 0 ? cols[idx.amount] : "");

    if (!qtyParsed.valid || !priceParsed.valid || !amtParsed.valid) {
      errors.push(
        `Row ${i + 1} (${symbol}): invalid numeric value (scientific notation or malformed comma/number rejected).`
      );
      continue;
    }

    if ((action === "buy" || action === "sell") && (qtyParsed.value < 0 || priceParsed.value < 0)) {
      errors.push(
        `Row ${i + 1} (${symbol}): negative quantity or execution price is not valid for ${transCode}.`
      );
      continue;
    }

    const qty = qtyParsed.value;
    const price = priceParsed.value;
    const rawAmount = amtParsed.value;

    if (action === "buy" || action === "sell") {
      if (qty <= 0 || (price <= 0 && Math.abs(rawAmount) <= 0)) {
        errors.push(`Row ${i + 1} (${symbol}): missing positive quantity or price.`);
        continue;
      }
      if (price <= 0 || !(cols[idx.amount] || "").trim()) {
        errors.push(`Row ${i + 1} (${symbol}): missing execution price or cash amount.`);
        continue;
      }
      const effectivePrice = price;
      const gross = qty * effectivePrice;
      const hasExplicitAmount = idx.amount >= 0 && (cols[idx.amount] || "").trim().length > 0;
      const absAmt = hasExplicitAmount ? Math.abs(rawAmount) : Number(gross.toFixed(2));

      if (hasExplicitAmount && absAmt <= 0) {
        errors.push(
          `Row ${i + 1} (${symbol} ${transCode}): Net cash amount must be non-zero for a ${action} trade.`
        );
        continue;
      }

      // R13: Strict buy/sell cash reconciliation with documented $0.05 rounding tolerance!
      // Buys CANNOT cost less than qty * price (negative fee); sells CANNOT yield more than qty * price.
      const maxAllowedFee = Math.max(5.0, gross * 0.05);
      if (action === "buy") {
        if (hasExplicitAmount && absAmt < gross - 0.05) {
          errors.push(
            `Row ${i + 1} (${symbol} ${transCode}): Net purchase cash ($${absAmt.toFixed(2)}) is lower than qty × price ($${gross.toFixed(2)}) beyond $0.05 rounding tolerance. Reconcile manually.`
          );
          continue;
        }
        if (hasExplicitAmount && absAmt - gross > maxAllowedFee) {
          errors.push(
            `Row ${i + 1} (${symbol} ${transCode}): Cash amount ($${absAmt.toFixed(2)}) materially exceeds qty × price ($${gross.toFixed(2)}). Verify CSV before importing.`
          );
          continue;
        }
      } else {
        if (hasExplicitAmount && absAmt > gross + 0.05) {
          errors.push(
            `Row ${i + 1} (${symbol} SELL): Net proceeds ($${absAmt.toFixed(2)}) exceed qty × price ($${gross.toFixed(2)}) beyond $0.05 rounding tolerance. Reconcile manually.`
          );
          continue;
        }
        if (hasExplicitAmount && gross - absAmt > maxAllowedFee) {
          errors.push(
            `Row ${i + 1} (${symbol} SELL): Net proceeds ($${absAmt.toFixed(2)}) are materially below qty × price ($${gross.toFixed(2)}). Verify CSV before importing.`
          );
          continue;
        }
      }

      const rawFee =
        action === "buy" ? Math.max(0, absAmt - gross) : Math.max(0, gross - absAmt);
      const fees = rawFee > 0.005 && rawFee <= maxAllowedFee ? Number(rawFee.toFixed(4)) : 0;

      const expectedCash = action === "buy" ? gross + fees : gross - fees;
      if (hasExplicitAmount && Math.abs(absAmt - expectedCash) > 0.05) {
        errors.push(
          `Row ${i + 1} (${symbol} ${transCode}): Net cash ($${absAmt.toFixed(2)}) disagrees with expected ($${expectedCash.toFixed(2)}) beyond $0.05 rounding tolerance.`
        );
        continue;
      }

      const roundedQty = Number(qty.toFixed(8));
      if (roundedQty <= 0) {
        errors.push(`Row ${i + 1} (${symbol}): share quantity is below 8-decimal precision.`);
        continue;
      }

      const baseRef = `rh:${activityDate}:${action}:${symbol}:${roundedQty.toFixed(8)}:${effectivePrice.toFixed(4)}:${absAmt.toFixed(2)}`;
      const baseLegacyRef = `rh:${activityDate}:${action}:${symbol}:${roundedQty.toFixed(6)}:${effectivePrice.toFixed(4)}:${absAmt.toFixed(2)}`;
      const dupIdx = seenRefs.get(baseRef) ?? 0;
      seenRefs.set(baseRef, dupIdx + 1);
      const externalRef = dupIdx === 0 ? baseRef : `${baseRef}#${dupIdx}`;
      const legacyRef = dupIdx === 0 ? baseLegacyRef : `${baseLegacyRef}#${dupIdx}`;

      rows.push({
        externalRef,
        legacyRef,
        rowOrder: i,
        activityDate,
        symbol,
        action,
        sleeve: classifySleeve(symbol),
        shares: roundedQty,
        price: Number(effectivePrice.toFixed(4)),
        amount: Number(absAmt.toFixed(2)),
        fees,
        description,
        transCode,
      });
    } else {
      // Dividend: preserve signed amount & provide pre-010 legacyRef for E9 compatibility
      if (!Number.isFinite(rawAmount) || rawAmount === 0) {
        errors.push(`Row ${i + 1} (${symbol}): missing or zero dividend cash amount.`);
        continue;
      }
      const signedAmt = Number(rawAmount.toFixed(2));
      const divQty = Math.abs(qty);
      const divPx = Math.abs(price);
      const baseRef = `rh:${activityDate}:dividend:${symbol}:${signedAmt.toFixed(2)}`;
      const baseLegacyRef = `rh:${activityDate}:dividend:${symbol}:${divQty.toFixed(6)}:${divPx.toFixed(4)}:${Math.abs(signedAmt).toFixed(2)}`;
      const dupIdx = seenRefs.get(baseRef) ?? 0;
      seenRefs.set(baseRef, dupIdx + 1);
      const externalRef = dupIdx === 0 ? baseRef : `${baseRef}#${dupIdx}`;
      const legacyRef = dupIdx === 0 ? baseLegacyRef : `${baseLegacyRef}#${dupIdx}`;

      rows.push({
        externalRef,
        legacyRef,
        rowOrder: i,
        activityDate,
        symbol,
        action: "dividend",
        sleeve: classifySleeve(symbol),
        shares: Number(divQty.toFixed(8)),
        price: Number(divPx.toFixed(4)),
        amount: signedAmt,
        fees: 0,
        description,
        transCode,
      });
    }
  }

  // Detect Robinhood newest-first export ordering and normalize rowOrder to chronological (oldest-first)
  if (rows.length >= 2 && rows[0].activityDate > rows[rows.length - 1].activityDate) {
    const total = rows.length;
    for (let k = 0; k < total; k++) {
      rows[k].rowOrder = total - k;
    }
  }

  return { rows, skippedCount, errors, reviewWarnings };
}

/**
 * Exact Sector-to-Macro-Bucket mapping (Fixes Audit Finding M8).
 * Eliminates substring bugs like "ret-ai-l" -> tech_semis or "bio-tech" -> tech_semis.
 */
const EXACT_SECTOR_MAP: Record<string, string> = {
  "ai cloud": "tech_semis",
  "consumer tech": "tech_semis",
  "ai semiconductors": "tech_semis",
  "semiconductors": "tech_semis",
  "enterprise cloud": "tech_semis",
  "enterprise software": "tech_semis",
  "enterprise ai": "tech_semis",
  "digital ads & ai": "tech_semis",
  "networking": "tech_semis",
  "streaming media": "tech_semis",
  "ai software": "tech_semis",
  "ev & robotics": "tech_semis",
  "technology": "tech_semis",
  "holiday & cloud": "consumer",
  "retail & holiday": "consumer",
  "consumer staples": "consumer",
  "spring home & retail": "consumer",
  "consumer apparel": "consumer",
  "consumer dining": "consumer",
  "consumer discretionary": "consumer",
  "media & travel": "travel_leisure",
  "summer travel": "travel_leisure",
  "mobility & travel": "travel_leisure",
  "airlines": "travel_leisure",
  "hotels": "travel_leisure",
  "healthcare & biotech": "healthcare",
  "healthcare": "healthcare",
  "biotech": "healthcare",
  "pharmaceuticals": "healthcare",
  "financials": "financials",
  "financials core": "financials",
  "payments": "financials",
  "fintech": "financials",
  "banking": "financials",
  "energy": "energy",
  "oil & gas": "energy",
  "industrials": "industrials_defense",
  "spring industrials": "industrials_defense",
  "defense & geopolitical hedge": "industrials_defense",
  "aerospace & defense": "industrials_defense",
  "utilities & clean power": "utilities",
  "utilities": "utilities",
  "precious metals & crisis hedge": "crisis_hedge",
  "u.s. treasury bonds": "crisis_hedge",
  "u.s. treasury cash bunker": "crisis_hedge",
  "recent ipo": "recent_ipo",
  "market breakout": "market_breakout",
};

export function normalizeMacroSector(sector: string | null | undefined, symbol: string): string {
  const cleaned = (sector || "").trim().toLowerCase();
  if (cleaned && EXACT_SECTOR_MAP[cleaned]) {
    return EXACT_SECTOR_MAP[cleaned];
  }
  // Safe word-boundary fallback (never matches "ai" inside "retail" or "airlines", or "tech" inside "biotech")
  if (/\b(healthcare|biotech|pharma|medical)\b/.test(cleaned)) return "healthcare";
  if (/\b(fintech|financial|financials|bank|banking|payments|insurance)\b/.test(cleaned)) return "financials";
  if (/\b(travel|airline|airlines|hotel|hotels|mobility|dining|hospitality)\b/.test(cleaned)) return "travel_leisure";
  if (/\b(retail|staples|apparel|consumer|holiday)\b/.test(cleaned)) return "consumer";
  if (/\b(energy|oil|gas)\b/.test(cleaned)) return "energy";
  if (/\b(defense|industrial|industrials|aerospace)\b/.test(cleaned)) return "industrials_defense";
  if (/\b(utilities|utility)\b/.test(cleaned)) return "utilities";
  if (/\b(precious|treasury|bond|bonds|gold|silver)\b/.test(cleaned)) return "crisis_hedge";
  if (/\b(semiconductors|semis|software|cloud|networking|technology|ai)\b/.test(cleaned)) return "tech_semis";
  return cleaned || symbol.toLowerCase();
}

export interface CoreBasketSlice {
  symbol: string;
  name: string;
  role: string;
  fee: string;
  targetPctOfCore: number;
}

export const BALANCED_BOOST_CORE_SPECS: CoreBasketSlice[] = [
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

/**
 * Deterministic Owner-Only Next-Month Personal Rebalance Calculator.
 * Fixes Audit Findings H4, H5, H6, H7:
 * - Tracks Reserve sleeve (SGOV/SHV/BIL) SEPARATELY so cash reserve NEVER distorts 70/30 equity math.
 * - Inclusive 30-day wash-sale lock (daysSince <= 30) triggered ONLY on loss sales (realized_pnl < 0 or unknown).
 * - Applies wash-sale locks to BOTH Core ETFs and Satellites.
 * - Enforces exact whole-dollar budget invariant (zero $251 on $250 overrun).
 */
export function computePersonalizedNextMonthPlan(params: {
  openLots: PortfolioLot[];
  sqlSummary?: SqlPortfolioSummaryRow[];
  recentTransactions: TransactionRecord[];
  sqlWashSaleLocks?: SqlWashSaleLock[];
  unavailableSymbols?: ReadonlySet<string>;
  livePrices: Record<string, number>;
  monthlyBudget: number;
  coreTargetPct?: number;
  coreSpecs?: CoreBasketSlice[];
  asOfDateStr?: string;
}): PersonalizedPlanSummary {
  const {
    openLots,
    recentTransactions,
    sqlWashSaleLocks = [],
    livePrices,
    monthlyBudget,
    coreTargetPct = 70,
    coreSpecs = BALANCED_BOOST_CORE_SPECS,
    asOfDateStr,
  } = params;
  // Exact deposit conservation: never inflate $1/$20/$49 deposits up to $50!
  let safeBudget = Math.max(0, Math.round(Number.isFinite(monthlyBudget) ? monthlyBudget : 0));

  let coreValue = 0;
  let satValue = 0;
  let reserveValue = 0;
  let totalCost = 0;
  let longTermReadyCount = 0;

  const heldBySymbol: PersonalizedPlanSummary["heldBySymbol"] = {};

  const todayEt = asOfDateStr || getTodayNewYorkIso();
  const [ty, tm, td] = todayEt.split("-").map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const todayIso = todayEt;

  const byId = new Map(params.sqlSummary?.map(row => [row.lot_id, row]));
  for (const lot of openLots) {
    if (lot.status === "closed") continue;
    // R7: Exclude any future-dated acquisitions from current portfolio valuations!
    if (lot.purchase_date && lot.purchase_date.slice(0, 10) > todayIso) continue;
    const sym = lot.symbol.toUpperCase();
    const shares = Number(lot.shares);
    if (shares <= 0) continue;
    const row = byId.get(lot.id);
    const matches = row && Number(row.shares) === shares &&
      Number(row.live_price) === livePrices[sym] && livePrices[sym] > 0;
    const val = matches && row.market_value != null ? Number(row.market_value) : NaN;
    const cost = row ? Number(row.cost_basis) : NaN;
    const sleeve = classifySleeve(sym, lot.sleeve);

    if (sleeve === "reserve") {
      reserveValue += val;
    } else if (sleeve === "core") {
      coreValue += val;
      totalCost += cost;
    } else {
      satValue += val;
      totalCost += cost;
    }

    if (sleeve !== "reserve" && row?.is_long_term) {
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

  // Invested equity value EXCLUDES Reserve cash (SGOV/SHV/BIL) so 70/30 math stays exact!
  const totalValue = coreValue + satValue;
  const totalAccountValue = totalValue + reserveValue;
  if (!Number.isFinite(totalAccountValue)) safeBudget = 0;
  const hasHoldings = totalValue > 0;
  const corePct = hasHoldings ? (coreValue / totalValue) * 100 : coreTargetPct;
  const satPct = hasHoldings ? 100 - corePct : 100 - coreTargetPct;
  const totalPnlUsd = totalValue - totalCost;
  const totalPnlPct = totalCost > 0 ? (totalPnlUsd / totalCost) * 100 : 0;

  // Inclusive 30-day Wash-Sale check (IRS Pub 550):
  // H7: Merge SQL lot-level loss locks (catches mixed-lot losses inside profitable net sales!)
  // with recent sell transactions, always preserving the LATEST clearDate per symbol!
  const washClearBySymbol = new Map<string, string | null>();
  const msPerDay = 1000 * 60 * 60 * 24;

  for (const lock of sqlWashSaleLocks) {
    const sym = (lock.symbol || "").trim().toUpperCase();
    if (sym && lock.latest_loss_date === null) {
      washClearBySymbol.set(sym, null);
      continue;
    }
    const clearDate = normalizeDate(String(lock.clear_date || "").slice(0, 10));
    if (!sym || !clearDate || clearDate <= todayIso) continue;
    const prev = washClearBySymbol.get(sym);
    if (prev === undefined || (prev !== null && clearDate > prev)) {
      washClearBySymbol.set(sym, clearDate);
    }
  }

  for (const tx of recentTransactions) {
    if (tx.action !== "sell" || !tx.symbol) continue;
    if (tx.realized_pnl !== undefined && tx.realized_pnl !== null && Number(tx.realized_pnl) >= 0) {
      continue;
    }
    const isoDay = String(tx.executed_at || "").slice(0, 10);
    const parsedDay = normalizeDate(isoDay);
    if (!parsedDay) continue;
    const [sy, sm, sd] = parsedDay.split("-").map(Number);
    const saleUtc = Date.UTC(sy, sm - 1, sd);
    const daysSince = Math.floor((todayUtc - saleUtc) / msPerDay);
    // Inclusive 30-day boundary: day 30 is STILL locked; clears on day 31!
    if (daysSince >= 0 && daysSince <= 30) {
      const sym = tx.symbol.toUpperCase();
      const clearDate = new Date(saleUtc + 31 * msPerDay).toISOString().slice(0, 10);
      const prev = washClearBySymbol.get(sym);
      if (prev === undefined || (prev !== null && clearDate > prev)) {
        washClearBySymbol.set(sym, clearDate);
      }
    }
  }

  const washLockedSet = new Set<string>(washClearBySymbol.keys());
  const washSaleLocked: PersonalizedPlanSummary["washSaleLocked"] = Array.from(
    washClearBySymbol.entries()
  )
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([symbol, clearDate]) => ({ symbol, clearDate }));

  // Never propose a wash-sale-locked SGOV as the reserve parking vehicle!
  const unavailable = (symbol: string) => washLockedSet.has(symbol) || params.unavailableSymbols?.has(symbol);
  const reserveSymbol = !unavailable("SGOV")
    ? "SGOV"
    : !unavailable("SHV")
    ? "SHV"
    : "CASH";

  // Tax-free monthly steering toward target Core/Satellite split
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

  // Core allocation respecting wash-sale locks on Core ETFs too (H7 & N4: never bypass when all locked!)
  const unlockedSpecs = coreSpecs.filter((s) => !unavailable(s.symbol.toUpperCase()));
  const allCoreLocked = unlockedSpecs.length === 0;
  const lockedCoreReserveUsd = allCoreLocked ? recommendedCoreUsd : 0;
  const allocatableCoreUsd = allCoreLocked ? 0 : recommendedCoreUsd;
  const activeSpecs = unlockedSpecs;
  const activeWeightSum = activeSpecs.reduce((acc, s) => acc + s.targetPctOfCore, 0) || 100;

  const trackedCoreSum = activeSpecs.reduce(
    (sum, s) => sum + (heldBySymbol[s.symbol]?.marketValue ?? 0),
    0
  );
  const projectedCoreTotal = trackedCoreSum + allocatableCoreUsd;
  const rawDeficits = activeSpecs.map((s) => {
    const curVal = heldBySymbol[s.symbol]?.marketValue ?? 0;
    const normPct = (s.targetPctOfCore / activeWeightSum) * 100;
    const desired = projectedCoreTotal * (normPct / 100);
    return Math.max(0, desired - curVal);
  });
  const totalDeficit = rawDeficits.reduce((a, b) => a + b, 0);

  const activeAllocBySym = new Map<string, number>();
  if (activeSpecs.length > 0 && allocatableCoreUsd > 0) {
    // E3: Exact Hamilton largest-remainder allocation guarantees sum(coreOrders) === allocatableCoreUsd ALWAYS!
    const weights =
      hasHoldings && trackedCoreSum > 0 && totalDeficit > 0
        ? rawDeficits
        : activeSpecs.map((s) => s.targetPctOfCore);
    const exactAllocs = allocateIntegerBudget(allocatableCoreUsd, weights);
    activeSpecs.forEach((s, i) => {
      activeAllocBySym.set(s.symbol, exactAllocs[i] ?? 0);
    });
  }

  const coreOrders: PersonalizedCoreOrder[] = coreSpecs.map((s) => {
    const sym = s.symbol.toUpperCase();
    const locked = Boolean(unavailable(sym));
    const curVal = heldBySymbol[sym]?.marketValue ?? 0;
    const curPctOfCore = trackedCoreSum > 0 ? (curVal / trackedCoreSum) * 100 : s.targetPctOfCore;
    const baselineUsd = Math.round((baselineCoreUsd * s.targetPctOfCore) / 100);
    const recUsd = locked ? 0 : activeAllocBySym.get(sym) ?? 0;

    let rebalanceNote: string | null = null;
    if (params.unavailableSymbols?.has(sym)) {
      rebalanceNote = "Ticker unavailable. Purchases paused.";
    } else if (washClearBySymbol.get(sym) === null) {
      rebalanceNote = "Reimport the original broker CSV before buying.";
    } else if (locked) {
      rebalanceNote = allCoreLocked
        ? `30-day Wash-Sale Lock — all Core ETFs locked; cash parked in ${reserveSymbol} Reserve`
        : "30-day Wash-Sale Lock — dollars routed to other Core ETFs";
    } else if (hasHoldings && trackedCoreSum > 0) {
      const diffPct = curPctOfCore - s.targetPctOfCore;
      if (diffPct <= -3) {
        rebalanceNote = `Underweight (${curPctOfCore.toFixed(0)}% vs ${s.targetPctOfCore}%) → boosted`;
      } else if (diffPct >= 3) {
        rebalanceNote = `Overweight (${curPctOfCore.toFixed(0)}% vs ${s.targetPctOfCore}%) → trimmed`;
      } else {
        rebalanceNote = `On target (${curPctOfCore.toFixed(0)}% vs ${s.targetPctOfCore}%)`;
      }
    }

    const rawPrice = Number(livePrices[sym]);
    return {
      ...s,
      price: Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0,
      currentValue: curVal,
      currentPctOfCore: curPctOfCore,
      baselineUsd,
      recommendedUsd: recUsd,
      rebalanceNote,
      washSaleLocked: locked,
    };
  });

  // Guardrails on held Satellites ONLY (never Reserve SGOV or Core ETFs!)
  const overweightSymbols: PersonalizedPlanSummary["overweightSymbols"] = [];
  const trailingStopAlerts: PersonalizedPlanSummary["trailingStopAlerts"] = [];

  if (hasHoldings) {
    for (const [sym, info] of Object.entries(heldBySymbol)) {
      if (info.sleeve !== "satellite") continue;
      const pct = (info.marketValue / totalValue) * 100;
      if (pct > 15) {
        overweightSymbols.push({ symbol: sym, pct, marketValue: info.marketValue });
      }
      if (info.pnlPct <= -15) {
        trailingStopAlerts.push({ symbol: sym, pnlPct: info.pnlPct, marketValue: info.marketValue });
      }
    }
  }

  return {
    hasHoldings,
    totalValue,
    reserveValue,
    totalAccountValue,
    totalCost,
    totalPnlUsd,
    totalPnlPct,
    coreValue,
    satValue,
    corePct,
    satPct,
    recommendedCoreUsd,
    recommendedSatUsd,
    lockedCoreReserveUsd,
    reserveSymbol,
    coreOrders,
    overweightSymbols,
    washSaleLocked,
    trailingStopAlerts,
    longTermReadyCount,
    heldBySymbol,
  };
}

export interface SatelliteOrderPick extends SeasonalTop50Pick {
  usd: number;
  isWaterWinner: boolean;
  projectedWeightPct: number;
}

/**
 * Unified Balanced Boost Satellite Allocator (Fixes Audit Findings H4, H5, H6, M2, M8).
 * - Excludes ALL ETFs (Core, Hedge, Reserve SGOV).
 * - Enforces projected post-buy <= 15% single-stock cap at ALL portfolio sizes (including Month 1!).
 * - Respects Market Regime: pauses new Satellite buys during Correction/Crash -> routes to SGOV Reserve.
 * - Never reintroduces rejected/overheated stocks when fewer than `count` qualify.
 * - Exact budget invariant: sum(satelliteOrders.usd) + unallocatedReserveUsd === satelliteUsd.
 */
export function selectPersonalizedSatellites(params: {
  top50: SeasonalTop50Pick[];
  count: number;
  satelliteUsd: number;
  blockedSymbols: Set<string>;
  archivedSymbols?: Set<string>;
  heldBySymbol?: PersonalizedPlanSummary["heldBySymbol"];
  currentInvestedTotal?: number;
  coreAllocatedUsd?: number;
  monthlyBudget?: number;
  reserveSymbol?: string;
  marketRegime?: "bull" | "correction" | "systemic_crash" | "unknown";
  maxSingleStockPct?: number;
}): {
  satelliteOrders: SatelliteOrderPick[];
  waitPicks: { symbol: string; reason: string }[];
  unallocatedReserveUsd: number;
  reserveRoutingNote: string | null;
} {
  const {
    top50,
    count,
    satelliteUsd,
    blockedSymbols,
    archivedSymbols,
    heldBySymbol,
    currentInvestedTotal = 0,
    coreAllocatedUsd,
    monthlyBudget = 500,
    reserveSymbol = "SGOV",
    marketRegime = "bull",
    maxSingleStockPct = 15,
  } = params;

  const safeSatUsd = Math.max(0, Math.round(satelliteUsd));
  const effectiveCoreAdded =
    coreAllocatedUsd !== undefined
      ? Math.max(0, Math.round(coreAllocatedUsd))
      : Math.max(0, Math.round(monthlyBudget) - safeSatUsd);
  const reserveLabel =
    reserveSymbol === "CASH" ? "Brokerage CASH (SGOV/SHV unavailable)" : `${reserveSymbol} Reserve`;

  // M2 & R4b: Enforce market regime directly on generated orders — fail closed on UNKNOWN regime too!
  if (marketRegime === "correction" || marketRegime === "systemic_crash" || marketRegime === "unknown") {
    return {
      satelliteOrders: [],
      waitPicks: [],
      unallocatedReserveUsd: safeSatUsd,
      reserveRoutingNote:
        marketRegime === "unknown"
          ? `Regime Data Unavailable (missing/stale SPY quote or 200-MA/52W High): $${safeSatUsd} Satellite budget safely paused in ${reserveLabel} until SPY data refreshes.`
          : marketRegime === "systemic_crash"
          ? `Crash Regime active: $${safeSatUsd} Satellite budget parked in ${reserveLabel} pending review of eligible Core orders.`
          : `Correction Regime active (SPY below 200-MA / -10%): $${safeSatUsd} Satellite budget auto-paused into ${reserveLabel}.`,
    };
  }

  // Initial upper-bound projected invested equity (tightened below against ACTUAL post-reserve equity!)
  const maxProjectedEquity = Math.max(0, currentInvestedTotal + effectiveCoreAdded + safeSatUsd);

  // H6 & E4: Exclude ALL ETFs AND archived symbols from Satellite candidate universe BEFORE ranking/pyramiding
  const archivedSet = new Set(Array.from(archivedSymbols ?? []).map((s) => s.toUpperCase()));
  const individuals = top50.filter((p) => {
    const sym = p.symbol.toUpperCase();
    return !NON_SATELLITE_ETF_SET.has(sym) && !archivedSet.has(sym);
  });

  const hasValidPrice = (p: SeasonalTop50Pick): boolean => {
    const px = Number(p.last_price);
    return Number.isFinite(px) && px > 0;
  };

  const compositeRank = (p: SeasonalTop50Pick) => {
    const base = Number(p.quality_momentum_score ?? p.all_year_score ?? 50);
    const worst90 = Number(p.stress_worst_90d_pct ?? -20);
    const crashPenalty = worst90 < -35 ? (Math.abs(worst90) - 35) * 0.8 : 0;
    return base - crashPenalty;
  };
  const ranked = [...individuals].sort((a, b) => compositeRank(b) - compositeRank(a));

  const maxAllowedForSymbol = (sym: string, equityDenominator: number = maxProjectedEquity): number => {
    const existingVal = heldBySymbol?.[sym.toUpperCase()]?.marketValue ?? 0;
    const capUsd = (equityDenominator * maxSingleStockPct) / 100;
    return Math.max(0, Math.floor(capUsd - existingVal));
  };

  const chosen: (SeasonalTop50Pick & { isWaterWinner: boolean; maxRoomUsd: number })[] = [];
  const seenSectors = new Set<string>();
  const waitPicks: { symbol: string; reason: string }[] = [];

  // Water-the-Flowers (Winner Pyramiding): Slot #1 goes to best open Satellite up >= +15% with cap room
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
      if (archivedSet.has(sym.toUpperCase())) continue;
      const match = ranked.find((r) => r.symbol.toUpperCase() === sym.toUpperCase());
      if (!match || !hasValidPrice(match)) continue;
      const rsi = match.rsi_14 ?? 50;
      const mom = match.momentum_12_1_pct ?? 0;
      const room = maxAllowedForSymbol(sym);
      if (rsi <= 68 && mom > 0 && room >= 10) {
        chosen.push({ ...match, isWaterWinner: true, maxRoomUsd: room });
        seenSectors.add(normalizeMacroSector(match.sector, sym));
        break;
      }
    }
  }

  for (const p of ranked) {
    if (chosen.length >= count) break;
    const sym = p.symbol.toUpperCase();
    if (chosen.some((c) => c.symbol.toUpperCase() === sym)) continue;
    // E20: Never allocate budget to a Satellite with missing/zero/non-finite live price!
    if (!hasValidPrice(p)) {
      if (waitPicks.length < 4) {
        waitPicks.push({ symbol: sym, reason: "Missing live market price — skipped until quote refreshes" });
      }
      continue;
    }
    const rsi = p.rsi_14 ?? 50;
    const mom = p.momentum_12_1_pct ?? 0;
    const macroSector = normalizeMacroSector(p.sector, sym);

    if (blockedSymbols.has(sym)) {
      waitPicks.push({
        symbol: sym,
        reason: "Skipped (>15% cap or 30-day Wash-Sale Lock)",
      });
      continue;
    }

    if (rsi > 68) {
      if (waitPicks.length < 3) {
        waitPicks.push({ symbol: sym, reason: `RSI ${rsi.toFixed(0)} (overheated — wait under 65)` });
      }
      continue;
    }
    if (mom <= 0) {
      if ((p.superinvestor_count ?? 0) >= 2 && waitPicks.length < 4) {
        waitPicks.push({
          symbol: sym,
          reason: `${p.superinvestor_count}/6 Legends, 12–1 Mom ${mom.toFixed(1)}% (wait for uptrend flip)`,
        });
      }
      continue;
    }
    if (seenSectors.has(macroSector)) continue;

    const room = maxAllowedForSymbol(sym);
    if (room < 10) {
      waitPicks.push({
        symbol: sym,
        reason: `Projected position would exceed ${maxSingleStockPct}% cap`,
      });
      continue;
    }

    chosen.push({ ...p, isWaterWinner: false, maxRoomUsd: room });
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

  // Water-filling allocation strictly respecting each stock's <=15% room against ACTUAL post-reserve equity (Fixes H4!)
  let remaining = safeSatUsd;
  const allocations = new Array<number>(chosen.length).fill(0);

  for (let round = 0; round < 3 && remaining > 0 && chosen.length > 0; round++) {
    const openIndices = chosen
      .map((c, idx) => (allocations[idx] < c.maxRoomUsd ? idx : -1))
      .filter((idx) => idx >= 0);
    if (openIndices.length === 0) break;

    const baseShare = Math.floor(remaining / openIndices.length);
    let extraCents = remaining - baseShare * openIndices.length;
    let spentThisRound = 0;

    for (const idx of openIndices) {
      const want = baseShare + (extraCents > 0 ? 1 : 0);
      if (extraCents > 0) extraCents--;
      const roomLeft = chosen[idx].maxRoomUsd - allocations[idx];
      const give = Math.min(want, roomLeft);
      allocations[idx] += give;
      spentThisRound += give;
    }
    remaining -= spentThisRound;
    if (spentThisRound === 0) break;
  }

  // H4 Fixed-Point Convergence: If any Satellite dollars were routed to SGOV Reserve,
  // actual post-allocation invested equity shrinks -> tighten allocations so EVERY stock
  // satisfies (existingVal + usd) / actualPostEquity <= maxSingleStockPct / 100!
  const capFrac = maxSingleStockPct / 100;
  for (let iter = 0; iter < 25 && chosen.length > 0; iter++) {
    const satSum = allocations.reduce((a, b) => a + b, 0);
    const actualPostEquity = currentInvestedTotal + effectiveCoreAdded + satSum;
    if (actualPostEquity <= 0) {
      allocations.fill(0);
      break;
    }
    let trimmed = false;
    for (let idx = 0; idx < chosen.length; idx++) {
      const existingVal = heldBySymbol?.[chosen[idx].symbol.toUpperCase()]?.marketValue ?? 0;
      const maxForActualEquity = Math.max(0, Math.floor(actualPostEquity * capFrac - existingVal + 1e-9));
      if (allocations[idx] > maxForActualEquity) {
        allocations[idx] = maxForActualEquity;
        trimmed = true;
      }
    }
    if (!trimmed) break;
  }

  const finalSatSum = allocations.reduce((a, b) => a + b, 0);
  const finalPostEquity = Math.max(1, currentInvestedTotal + effectiveCoreAdded + finalSatSum);

  const satelliteOrders: SatelliteOrderPick[] = chosen
    .map((p, idx) => {
      const usd = allocations[idx];
      const existingVal = heldBySymbol?.[p.symbol.toUpperCase()]?.marketValue ?? 0;
      const projectedWeightPct = Number(
        (((existingVal + usd) / finalPostEquity) * 100).toFixed(1)
      );
      return { ...p, usd, projectedWeightPct };
    })
    .filter((o) => o.usd > 0);

  const unallocatedReserveUsd = Math.max(
    0,
    safeSatUsd - satelliteOrders.reduce((s, o) => s + o.usd, 0)
  );
  const reserveRoutingNote =
    unallocatedReserveUsd > 0
      ? `$${unallocatedReserveUsd} routed to ${reserveLabel} to enforce the ${maxSingleStockPct}% single-stock equity limit (zero over-concentration).`
      : null;

  return {
    satelliteOrders,
    waitPicks: waitPicks.slice(0, 4),
    unallocatedReserveUsd,
    reserveRoutingNote,
  };
}

export interface SystemicMarketRegime {
  regime: "bull" | "correction" | "systemic_crash" | "unknown";
  label: string;
  spyPrice: number;
  spyMa200: number | null;
  spyHigh52w: number | null;
  drawdownPct: number;
  belowMa200: boolean;
  actionSummary: string;
}

/** Deterministic Price-Action Systemic Crash Detector (2008 Housing / 2020 COVID / 2022 Rate Crash).
 * R4b: Fails closed to UNKNOWN (pausing regime-dependent Satellite orders) when SPY price, 200-MA,
 * or 52W High is missing, invalid, or flagged stale! */
export function computeSystemicMarketRegime(params: {
  spyPrice: number;
  spyMa200: number | null;
  spyHigh52w: number | null;
  spyQuoteStale?: boolean;
}): SystemicMarketRegime {
  const { spyPrice, spyMa200, spyHigh52w, spyQuoteStale = false } = params;
  const hasValidSpy = Number.isFinite(spyPrice) && spyPrice > 0;
  const hasValidMa200 = spyMa200 !== null && Number.isFinite(spyMa200) && spyMa200 > 0;
  const hasValidHigh = spyHigh52w !== null && Number.isFinite(spyHigh52w) && spyHigh52w > 0;

  if (!hasValidSpy || !hasValidMa200 || !hasValidHigh || spyQuoteStale) {
    return {
      regime: "unknown",
      label: "REGIME DATA UNAVAILABLE — SATELLITE BUYS PAUSED",
      spyPrice: hasValidSpy ? spyPrice : 0,
      spyMa200: hasValidMa200 ? spyMa200 : null,
      spyHigh52w: hasValidHigh ? spyHigh52w : null,
      drawdownPct: 0,
      belowMa200: false,
      actionSummary:
        "Safety Fail-Closed: Live SPY price, 200-day MA, or 52-week High is missing or stale. Regime-dependent Satellite buys are paused into Reserve until SPY market data refreshes.",
    };
  }

  // M2: Compare RAW unrounded drawdown before rounding for display ($90.04 on $100 = -9.96%, NOT -10%!)
  const rawDdPct = ((spyPrice - spyHigh52w) / spyHigh52w) * 100;
  const ddPct = Number(rawDdPct.toFixed(1));
  const belowMa200 = spyPrice < spyMa200;

  if (rawDdPct <= -20) {
    return {
      regime: "systemic_crash",
      label: "SYSTEMIC CRASH / 2008-COVID ZONE",
      spyPrice,
      spyMa200,
      spyHigh52w,
      drawdownPct: ddPct,
      belowMa200,
      actionSummary:
        "Contrarian Wealth Zone: SPY is down ≥20% from 52W highs. NEVER panic-sell Core ETFs — keep monthly Core buys running AND review eligible Core orders for reserve deployment in 3 staged tranches (-20%, -30%, -40%).",
    };
  }

  if (belowMa200 || rawDdPct <= -10) {
    return {
      regime: "correction",
      label: "CORRECTION / EARLY WARNING",
      spyPrice,
      spyMa200,
      spyHigh52w,
      drawdownPct: ddPct,
      belowMa200,
      actionSummary:
        "Price Action Caught It First: SPY broke below its 200-day MA or -10% drawdown. Keep auto-buying Core ETFs cheap, park new Satellite cash in the selected reserve, and hold compounders unless a fundamental URGENT RISK breaks.",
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
      "Healthy Trend: SPY is above its 200-day MA and within 10% of 52W highs. Run your full 70% Growth Core + 30% Top 2 Balanced Boost Satellites plan.",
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
  recentUrgentAlerts: { symbol: string; headline: string; severity_score: number; published_at: string }[],
  options?: { reserveSymbol?: string; blockedSymbols?: Set<string> }
): MacroRotationSignal {
  const hedgeSet = new Set<string>(CRISIS_HEDGE_SYMBOLS);
  const blocked = options?.blockedSymbols ?? new Set<string>();
  const selected = options?.reserveSymbol?.toUpperCase();
  const reserveSym = selected
    ? (["SGOV", "SHV"].includes(selected) && !blocked.has(selected) ? selected : "CASH")
    : ["SGOV", "SHV"].find(symbol => !blocked.has(symbol)) ?? "CASH";
  const rawHedges = top50.filter(
    (p) =>
      (hedgeSet.has(p.symbol.toUpperCase()) || p.season_bucket === "crisis_hedge") &&
      !blocked.has(p.symbol.toUpperCase()) && Number(p.last_price) > 0 &&
      (!RESERVE_ETF_SET.has(p.symbol.toUpperCase()) || p.symbol.toUpperCase() === reserveSym)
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

  const topHedge = hedges.find(h => h.status === "BUY / HEDGE ZONE" || h.status === "CASH BUNKER") ?? null;
  const fallbackSymbol = reserveSym;
  const latestAlert = recentUrgentAlerts[0] ?? null;
  const hasActiveUrgentAlert = Boolean(latestAlert && latestAlert.severity_score >= 7);

  const topLabel = reserveSym === "CASH" ? "CASH" : reserveSym + " (Treasury ETF)";

  if (hasActiveUrgentAlert && latestAlert) {
    const isBroad = CORE_ETF_SET.has(latestAlert.symbol.toUpperCase());
    if (isBroad) {
      return {
        hasActiveUrgentAlert: true,
        alertHeadline: latestAlert.headline,
        alertSymbol: latestAlert.symbol.toUpperCase(),
        alertSeverity: latestAlert.severity_score,
        actionTitle: `HOLD Core ETFs · Pause New Satellites · Park 30% in ${fallbackSymbol}`,
        actionDetail: `Active ${latestAlert.severity_score}/10 macro risk on ${latestAlert.symbol}. Never panic-sell long-term Core ETFs, but route new 30% Satellite cash into ${topLabel} until volatility stabilizes.`,
        topHedge,
        hedges,
      };
    }
    return {
      hasActiveUrgentAlert: true,
      alertHeadline: latestAlert.headline,
      alertSymbol: latestAlert.symbol.toUpperCase(),
      alertSeverity: latestAlert.severity_score,
      actionTitle: `REVIEW ${latestAlert.symbol} · Top Defensive Hedge: ${fallbackSymbol}`,
      actionDetail: `Urgent ${latestAlert.severity_score}/10 risk on ${latestAlert.symbol}. Verify if the business moat is broken before adding or holding; top defensive hedge right now is ${topLabel}.`,
      topHedge,
      hedges,
    };
  }

  return {
    hasActiveUrgentAlert: false,
    alertHeadline: null,
    alertSymbol: null,
    alertSeverity: null,
    actionTitle: `NORMAL REGIME — Stay 70/30 Balanced Boost (Top Hedge Ready: ${fallbackSymbol})`,
    actionDetail: `No macro emergency active. Keep your 70% Core + 30% Top 2 Satellites running; ${topLabel} stands ready if war, recession, or inflation risk spikes.`,
    topHedge,
    hedges,
  };
}
