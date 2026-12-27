"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  AlertTriangle,
  Bell,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Flame,
  Radio,
  Sparkles,
  X,
} from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { MarketRadarEvent, NewsEvent } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

interface LiveNewsSidebarProps {
  initialNews: NewsEvent[];
  initialRadar: MarketRadarEvent[];
  previewMode: boolean;
}

type FeedFilter = "important" | "urgent_risk" | "catalyst" | "radar" | "all";

interface UnifiedAlertItem {
  id: string;
  symbol: string | null;
  headline: string;
  aiSummary: string | null;
  source: string | null;
  url: string | null;
  publishedAt: string;
  category: "urgent_risk" | "catalyst" | "noise";
  severityScore: number;
  kind: "watchlist_news" | "market_radar";
  eventKind?: string;
  changePct?: number | null;
  alertSent?: boolean;
}

function relativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function LiveNewsSidebar({
  initialNews,
  initialRadar,
  previewMode,
}: LiveNewsSidebarProps) {
  const pathname = usePathname();
  const [news, setNews] = useState<NewsEvent[]>(initialNews);
  const [radar, setRadar] = useState<MarketRadarEvent[]>(initialRadar);
  const [filter, setFilter] = useState<FeedFilter>("important");
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  // Auto-hide on auth pages and the dedicated full-screen /news page
  const hiddenRoute =
    pathname === "/login" ||
    pathname === "/set-password" ||
    pathname === "/news";

  useEffect(() => {
    if (previewMode || hiddenRoute) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const channel = supabase
      .channel("right-rail-live-alerts")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "news_events" },
        (payload) => {
          const item = payload.new as NewsEvent;
          setNews((prev) => {
            if (prev.some((n) => n.id === item.id || n.external_id === item.external_id)) {
              return prev;
            }
            return [item, ...prev].slice(0, 40);
          });
        }
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "market_radar_events" },
        (payload) => {
          const item = payload.new as MarketRadarEvent;
          setRadar((prev) => {
            if (prev.some((r) => r.id === item.id || r.external_id === item.external_id)) {
              return prev;
            }
            return [item, ...prev].slice(0, 25);
          });
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [previewMode, hiddenRoute]);

  const unified = useMemo<UnifiedAlertItem[]>(() => {
    const fromNews: UnifiedAlertItem[] = news.map((n) => ({
      id: `n:${n.id}`,
      symbol: n.symbol,
      headline: n.headline,
      aiSummary: n.ai_summary,
      source: n.source,
      url: n.url,
      publishedAt: n.published_at,
      category: n.category,
      severityScore: n.severity_score,
      kind: "watchlist_news",
      alertSent: n.alert_sent,
    }));

    const fromRadar: UnifiedAlertItem[] = radar.map((r) => ({
      id: `r:${r.id}`,
      symbol: r.symbol,
      headline: r.headline,
      aiSummary: r.ai_summary,
      source: r.source,
      url: r.url,
      publishedAt: r.published_at,
      category: r.category,
      severityScore: r.severity_score,
      kind: "market_radar",
      eventKind: r.event_kind,
      changePct: r.change_pct,
    }));

    return [...fromNews, ...fromRadar].sort(
      (a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()
    );
  }, [news, radar]);

  const urgentCount = unified.filter((i) => i.category === "urgent_risk").length;
  const catalystCount = unified.filter((i) => i.category === "catalyst").length;

  const filteredItems = useMemo(() => {
    if (filter === "important") {
      const nonNoise = unified.filter((i) => i.category !== "noise");
      return nonNoise.length > 0 ? nonNoise : unified;
    }
    if (filter === "urgent_risk") {
      return unified.filter((i) => i.category === "urgent_risk");
    }
    if (filter === "catalyst") {
      return unified.filter((i) => i.category === "catalyst");
    }
    if (filter === "radar") {
      return unified.filter((i) => i.kind === "market_radar");
    }
    return unified;
  }, [unified, filter]);

  if (hiddenRoute) return null;

  const panelBody = (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="border-b border-slate-800 px-4 py-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
            </span>
            <h2 className="text-sm font-bold tracking-tight text-slate-100">
              Live News &amp; Risk Feed
            </h2>
          </div>

          <div className="flex items-center gap-1.5">
            <Link
              href="/news"
              className="text-[11px] font-medium text-emerald-400 hover:underline"
            >
              Full Page
            </Link>
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              title="Collapse right panel"
              className="hidden lg:inline-flex rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              title="Close drawer"
              className="inline-flex lg:hidden rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Filter Pills */}
        <div className="flex flex-wrap gap-1">
          {[
            { key: "important" as const, label: `Signals (${urgentCount + catalystCount})` },
            { key: "urgent_risk" as const, label: `Urgent (${urgentCount})` },
            { key: "catalyst" as const, label: `Catalyst (${catalystCount})` },
            { key: "radar" as const, label: "Movers" },
            { key: "all" as const, label: "All" },
          ].map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setFilter(tab.key)}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                filter === tab.key
                  ? tab.key === "urgent_risk"
                    ? "border-rose-500/60 bg-rose-500/15 text-rose-300"
                    : "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                  : "border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-200"
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable Feed */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2.5">
        {filteredItems.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-800 p-5 text-center text-xs text-slate-500">
            No items in this filter yet. Your 24/7 cloud worker scans news every 15m and market movers every 2h.
          </div>
        ) : (
          filteredItems.map((item) => {
            const isUrgent = item.category === "urgent_risk";
            const isCatalyst = item.category === "catalyst";
            const isRadar = item.kind === "market_radar";

            return (
              <div
                key={item.id}
                className={cn(
                  "rounded-lg border p-3 space-y-1.5 transition-colors",
                  isUrgent
                    ? "border-rose-500/35 bg-rose-500/10"
                    : isRadar
                    ? "border-amber-500/25 bg-amber-500/5"
                    : isCatalyst
                    ? "border-sky-500/25 bg-sky-500/5"
                    : "border-slate-800/80 bg-slate-900/50"
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.symbol && (
                      <Link
                        href={item.kind === "watchlist_news" ? `/ticker/${item.symbol}` : "/discover"}
                        className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] font-bold text-slate-100 hover:text-emerald-300"
                      >
                        {item.symbol}
                      </Link>
                    )}
                    <Badge
                      variant={isUrgent ? "danger" : isCatalyst ? "success" : "secondary"}
                      className="text-[10px] px-1.5 py-0"
                    >
                      {isUrgent && <AlertTriangle className="mr-1 h-2.5 w-2.5" />}
                      {isRadar && !isUrgent && <Flame className="mr-1 h-2.5 w-2.5" />}
                      {!isRadar && isCatalyst && <Sparkles className="mr-1 h-2.5 w-2.5" />}
                      {isUrgent
                        ? `Risk ${item.severityScore}/10`
                        : isRadar
                        ? "Mover"
                        : isCatalyst
                        ? "Catalyst"
                        : "Noise"}
                    </Badge>
                    {item.alertSent && (
                      <span className="text-[10px] font-semibold text-rose-300">Discord Sent</span>
                    )}
                  </div>
                  <span className="shrink-0 text-[10px] text-slate-500">
                    {relativeTime(item.publishedAt)}
                  </span>
                </div>

                <div className="text-xs font-semibold leading-snug text-slate-100">
                  {item.headline}
                </div>

                {item.aiSummary && (
                  <p className="text-[11px] leading-relaxed text-slate-300/90">
                    {item.aiSummary}
                  </p>
                )}

                <div className="flex items-center justify-between pt-0.5 text-[10px] text-slate-500">
                  <span className="truncate max-w-[160px]">{item.source || "Live Feed"}</span>
                  {item.url && (
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-0.5 text-emerald-400 hover:underline"
                    >
                      Read <ExternalLink className="h-2.5 w-2.5" />
                    </a>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Footer status */}
      <div className="border-t border-slate-800 px-4 py-2 text-[11px] text-slate-500 flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5">
          <Radio className="h-3 w-3 text-emerald-400" />
          Supabase Realtime active
        </span>
        <span>24/7 Discord armed</span>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Always-Open Right Sidebar */}
      {collapsed ? (
        <aside className="hidden lg:flex sticky top-16 h-[calc(100vh-4rem)] w-11 shrink-0 flex-col items-center border-l border-slate-800 bg-slate-950 py-4 gap-3">
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            title="Expand Live News & Risk Feed"
            className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-emerald-400 hover:bg-slate-800"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
          </span>
          {urgentCount > 0 && (
            <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-bold text-rose-300">
              {urgentCount}
            </span>
          )}
        </aside>
      ) : (
        <aside className="hidden lg:flex sticky top-16 h-[calc(100vh-4rem)] w-80 xl:w-96 shrink-0 flex-col border-l border-slate-800 bg-slate-950/95">
          {panelBody}
        </aside>
      )}

      {/* Mobile Floating Button + Slide-Over Drawer */}
      <button
        type="button"
        onClick={() => setMobileOpen(true)}
        className="fixed bottom-4 right-4 z-40 inline-flex lg:hidden items-center gap-2 rounded-full border border-emerald-500/40 bg-slate-900/95 px-4 py-2.5 text-xs font-semibold text-slate-100 shadow-lg backdrop-blur"
      >
        <Bell className="h-3.5 w-3.5 text-emerald-400" />
        Live News &amp; Risks
        {urgentCount > 0 && (
          <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white">
            {urgentCount}
          </span>
        )}
      </button>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 lg:hidden">
          <div className="h-full w-80 max-w-[90vw] border-l border-slate-800 bg-slate-950 shadow-2xl">
            {panelBody}
          </div>
        </div>
      )}
    </>
  );
}
