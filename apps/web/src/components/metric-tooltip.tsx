"use client";

import { useState } from "react";
import { HelpCircle } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const ANALOGIES: Record<string, { title: string; analogy: string }> = {
  PE: {
    title: "P/E Ratio (Price-to-Earnings)",
    analogy:
      "Think of P/E like paying $25 for a lemonade stand that earns $1 of profit each year—lower usually means a better deal, unless profits are growing fast.",
  },
  RSI: {
    title: "14-Day RSI (Relative Strength Index)",
    analogy:
      "RSI is a 0–100 speedometer for recent buying heat: above 70 means the stock ran hot and may cool off, while below 30 means sellers may have overdone it.",
  },
  FCF: {
    title: "FCF (Free Cash Flow)",
    analogy:
      "Free Cash Flow is the real cash left in the register after paying every bill and fixing the equipment—money a company can reinvest or return to owners.",
  },
  MA: {
    title: "50-Day & 200-Day Moving Averages",
    analogy:
      "Moving averages are smooth trend lines like a runner's average mile pace—trading above them signals healthy momentum, while falling below signals caution.",
  },
};

interface MetricTooltipProps {
  metric: "PE" | "RSI" | "FCF" | "MA";
  label: string;
  value: string;
}

export function MetricTooltip({ metric, label, value }: MetricTooltipProps) {
  const [open, setOpen] = useState(false);
  const info = ANALOGIES[metric];

  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          className="flex flex-col items-start rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-left transition-colors hover:border-emerald-500/40 hover:bg-slate-900 cursor-pointer w-full"
        >
          <span className="flex items-center gap-1 text-xs text-slate-400">
            {label}
            <HelpCircle className="h-3.5 w-3.5 text-emerald-400" />
          </span>
          <span className="mt-1 text-lg font-semibold text-slate-100">{value}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent>
        <p className="font-semibold text-emerald-300 mb-1">{info.title}</p>
        <p>{info.analogy}</p>
      </TooltipContent>
    </Tooltip>
  );
}
