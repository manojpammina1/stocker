import { AlertTriangle, CalendarRange, Compass, TrendingUp } from "lucide-react";
import type { EarningsPlaybook, MonthlySeasonality, NextDayModel } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { formatCurrency, formatPercent } from "@/lib/utils";

interface EarningsPlaybookCardProps {
  symbol: string;
  nextEarningsDate: string | null;
  playbook?: EarningsPlaybook;
  nextDay?: NextDayModel;
  seasonality?: MonthlySeasonality;
}

function pctColor(val: number | null | undefined): string {
  if (val === null || val === undefined) return "text-slate-400";
  return val >= 0 ? "text-emerald-400" : "text-rose-400";
}

export function EarningsPlaybookCard({
  symbol,
  nextEarningsDate,
  playbook,
  nextDay,
  seasonality,
}: EarningsPlaybookCardProps) {
  const hasPlaybook = playbook && playbook.quarters_analyzed > 0;
  const hasNextDay = nextDay && nextDay.typical_daily_move_pct !== null;
  const months = seasonality?.months ?? [];

  return (
    <div className="space-y-6">
      {/* Historical Earnings Playbook & Next-Day Expected Range */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2">
                <CalendarRange className="h-4 w-4 text-emerald-400" />
                Historical Earnings Playbook &amp; Next-Day Swing Odds
              </CardTitle>
              <CardDescription>
                Deterministic Python history for {symbol} — shows historical probabilities, never guarantees.
                Overnight earnings can gap past a stop-loss.
              </CardDescription>
            </div>
            {nextEarningsDate && (
              <Badge variant="warning">Next Earnings: {nextEarningsDate}</Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {hasNextDay && (
            <div className="grid gap-3 md:grid-cols-2">
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                  Typical 1-Day Expected Range (14D Volatility)
                </div>
                <div className="text-lg font-bold text-slate-100">
                  ±{nextDay.typical_daily_move_pct?.toFixed(2)}%{" "}
                  <span className="text-sm font-normal text-slate-400">
                    ({formatCurrency(nextDay.expected_low)} – {formatCurrency(nextDay.expected_high)})
                  </span>
                </div>
                <p className="text-xs text-slate-400">
                  Moves outside this band usually mean a genuine news catalyst or breakout.
                </p>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                    5Y Historical Setup Backtest
                  </span>
                  <span className="text-[11px] text-slate-500">{nextDay.sample_count} past setups</span>
                </div>
                <div className="text-sm font-semibold text-slate-100">{nextDay.setup_label}</div>
                {nextDay.sample_count > 0 ? (
                  <p className="text-xs text-slate-300">
                    Next 1 day:{" "}
                    <span className={pctColor(nextDay.next_1d_avg_pct)}>
                      {formatPercent(nextDay.next_1d_avg_pct)}
                    </span>{" "}
                    ({nextDay.next_1d_win_rate?.toFixed(0)}% up) · Next 5 trading days:{" "}
                    <span className={pctColor(nextDay.next_5d_avg_pct)}>
                      {formatPercent(nextDay.next_5d_avg_pct)}
                    </span>{" "}
                    ({nextDay.next_5d_win_rate?.toFixed(0)}% up)
                  </p>
                ) : (
                  <p className="text-xs text-slate-400">Not enough historical matches yet.</p>
                )}
              </div>
            </div>
          )}

          {hasPlaybook ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-4 py-2.5">
                <div className="flex items-center gap-2 text-xs text-slate-200">
                  <TrendingUp className="h-4 w-4 text-emerald-400 shrink-0" />
                  <span>
                    <strong className="text-emerald-300">Historical Read ({playbook.quarters_analyzed} quarters):</strong>{" "}
                    {playbook.suggested_approach}
                  </span>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-400">
                    Pre-Earnings Drift (T-5d → T-0)
                  </div>
                  <div className={`text-2xl font-bold ${pctColor(playbook.pre_5d_avg_pct)}`}>
                    {formatPercent(playbook.pre_5d_avg_pct)}
                  </div>
                  <div className="text-xs text-slate-400">
                    Up {playbook.pre_5d_win_rate?.toFixed(0)}% of quarters (exits before call)
                  </div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-400">
                    Next-Day Earnings Jump (T-0 → T+1)
                  </div>
                  <div className={`text-2xl font-bold ${pctColor(playbook.next_day_avg_pct)}`}>
                    {formatPercent(playbook.next_day_avg_pct)}
                  </div>
                  <div className="text-xs text-slate-400">
                    Up {playbook.next_day_win_rate?.toFixed(0)}% · Best{" "}
                    <span className="text-emerald-400">{formatPercent(playbook.best_next_day_pct)}</span> / Worst{" "}
                    <span className="text-rose-400">{formatPercent(playbook.worst_next_day_pct)}</span>
                  </div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-400">
                    2-Day Swing Window (T-2d → T+2d)
                  </div>
                  <div className={`text-2xl font-bold ${pctColor(playbook.window_2d_avg_pct)}`}>
                    {formatPercent(playbook.window_2d_avg_pct)}
                  </div>
                  <div className="text-xs text-slate-400">
                    Up {playbook.window_2d_win_rate?.toFixed(0)}% · Worst drop{" "}
                    <span className="text-rose-400">{formatPercent(playbook.worst_window_2d_pct)}</span>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 uppercase text-slate-400">
                      <th className="py-2 pr-3">Quarter Date</th>
                      <th className="py-2 px-3">EPS Surprise</th>
                      <th className="py-2 px-3">Pre-5d (T-5 → T0)</th>
                      <th className="py-2 px-3">Next Day (T0 → T+1)</th>
                      <th className="py-2 pl-3">Swing (T-2 → T+2)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {playbook.quarters.map((q) => (
                      <tr key={q.date}>
                        <td className="py-2 pr-3 font-medium text-slate-200">{q.date}</td>
                        <td className={`py-2 px-3 font-medium ${pctColor(q.surprise_pct)}`}>
                          {q.surprise_pct !== null ? formatPercent(q.surprise_pct) : "—"}
                        </td>
                        <td className={`py-2 px-3 font-semibold ${pctColor(q.pre_5d_pct)}`}>
                          {formatPercent(q.pre_5d_pct)}
                        </td>
                        <td className={`py-2 px-3 font-semibold ${pctColor(q.next_day_pct)}`}>
                          {formatPercent(q.next_day_pct)}
                        </td>
                        <td className={`py-2 pl-3 font-semibold ${pctColor(q.window_2d_pct)}`}>
                          {formatPercent(q.window_2d_pct)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <p className="flex items-center gap-1.5 text-[11px] text-amber-300/90">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                Test earnings plays in the Sandbox first — even beat quarters can gap down overnight on cautious guidance.
              </p>
            </>
          ) : (
            <p className="text-xs text-slate-400">
              Historical earnings playbook will populate automatically on the next background hydration cycle.
            </p>
          )}
        </CardContent>
      </Card>

      {/* 12-Month Seasonality Heatmap */}
      {months.length === 12 && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2">
                  <Compass className="h-4 w-4 text-emerald-400" />
                  12-Month Seasonality Profile (5-Year History)
                </CardTitle>
                <CardDescription>
                  Positive in {seasonality?.positive_months_count}/12 calendar months · Strongest:{" "}
                  {(seasonality?.best_months ?? []).join(", ") || "—"} · Weakest:{" "}
                  {(seasonality?.weak_months ?? []).join(", ") || "—"}
                </CardDescription>
              </div>
              {seasonality && (
                <Badge variant="secondary">
                  Next Month ({seasonality.next_month_label}):{" "}
                  {formatPercent(seasonality.next_month_avg_pct)} ({seasonality.next_month_win_rate.toFixed(0)}% win)
                </Badge>
              )}
            </div>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-6 lg:grid-cols-12">
              {months.map((m) => {
                const isPos = m.avg_pct > 0.2;
                const isNeg = m.avg_pct < -0.2;
                const boxClass = isPos
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : isNeg
                  ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                  : "border-slate-800 bg-slate-900/80 text-slate-300";
                return (
                  <div
                    key={m.month}
                    className={`rounded-lg border p-2.5 text-center ${boxClass}`}
                  >
                    <div className="text-[11px] font-semibold uppercase tracking-wide">{m.label}</div>
                    <div className="mt-1 text-sm font-bold">
                      {m.avg_pct >= 0 ? `+${m.avg_pct.toFixed(1)}%` : `${m.avg_pct.toFixed(1)}%`}
                    </div>
                    <div className="text-[10px] opacity-80">{m.win_rate.toFixed(0)}% up</div>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
