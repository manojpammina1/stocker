import { AlertTriangle, BellRing, Newspaper, ShieldCheck, Sparkles } from "lucide-react";
import { requireAuthenticatedProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { NewsEvent } from "@/lib/types";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { TickerNewsFeed } from "@/components/ticker-news-feed";

export const dynamic = "force-dynamic";

export default async function NewsAlertsPage() {
  const { previewMode } = await requireAuthenticatedProfile();

  let news: NewsEvent[] = [];
  if (!previewMode) {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const { data } = await supabase
        .from("news_events")
        .select("*")
        .order("published_at", { ascending: false })
        .limit(100);
      news = (data as NewsEvent[] | null) ?? [];
    }
  }

  const urgentCount = news.filter((n) => n.category === "urgent_risk").length;
  const catalystCount = news.filter((n) => n.category === "catalyst").length;
  const noiseCount = news.filter((n) => n.category === "noise").length;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight text-slate-100">
          <Newspaper className="h-6 w-6 text-emerald-400" />
          Live News &amp; Risk Alerts
        </h1>
        <p className="text-sm text-slate-400">
          24/7 Finnhub headlines automatically triaged every 15 minutes by Gemini Flash-Lite so you
          spot real risks and catalysts without drowning in clickbait.
        </p>
      </div>

      {/* Live Triage Summary KPIs */}
      <div className="grid gap-4 sm:grid-cols-3">
        <Card className="border-rose-500/25">
          <CardHeader className="pb-3">
            <CardDescription className="flex items-center gap-1.5 text-rose-300">
              <AlertTriangle className="h-3.5 w-3.5" /> Urgent Risks (Severity 7–10)
            </CardDescription>
            <CardTitle className="text-2xl text-rose-300">{urgentCount}</CardTitle>
            <p className="text-xs text-slate-400">
              Triggers immediate Discord/Email alerts &amp; lowers Conviction Score.
            </p>
          </CardHeader>
        </Card>

        <Card className="border-emerald-500/25">
          <CardHeader className="pb-3">
            <CardDescription className="flex items-center gap-1.5 text-emerald-300">
              <Sparkles className="h-3.5 w-3.5" /> Business Catalysts
            </CardDescription>
            <CardTitle className="text-2xl text-emerald-300">{catalystCount}</CardTitle>
            <p className="text-xs text-slate-400">
              Material deals, earnings beats, product launches, or guidance raises.
            </p>
          </CardHeader>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardDescription className="flex items-center gap-1.5 text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5" /> Noise Filtered Out
            </CardDescription>
            <CardTitle className="text-2xl text-slate-200">{noiseCount}</CardTitle>
            <p className="text-xs text-slate-400">
              Routine market chatter &amp; clickbait safely separated from real signals.
            </p>
          </CardHeader>
        </Card>
      </div>

      {/* Active 24/7 Alert Rules Strip */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3 text-xs text-slate-300">
        <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-300 mr-1">
          <BellRing className="h-3.5 w-3.5" /> Active 24/7 Discord Alert Rules:
        </span>
        <Badge variant="danger">Urgent Risk &ge; 7/10</Badge>
        <Badge variant="warning">Regular Drop &le; -5%</Badge>
        <Badge variant="warning">Pre / After-Hours Drop &le; -3%</Badge>
        <Badge variant="secondary">Earnings &le; 48h (Held / Sandbox)</Badge>
        <Badge variant="success">Daily 9:00 AM ET Health Ping</Badge>
      </div>

      {/* Interactive Realtime News Feed */}
      <TickerNewsFeed
        initialNews={news}
        previewMode={previewMode}
        title="All Tracked Ticker Headlines"
        description="Filter by category or click any stock badge below to focus on a single company. Updates automatically in real time."
      />
    </div>
  );
}
