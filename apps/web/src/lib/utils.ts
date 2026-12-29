import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatCurrency(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatPercent(value: number | null | undefined, signed = true): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  const prefix = signed && value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(2)}%`;
}

export function getActionLabel(score: number | null | undefined): string {
  if (score === null || score === undefined) return "Hydrating";
  const clamped = Math.max(0, Math.min(100, score));
  if (clamped >= 80) return "Strong Add";
  if (clamped >= 65) return "Accumulate on Dip";
  if (clamped >= 45) return "Hold";
  if (clamped >= 30) return "Trim / Overheated";
  return "Review to Sell";
}

export function getActionBadgeClasses(label: string): string {
  switch (label) {
    case "Strong Add":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "Accumulate on Dip":
      return "bg-teal-500/15 text-teal-300 border-teal-500/30";
    case "Hold":
      return "bg-sky-500/15 text-sky-300 border-sky-500/30";
    case "Trim / Overheated":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "Review to Sell":
      return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    default:
      return "bg-slate-500/15 text-slate-300 border-slate-500/30";
  }
}

/**
 * IRS-accurate long-term capital gains holding timer (leap-year safe).
 * IRS Pub 550 requires holding MORE than 1 full calendar year (strictly after
 * the 1-year calendar anniversary; e.g. Mar 1, 2027 -> eligible Mar 2, 2028).
 */
export function computeTaxTimerDays(
  purchaseDateStr: string,
  asOfDateStr?: string
): {
  daysHeld: number;
  daysRemaining: number;
  isLongTerm: boolean;
  eligibleDate: string;
} {
  const m = purchaseDateStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) {
    return { daysHeld: 0, daysRemaining: 366, isLongTerm: false, eligibleDate: purchaseDateStr };
  }
  const py = Number(m[1]);
  const pm = Number(m[2]);
  const pd = Number(m[3]);
  const msPerDay = 1000 * 60 * 60 * 24;

  const purchaseUtc = Date.UTC(py, pm - 1, pd);
  const nowRef = asOfDateStr ? new Date(`${asOfDateStr}T00:00:00Z`) : new Date();
  const todayUtc = Date.UTC(nowRef.getUTCFullYear(), nowRef.getUTCMonth(), nowRef.getUTCDate());

  // 1-year calendar anniversary (Feb 29 -> Feb 28 in non-leap years so Mar 1 is long-term,
  // matching PostgreSQL `(purchase_date + INTERVAL '1 year')::date` & Python scoring_engine.py)
  const nextYear = py + 1;
  const nextIsLeap = (nextYear % 4 === 0 && nextYear % 100 !== 0) || nextYear % 400 === 0;
  const annMonth = pm;
  const annDay = pm === 2 && pd === 29 && !nextIsLeap ? 28 : pd;
  const anniversaryUtc = Date.UTC(nextYear, annMonth - 1, annDay);
  const eligibleUtc = anniversaryUtc + msPerDay; // Strictly MORE than 1 year

  const daysHeld = Math.max(0, Math.floor((todayUtc - purchaseUtc) / msPerDay));
  const isLongTerm = todayUtc >= eligibleUtc;
  const daysRemaining = isLongTerm ? 0 : Math.ceil((eligibleUtc - todayUtc) / msPerDay);
  const eligibleDate = new Date(eligibleUtc).toISOString().slice(0, 10);

  return {
    daysHeld,
    daysRemaining,
    isLongTerm,
    eligibleDate,
  };
}
