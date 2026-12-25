"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FlaskConical, ShieldAlert, Target } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { formatCurrency } from "@/lib/utils";

interface TryStockModalProps {
  symbol: string;
  livePrice: number | null;
  spyPrice: number | null;
  userId: string;
  previewMode: boolean;
}

export function TryStockModal({
  symbol,
  livePrice,
  spyPrice,
  userId,
  previewMode,
}: TryStockModalProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [entryPrice, setEntryPrice] = useState<string>(
    livePrice ? livePrice.toFixed(2) : "100.00"
  );
  const [profitTargetPct, setProfitTargetPct] = useState<number>(15);
  const [stopLossPct, setStopLossPct] = useState<number>(8);
  const [stakeAmount, setStakeAmount] = useState<number>(1000);
  const [holdDays, setHoldDays] = useState<number>(60);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const parsedEntry = Math.max(0.01, Number(entryPrice) || 0.01);
  const targetPrice = parsedEntry * (1 + profitTargetPct / 100);
  const stopPrice = parsedEntry * (1 - stopLossPct / 100);
  const riskReward = stopLossPct > 0 ? profitTargetPct / stopLossPct : 0;
  const maxGainUsd = stakeAmount * (profitTargetPct / 100);
  const maxLossUsd = stakeAmount * (stopLossPct / 100);

  async function handleOpenVirtualTrade(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);

    if (previewMode) {
      setMessage(
        `Preview mode: Paper swing on ${symbol} ($${stakeAmount} @ ${formatCurrency(parsedEntry)}) simulated! Connect Supabase to persist.`
      );
      setSaving(false);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setSaving(false);
      return;
    }

    const { error } = await supabase.from("virtual_trades").insert({
      user_id: userId,
      symbol,
      entry_price: parsedEntry,
      stake_amount: stakeAmount,
      profit_target_pct: profitTargetPct,
      stop_loss_pct: stopLossPct,
      target_hold_days: holdDays,
      spy_entry_price: spyPrice,
      status: "open",
    });

    setSaving(false);
    if (error) {
      setMessage(error.message);
      return;
    }

    setOpen(false);
    router.push("/sandbox");
    router.refresh();
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>
          <FlaskConical className="h-4 w-4" />
          Try This Stock
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Try This Stock: {symbol} Swing Sandbox</DialogTitle>
          <DialogDescription>
            Practice entries, profit targets, and stop-losses with virtual money—no real brokerage
            order is placed.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleOpenVirtualTrade} className="space-y-4">
          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="text-xs text-slate-400">Entry Price ($)</label>
              <Input
                type="number"
                step="0.01"
                min="0.01"
                value={entryPrice}
                onChange={(e) => setEntryPrice(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-emerald-300">Profit Target (%)</label>
              <Input
                type="number"
                step="1"
                min="1"
                max="200"
                value={profitTargetPct}
                onChange={(e) => setProfitTargetPct(Number(e.target.value) || 15)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-rose-300">Stop-Loss (%)</label>
              <Input
                type="number"
                step="1"
                min="1"
                max="50"
                value={stopLossPct}
                onChange={(e) => setStopLossPct(Number(e.target.value) || 8)}
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex justify-between text-xs">
              <span className="text-slate-400">Virtual Stake Amount</span>
              <span className="font-semibold text-slate-100">{formatCurrency(stakeAmount, 0)}</span>
            </div>
            <Slider
              min={100}
              max={5000}
              step={100}
              value={[stakeAmount]}
              onValueChange={(vals) => setStakeAmount(vals[0] ?? 1000)}
            />
          </div>

          <div className="space-y-2">
            <div className="flex justify-between text-xs">
              <span className="text-slate-400">Target Hold Window (30–90 days)</span>
              <span className="font-semibold text-slate-100">{holdDays} days</span>
            </div>
            <Slider
              min={30}
              max={90}
              step={5}
              value={[holdDays]}
              onValueChange={(vals) => setHoldDays(vals[0] ?? 60)}
            />
          </div>

          <div className="grid grid-cols-3 gap-2 rounded-lg border border-slate-800 bg-slate-950 p-3 text-center">
            <div>
              <div className="flex items-center justify-center gap-1 text-[11px] text-emerald-300">
                <Target className="h-3 w-3" /> Target
              </div>
              <div className="text-sm font-semibold text-slate-100">
                {formatCurrency(targetPrice)}
              </div>
              <div className="text-[11px] text-emerald-400">+{formatCurrency(maxGainUsd, 0)}</div>
            </div>
            <div>
              <div className="flex items-center justify-center gap-1 text-[11px] text-rose-300">
                <ShieldAlert className="h-3 w-3" /> Stop
              </div>
              <div className="text-sm font-semibold text-slate-100">
                {formatCurrency(stopPrice)}
              </div>
              <div className="text-[11px] text-rose-400">-{formatCurrency(maxLossUsd, 0)}</div>
            </div>
            <div>
              <div className="text-[11px] text-slate-400">Risk : Reward</div>
              <div className="text-sm font-bold text-emerald-300">
                1 : {riskReward.toFixed(2)}
              </div>
              <div className="text-[11px] text-slate-500">
                {riskReward >= 1.5 ? "Healthy R:R" : "Tight R:R"}
              </div>
            </div>
          </div>

          {message && (
            <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-200">
              {message}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Opening..." : "Start Virtual Swing"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
