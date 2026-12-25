"use client";

import { useState } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { TimeMachinePoint } from "@/lib/types";
import { Slider } from "@/components/ui/slider";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatCurrency } from "@/lib/utils";

const HORIZONS = ["1Y", "3Y", "5Y"] as const;

interface TimeMachineChartProps {
  symbol: string;
  series?: {
    "1Y"?: TimeMachinePoint[];
    "3Y"?: TimeMachinePoint[];
    "5Y"?: TimeMachinePoint[];
  };
}

export function TimeMachineChart({ symbol, series }: TimeMachineChartProps) {
  const [horizonIdx, setHorizonIdx] = useState<number>(1); // default 3Y
  const horizon = HORIZONS[horizonIdx];
  const data = series?.[horizon] ?? [];
  const latest = data[data.length - 1];

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>$100 Time Machine ({horizon} vs SPY)</CardTitle>
          <CardDescription>
            If you invested $100 in {symbol} vs the S&amp;P 500 (SPY) {horizon} ago.
          </CardDescription>
        </div>
        <div className="flex items-center gap-3 min-w-[200px]">
          <span className="text-xs font-medium text-slate-400">1Y</span>
          <Slider
            min={0}
            max={2}
            step={1}
            value={[horizonIdx]}
            onValueChange={(vals) => setHorizonIdx(vals[0] ?? 1)}
            aria-label="Time Machine Horizon"
          />
          <span className="text-xs font-medium text-slate-400">5Y</span>
        </div>
      </CardHeader>
      <CardContent>
        {latest && (
          <div className="mb-4 grid grid-cols-2 gap-3 sm:max-w-md">
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 p-3">
              <div className="text-xs text-emerald-300">{symbol} Today</div>
              <div className="text-xl font-bold text-slate-100">
                {formatCurrency(latest.stock_value)}
              </div>
            </div>
            <div className="rounded-lg border border-sky-500/20 bg-sky-500/10 p-3">
              <div className="text-xs text-sky-300">SPY Today</div>
              <div className="text-xl font-bold text-slate-100">
                {formatCurrency(latest.spy_value)}
              </div>
            </div>
          </div>
        )}

        {data.length === 0 ? (
          <div className="flex h-56 items-center justify-center rounded-lg border border-dashed border-slate-800 text-sm text-slate-400">
            Historical Time Machine bars are hydrating from Twelve Data / Tiingo.
          </div>
        ) : (
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={data} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis dataKey="date" stroke="#64748b" fontSize={12} />
                <YAxis
                  stroke="#64748b"
                  fontSize={12}
                  tickFormatter={(v) => `$${v}`}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#0f172a",
                    borderColor: "#334155",
                    borderRadius: "0.5rem",
                    fontSize: "12px",
                  }}
                  formatter={(value) => [`$${Number(value).toFixed(2)}`, ""]}
                />
                <Legend />
                <Line
                  type="monotone"
                  dataKey="stock_value"
                  name={symbol}
                  stroke="#10b981"
                  strokeWidth={2.5}
                  dot={false}
                />
                <Line
                  type="monotone"
                  dataKey="spy_value"
                  name="SPY Benchmark"
                  stroke="#38bdf8"
                  strokeWidth={2}
                  strokeDasharray="4 4"
                  dot={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
