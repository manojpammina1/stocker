"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ExternalLink, Newspaper, ShieldAlert, Sparkles } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { NewsEvent } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

interface TickerNewsFeedProps {
  symbol?: string;
  initialNews: NewsEvent[];
  previewMode: boolean;
  title?: string;
  description?: string;
}

export function TickerNewsFeed({
  symbol,
  initialNews,
  previewMode,
  title,
  description,
}: TickerNewsFeedProps) {
  const [items, setItems] = useState<NewsEvent[]>(initialNews);
  const [filter, setFilter] = useState<"all" | "urgent_risk" | "catalyst" | "noise">("all");
  const [selectedSymbol, setSelectedSymbol] = useState<string>("ALL");

  useEffect(() => {
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const channelName = symbol ? `news-feed-${symbol}` : "news-feed-all";
    const filterExpr = symbol ? `symbol=eq.${symbol}` : undefined;

    const channel = supabase
      .channel(channelName)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "news_events",
          ...(filterExpr ? { filter: filterExpr } : {}),
        },
        (payload) => {
          const added = payload.new as NewsEvent;
          setItems((prev) => [added, ...prev.filter((i) => i.id !== added.id)].slice(0, 100));
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [symbol, previewMode]);

  const availableSymbols = useMemo(() => {
    if (symbol) return [];
    return Array.from(new Set(items.map((i) => i.symbol))).sort();
  }, [items, symbol]);

  const symbolScoped = useMemo(() => {
    if (symbol || selectedSymbol === "ALL") return items;
    return items.filter((i) => i.symbol === selectedSymbol);
  }, [items, symbol, selectedSymbol]);

  const filtered = symbolScoped.filter((item) =>
    filter === "all" ? true : item.category === filter
  );

  const counts = {
    urgent_risk: symbolScoped.filter((i) => i.category === "urgent_risk").length,
    catalyst: symbolScoped.filter((i) => i.category === "catalyst").length,
    noise: symbolScoped.filter((i) => i.category === "noise").length,
  };

  return (
    <Card>
      <CardHeader className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-amber-400" />
              {title || (symbol ? `${symbol} Live News & Risk Alerts` : "Live News & Risk Radar")}
            </CardTitle>
            <CardDescription>
              {description ||
                "Every headline is polled from Finnhub every 15 minutes and triaged by Gemini Flash-Lite into Urgent Risk (7–10 triggers Discord/Email/Push), Catalyst, or Noise."}
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { key: "all", label: `All (${symbolScoped.length})` },
                { key: "urgent_risk", label: `Urgent Risk (${counts.urgent_risk})` },
                { key: "catalyst", label: `Catalyst (${counts.catalyst})` },
                { key: "noise", label: `Noise (${counts.noise})` },
              ] as const
            ).map((tab) => (
              <Button
                key={tab.key}
                size="sm"
                variant={filter === tab.key ? "default" : "outline"}
                onClick={() => setFilter(tab.key)}
              >
                {tab.label}
              </Button>
            ))}
          </div>
        </div>

        {!symbol && availableSymbols.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="text-xs text-slate-400 mr-1">Filter by stock:</span>
            <Button
              size="sm"
              variant={selectedSymbol === "ALL" ? "secondary" : "ghost"}
              onClick={() => setSelectedSymbol("ALL")}
              className="h-7 px-2.5 text-xs"
            >
              All Stocks
            </Button>
            {availableSymbols.map((sym) => (
              <Button
                key={sym}
                size="sm"
                variant={selectedSymbol === sym ? "secondary" : "ghost"}
                onClick={() => setSelectedSymbol(sym)}
                className="h-7 px-2.5 text-xs"
              >
                {sym}
              </Button>
            ))}
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {filtered.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-800 bg-slate-950/60 p-6 text-center space-y-2">
            <Newspaper className="mx-auto h-6 w-6 text-slate-500" />
            <p className="text-sm font-medium text-slate-200">
              {symbolScoped.length === 0
                ? "Listening for live Finnhub news & risk alerts..."
                : `No "${filter}" headlines in the current window.`}
            </p>
            <p className="text-xs text-slate-400 max-w-lg mx-auto">
              Once your 24/7 worker (<code>apps/worker</code>) is running with your Finnhub and
              Gemini keys, triaged headlines and severity 7–10 risk alerts stream in here
              automatically via Supabase Realtime.
            </p>
          </div>
        ) : (
          filtered.map((item) => (
            <div
              key={item.id}
              className={`rounded-lg border p-3.5 text-sm space-y-1.5 ${
                item.category === "urgent_risk"
                  ? "border-rose-500/35 bg-rose-500/10"
                  : item.category === "catalyst"
                  ? "border-emerald-500/25 bg-emerald-500/5"
                  : "border-slate-800 bg-slate-950/70"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {!symbol && (
                    <Link
                      href={`/ticker/${item.symbol}`}
                      className="font-bold text-slate-100 hover:text-emerald-300"
                    >
                      {item.symbol}
                    </Link>
                  )}
                  <Badge
                    variant={
                      item.category === "urgent_risk"
                        ? "danger"
                        : item.category === "catalyst"
                        ? "success"
                        : "secondary"
                    }
                  >
                    {item.category === "urgent_risk" && (
                      <AlertTriangle className="mr-1 h-3 w-3" />
                    )}
                    {item.category === "catalyst" && <Sparkles className="mr-1 h-3 w-3" />}
                    {item.category} · {item.severity_score}/10
                  </Badge>
                  {item.alert_sent && <Badge variant="warning">Emergency Alert Sent</Badge>}
                </div>
                <span className="text-xs text-slate-400">
                  {item.source || "Finnhub"} · {new Date(item.published_at).toLocaleString()}
                </span>
              </div>
              <a
                href={item.url || "#"}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-slate-100 hover:text-emerald-300 inline-flex items-center gap-1"
              >
                {item.headline}
                {item.url && <ExternalLink className="h-3 w-3 shrink-0 text-slate-400" />}
              </a>
              {item.ai_summary && (
                <p className="text-xs leading-relaxed text-slate-300">{item.ai_summary}</p>
              )}
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
