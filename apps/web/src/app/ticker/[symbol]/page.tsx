import Link from "next/link";
import { notFound } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Calendar,
  ExternalLink,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_TICKERS } from "@/lib/sample-data";
import type { NewsEvent, SharedTicker, TickerComment, TickerVote } from "@/lib/types";
import {
  formatCurrency,
  formatPercent,
  getActionBadgeClasses,
  getActionLabel,
} from "@/lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { MetricTooltip } from "@/components/metric-tooltip";
import { TimeMachineChart } from "@/components/time-machine-chart";
import { TickerCollaboration } from "@/components/ticker-collaboration";
import { TryStockModal } from "@/components/try-stock-modal";
import { TickerNewsFeed } from "@/components/ticker-news-feed";
import { EarningsPlaybookCard } from "@/components/earnings-playbook-card";

export const dynamic = "force-dynamic";

function formatLargeCurrency(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  return formatCurrency(value, 0);
}

const LIGHT_LABELS: { key: keyof SharedTicker["traffic_lights"]; title: string }[] = [
  { key: "growing", title: "Growing" },
  { key: "profitable", title: "Profitable" },
  { key: "safe_debt", title: "Safe Debt" },
  { key: "fair_price", title: "Fair Price" },
];

export default async function TickerDetailPage({
  params,
}: {
  params: Promise<{ symbol: string }>;
}) {
  const { symbol: rawSymbol } = await params;
  const symbol = rawSymbol.toUpperCase();
  const { profile, previewMode } = await requireAuthenticatedProfile();

  let ticker: SharedTicker | null = null;
  let spyPrice: number | null = 548.4;
  let votes: TickerVote[] = [];
  let comments: TickerComment[] = [];
  let news: NewsEvent[] = [];

  if (previewMode) {
    ticker = PREVIEW_TICKERS.find((t) => t.symbol === symbol) ?? null;
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [tickerRes, spyRes, votesRes, commentsRes, newsRes] = await Promise.all([
        supabase.from("shared_tickers").select("*").eq("symbol", symbol).maybeSingle(),
        supabase.from("shared_tickers").select("last_price").eq("symbol", "SPY").maybeSingle(),
        supabase.from("ticker_votes").select("*").eq("symbol", symbol),
        supabase
          .from("ticker_comments")
          .select("*, profiles(display_name, email)")
          .eq("symbol", symbol)
          .order("created_at", { ascending: false }),
        supabase
          .from("news_events")
          .select("*")
          .eq("symbol", symbol)
          .order("published_at", { ascending: false })
          .limit(8),
      ]);
      ticker = (tickerRes.data as SharedTicker | null) ?? null;
      spyPrice = (spyRes.data?.last_price as number | null) ?? null;
      votes = (votesRes.data as TickerVote[] | null) ?? [];
      comments = (commentsRes.data as TickerComment[] | null) ?? [];
      news = (newsRes.data as NewsEvent[] | null) ?? [];
    }
  }

  if (!ticker) {
    notFound();
  }

  const changePct =
    ticker.last_price !== null && ticker.prev_close !== null && ticker.prev_close > 0
      ? ((ticker.last_price - ticker.prev_close) / ticker.prev_close) * 100
      : null;

  const actionLabel =
    ticker.score_breakdown?.action_label || getActionLabel(ticker.conviction_score);
  const card = ticker.beginner_card;
  const peers = ticker.fundamentals?.peers ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-emerald-300"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to Watchlist
          </Link>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-3xl font-bold tracking-tight text-slate-100">{ticker.symbol}</h1>
            <span className="text-lg text-slate-400">
              {ticker.fundamentals?.company_name || ""}
            </span>
            {ticker.tag && <Badge variant="secondary">{ticker.tag}</Badge>}
          </div>
          {ticker.next_earnings_date && (
            <p className="flex items-center gap-1.5 text-xs text-amber-300">
              <Calendar className="h-3.5 w-3.5" />
              Next Earnings: {ticker.next_earnings_date}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <div className="text-right">
            <div className="text-3xl font-bold text-slate-100">
              {formatCurrency(ticker.last_price)}
            </div>
            {changePct !== null && (
              <div
                className={`text-sm font-medium ${
                  changePct >= 0 ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {formatPercent(changePct)} today
                {ticker.extended_price !== null && (
                  <span className="ml-2 text-xs text-slate-400">
                    (Ext: {formatCurrency(ticker.extended_price)})
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900 px-4 py-2.5 text-center">
            <div className="text-[11px] uppercase tracking-wider text-slate-400">
              Conviction Score
            </div>
            <div className="text-2xl font-bold text-slate-100">
              {ticker.conviction_score !== null ? Math.round(ticker.conviction_score) : "—"}
              <span className="text-xs font-normal text-slate-500"> / 100</span>
            </div>
            <span
              className={`mt-1 inline-block rounded-full border px-2 py-0.5 text-[11px] font-medium ${getActionBadgeClasses(
                actionLabel
              )}`}
            >
              {actionLabel}
            </span>
          </div>

          <TryStockModal
            symbol={ticker.symbol}
            livePrice={ticker.last_price}
            spyPrice={spyPrice}
            userId={profile.id}
            previewMode={previewMode}
          />
        </div>
      </div>

      {/* Click-to-Learn Beginner Metric Tooltips */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MetricTooltip
          metric="PE"
          label="P/E Ratio (Click to Learn)"
          value={
            ticker.fundamentals?.pe_ratio !== null && ticker.fundamentals?.pe_ratio !== undefined
              ? `${ticker.fundamentals.pe_ratio.toFixed(1)}x`
              : "—"
          }
        />
        <MetricTooltip
          metric="RSI"
          label="14-Day RSI (Click to Learn)"
          value={ticker.rsi_14 !== null ? ticker.rsi_14.toFixed(1) : "—"}
        />
        <MetricTooltip
          metric="FCF"
          label="Free Cash Flow (Click to Learn)"
          value={formatLargeCurrency(ticker.fundamentals?.free_cash_flow)}
        />
        <MetricTooltip
          metric="MA"
          label="50 / 200-Day MA (Click to Learn)"
          value={`${formatCurrency(ticker.ma_50, 0)} / ${formatCurrency(ticker.ma_200, 0)}`}
        />
      </div>

      {/* Traffic-Light Report Card */}
      <Card>
        <CardHeader>
          <CardTitle>Traffic-Light Report Card</CardTitle>
          <CardDescription>
            Deterministic Python checks across growth, margins, balance sheet safety, and peer valuation.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {LIGHT_LABELS.map(({ key, title }) => {
            const item = ticker.traffic_lights?.[key];
            const status = item?.status ?? "yellow";
            const dotClass =
              status === "green"
                ? "bg-emerald-400 shadow-emerald-400/50"
                : status === "red"
                ? "bg-rose-400 shadow-rose-400/50"
                : "bg-amber-400 shadow-amber-400/50";
            return (
              <div
                key={key}
                className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-2"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-100">{title}</span>
                  <span className={`h-3.5 w-3.5 rounded-full shadow-md ${dotClass}`} />
                </div>
                <p className="text-xs leading-relaxed text-slate-400">
                  {item?.summary || "Hydrating fundamental metrics..."}
                </p>
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* Beginner Company Card ("Explain Like I'm 18") — Cache-First AI JSON */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-emerald-400" />
            Beginner Company Card (&ldquo;Explain Like I&apos;m 18&rdquo;)
          </CardTitle>
          <CardDescription>
            Served strictly from cached PostgreSQL JSON generated by background Gemini Flash-Lite jobs.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 md:grid-cols-3">
            <div className="md:col-span-2 rounded-lg border border-slate-800 bg-slate-950/60 p-4">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-emerald-300 mb-1.5">
                How They Make Money
              </h4>
              <p className="text-sm leading-relaxed text-slate-200">
                {card?.how_they_make_money || "Cached beginner explanation is hydrating."}
              </p>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-4">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                Top Competitors
              </h4>
              <div className="flex flex-wrap gap-1.5">
                {(card?.top_competitors ?? []).length > 0 ? (
                  card.top_competitors?.map((comp) => (
                    <Badge key={comp} variant="secondary">
                      {comp}
                    </Badge>
                  ))
                ) : (
                  <span className="text-xs text-slate-500">Hydrating...</span>
                )}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 p-4">
            <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-rose-300 mb-1">
              <AlertTriangle className="h-3.5 w-3.5" /> Biggest Risk
            </h4>
            <p className="text-sm text-rose-100">
              {card?.biggest_risk || "Check SEC 10-K Item 1A Risk Factors."}
            </p>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-4 space-y-2">
              <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-emerald-300">
                <TrendingUp className="h-3.5 w-3.5" /> Bull Case
              </h4>
              <ul className="space-y-2 text-sm text-slate-200">
                {(card?.bull_case ?? []).map((item, idx) => (
                  <li key={idx} className="flex items-start justify-between gap-2">
                    <span>• {item.point}</span>
                    {item.source_url && (
                      <a
                        href={item.source_url}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 text-emerald-400 hover:underline inline-flex items-center gap-0.5 text-xs"
                      >
                        Source <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </div>

            <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-4 space-y-2">
              <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-amber-300">
                <TrendingDown className="h-3.5 w-3.5" /> Bear Case
              </h4>
              <ul className="space-y-2 text-sm text-slate-200">
                {(card?.bear_case ?? []).map((item, idx) => (
                  <li key={idx} className="flex items-start justify-between gap-2">
                    <span>• {item.point}</span>
                    {item.source_url && (
                      <a
                        href={item.source_url}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 text-amber-300 hover:underline inline-flex items-center gap-0.5 text-xs"
                      >
                        Source <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* $100 Time Machine */}
      <TimeMachineChart symbol={ticker.symbol} series={ticker.fundamentals?.time_machine} />

      {/* Historical Earnings Playbook, Next-Day Range & 12-Month Seasonality */}
      <EarningsPlaybookCard
        symbol={ticker.symbol}
        nextEarningsDate={ticker.next_earnings_date}
        playbook={ticker.fundamentals?.earnings_playbook}
        nextDay={ticker.fundamentals?.next_day_model}
        seasonality={ticker.fundamentals?.monthly_seasonality}
      />

      {/* Peer Comparison Table */}
      <Card>
        <CardHeader>
          <CardTitle>Peer Comparison Table</CardTitle>
          <CardDescription>
            Compare valuation, sales growth, profitability, and debt side-by-side.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-xs uppercase text-slate-400">
                  <th className="py-2.5 pr-4">Company</th>
                  <th className="py-2.5 px-3">P/E</th>
                  <th className="py-2.5 px-3">Rev Growth</th>
                  <th className="py-2.5 px-3">Op Margin</th>
                  <th className="py-2.5 pl-3">Debt / Equity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {peers.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-xs text-slate-500">
                      Peer metrics will populate after background FMP hydration.
                    </td>
                  </tr>
                ) : (
                  peers.map((peer) => (
                    <tr
                      key={peer.symbol}
                      className={peer.symbol === ticker.symbol ? "bg-emerald-500/10" : ""}
                    >
                      <td className="py-2.5 pr-4 font-medium text-slate-100">
                        {peer.symbol}{" "}
                        <span className="text-xs text-slate-400 font-normal">({peer.name})</span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-200">
                        {peer.pe_ratio !== null ? `${peer.pe_ratio.toFixed(1)}x` : "—"}
                      </td>
                      <td className="py-2.5 px-3 text-slate-200">
                        {peer.revenue_growth_pct !== null ? formatPercent(peer.revenue_growth_pct) : "—"}
                      </td>
                      <td className="py-2.5 px-3 text-slate-200">
                        {peer.operating_margin_pct !== null ? `${peer.operating_margin_pct.toFixed(1)}%` : "—"}
                      </td>
                      <td className="py-2.5 pl-3 text-slate-200">
                        {peer.debt_to_equity !== null ? `${peer.debt_to_equity.toFixed(2)}x` : "—"}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {/* Deterministic Conviction Score Breakdown (40/25/20/15) */}
      {ticker.score_breakdown?.sub_scores && (
        <Card>
          <CardHeader>
            <CardTitle>How the Conviction Score Is Built (Deterministic 40 / 25 / 20 / 15)</CardTitle>
            <CardDescription>
              Computed strictly in Python—never guessed by an LLM. Urgent risks in the last 14 days
              ({ticker.score_breakdown.urgent_risks_14d ?? 0}) automatically penalize the News &amp; Risk score.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {(
              [
                { key: "fundamentals", label: "Fundamentals", weight: "40%" },
                { key: "technicals", label: "Technicals", weight: "25%" },
                { key: "valuation", label: "Valuation vs Peers", weight: "20%" },
                { key: "news", label: "News & Risk", weight: "15%" },
              ] as const
            ).map(({ key, label, weight }) => {
              const val = ticker.score_breakdown.sub_scores?.[key] ?? 0;
              return (
                <div
                  key={key}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 space-y-2"
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">{label}</span>
                    <span className="text-slate-400">{weight}</span>
                  </div>
                  <div className="text-lg font-bold text-slate-100">{Math.round(val)} / 100</div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full ${
                        val >= 70 ? "bg-emerald-500" : val >= 45 ? "bg-amber-400" : "bg-rose-500"
                      }`}
                      style={{ width: `${Math.min(100, Math.max(0, val))}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* Always-visible Live News & Risk Alerts Feed (Supabase Realtime) */}
      <TickerNewsFeed
        symbol={ticker.symbol}
        initialNews={news}
        previewMode={previewMode}
      />

      {/* Friend Voting & Bull/Bear Comments */}
      <TickerCollaboration
        symbol={ticker.symbol}
        profile={profile}
        initialVotes={votes}
        initialComments={comments}
        previewMode={previewMode}
      />
    </div>
  );
}
