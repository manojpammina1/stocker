import type { Metadata } from "next";
import "./globals.css";
import { Navbar } from "@/components/navbar";
import { getCurrentProfile } from "@/lib/supabase/auth";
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

  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased">
        <TooltipProvider delayDuration={150}>
          <Navbar profile={profile} previewMode={previewMode} />
          <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">{children}</main>
        </TooltipProvider>
      </body>
    </html>
  );
}
