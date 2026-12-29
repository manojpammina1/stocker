import type { Metadata } from "next";
import "./globals.css";
import { Navbar } from "@/components/navbar";
import { LiveNewsSidebar } from "@/components/live-news-sidebar";
import { getCurrentProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { MarketRadarEvent, NewsEvent } from "@/lib/types";
import { TooltipProvider } from "@/components/ui/tooltip";

export const metadata: Metadata = {
  title: "Stocker — Real-Time Stock Research, Risk Alerts & Swing Sandbox",
  description:
    "Stocker: beginner-friendly real-time stock research, 24/7 emergency risk alerts, friend swing sandbox, and private 2027 Core-Satellite portfolio tracker.",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const { profile, previewMode } = await getCurrentProfile();

  let initialNews: NewsEvent[] = [];
  let initialRadar: MarketRadarEvent[] = [];

  if (profile && !previewMode) {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const [newsRes, radarRes] = await Promise.all([
        supabase
          .from("news_events")
          .select("*")
          .order("published_at", { ascending: false })
          .limit(30),
        supabase
          .from("market_radar_events")
          .select("*")
          .order("published_at", { ascending: false })
          .limit(15),
      ]);
      initialNews = (newsRes.data as NewsEvent[] | null) ?? [];
      initialRadar = (radarRes.data as MarketRadarEvent[] | null) ?? [];
    }
  }

  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased">
        <TooltipProvider delayDuration={150}>
          <Navbar profile={profile} previewMode={previewMode} />
          <div className="flex min-h-[calc(100vh-4rem)] w-full">
            <main className="min-w-0 flex-1 px-4 py-6 sm:px-6 flex flex-col justify-between">
              <div className="mx-auto w-full max-w-6xl">{children}</div>
              <footer className="mx-auto mt-10 w-full max-w-6xl border-t border-slate-800/80 pt-4 pb-2 text-[11px] leading-relaxed text-slate-500">
                <p>
                  <strong className="text-slate-400">Educational &amp; Personal Research Disclaimer:</strong>{" "}
                  Stocker is a private, non-commercial personal research and paper-trading tool —{" "}
                  <strong>not</strong> a registered investment adviser, broker-dealer, or automated
                  trading service. All scores, ratings (&ldquo;Strong Add&rdquo;, &ldquo;BUY ZONE&rdquo;,
                  &ldquo;12–1 Momentum&rdquo;, &ldquo;Model Signal&rdquo;), limit-price references, and AI
                  news summaries are deterministic/automated educational outputs only —{" "}
                  <strong>not</strong> financial, investment, legal, or tax advice, and not a
                  solicitation to buy or sell any security. All brokerage trades are self-directed and
                  executed manually by you; 366-day holding and 30-day wash-sale indicators are
                  informational estimates only (consult a licensed CPA/tax professional). Investing
                  involves risk of loss, and past performance does not guarantee future results.
                  Market data and filings are displayed for personal non-commercial reference via
                  Finnhub, Twelve Data, Financial Modeling Prep, and public U.S. SEC EDGAR filings.
                </p>
              </footer>
            </main>
            {profile && (
              <LiveNewsSidebar
                initialNews={initialNews}
                initialRadar={initialRadar}
                previewMode={previewMode}
              />
            )}
          </div>
        </TooltipProvider>
      </body>
    </html>
  );
}
