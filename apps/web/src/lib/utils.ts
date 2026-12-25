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

export function computeTaxTimerDays(purchaseDateStr: string): {
  daysHeld: number;
  daysRemaining: number;
  isLongTerm: boolean;
} {
  const purchase = new Date(`${purchaseDateStr}T00:00:00Z`);
  const now = new Date();
  const msPerDay = 1000 * 60 * 60 * 24;
  const daysHeld = Math.max(0, Math.floor((now.getTime() - purchase.getTime()) / msPerDay));
  const daysRemaining = Math.max(0, 366 - daysHeld);
  return {
    daysHeld,
    daysRemaining,
    isLongTerm: daysRemaining === 0,
  };
}
