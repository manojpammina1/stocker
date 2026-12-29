"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Bell, ExternalLink, Sparkles } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { NewsEvent } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

interface NotificationsBellProps {
  previewMode: boolean;
}

export function NotificationsBell({ previewMode }: NotificationsBellProps) {
  const [events, setEvents] = useState<NewsEvent[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    let active = true;
    async function loadRecent() {
      const { data } = await supabase!
        .from("news_events")
        .select("*")
        .in("category", ["urgent_risk", "catalyst"])
        .order("published_at", { ascending: false })
        .limit(20);
      if (active && data) {
        setEvents(data as NewsEvent[]);
      }
    }
    loadRecent();

    const channel = supabase
      .channel("navbar-news-notifications")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "news_events" },
        (payload) => {
          const item = payload.new as NewsEvent;
          if (item.category === "urgent_risk" || item.category === "catalyst") {
            setEvents((prev) => [item, ...prev.filter((e) => e.id !== item.id)].slice(0, 20));
          }
        }
      )
      .subscribe();

    return () => {
      active = false;
      supabase.removeChannel(channel);
    };
  }, [previewMode]);

  const urgentCount = events.filter((e) => e.category === "urgent_risk").length;
  const totalCount = events.length;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative"
          aria-label="Live News & Risk Notifications"
        >
          <Bell className="h-4 w-4 text-slate-300" />
          {totalCount > 0 && (
            <span
              className={`absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold text-slate-950 ${
                urgentCount > 0 ? "bg-rose-400" : "bg-emerald-400"
              }`}
            >
              {totalCount > 9 ? "9+" : totalCount}
            </span>
          )}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-emerald-400" />
            Live News &amp; Risk Notifications
          </DialogTitle>
          <DialogDescription>
            Breaking market wire &amp; ticker risks triaged every 5 minutes (Finnhub Live Wire +
            Gemini Flash-Lite), plus real-time WebSocket price-drop alerts.
          </DialogDescription>
        </DialogHeader>

        {events.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-700 bg-slate-950/70 p-6 text-center space-y-2">
            <p className="text-sm font-medium text-slate-200">No urgent risks or catalysts yet</p>
            <p className="text-xs text-slate-400">
              Once <code>apps/worker</code> runs with your Finnhub &amp; Gemini API keys, every
              triaged headline and severity 7–10 risk alert appears here automatically in real time.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5 max-h-[60vh] overflow-y-auto pr-1">
            {events.map((item) => (
              <div
                key={item.id}
                className={`rounded-lg border p-3 text-sm space-y-1.5 ${
                  item.category === "urgent_risk"
                    ? "border-rose-500/35 bg-rose-500/10"
                    : "border-emerald-500/25 bg-emerald-500/5"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Link
                      href={`/ticker/${item.symbol}`}
                      onClick={() => setOpen(false)}
                      className="font-bold text-slate-100 hover:text-emerald-300"
                    >
                      {item.symbol}
                    </Link>
                    <Badge variant={item.category === "urgent_risk" ? "danger" : "success"}>
                      {item.category === "urgent_risk" ? (
                        <AlertTriangle className="mr-1 h-3 w-3" />
                      ) : (
                        <Sparkles className="mr-1 h-3 w-3" />
                      )}
                      {item.category} · {item.severity_score}/10
                    </Badge>
                    {item.alert_sent && <Badge variant="warning">Alert Sent</Badge>}
                  </div>
                  <div className="text-right text-[11px] text-slate-400">
                    <div>Published: {new Date(item.published_at).toLocaleString()}</div>
                    {item.created_at &&
                      Math.abs(
                        new Date(item.created_at).getTime() - new Date(item.published_at).getTime()
                      ) >
                        5 * 60 * 1000 && (
                        <div className="text-[10px] text-slate-500">
                          {item.alert_sent ? "Alerted" : "Detected"}:{" "}
                          {new Date(item.created_at).toLocaleTimeString()}
                        </div>
                      )}
                  </div>
                </div>
                <p className="font-medium text-slate-100">{item.headline}</p>
                {item.ai_summary && (
                  <p className="text-xs text-slate-300 leading-relaxed">{item.ai_summary}</p>
                )}
                {item.url && (
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:underline"
                  >
                    Read source ({item.source || "Article"}) <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
