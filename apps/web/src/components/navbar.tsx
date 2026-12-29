"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Activity,
  BookmarkCheck,
  Briefcase,
  Calculator,
  Compass,
  FlaskConical,
  LayoutDashboard,
  LogOut,
  Newspaper,
  ShieldCheck,
} from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { Profile } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NotificationsBell } from "@/components/notifications-bell";
import { OnlinePresenceWidget } from "@/components/online-presence-widget";
import { cn } from "@/lib/utils";

interface NavbarProps {
  profile: Profile | null;
  previewMode: boolean;
}

export function Navbar({ profile, previewMode }: NavbarProps) {
  const pathname = usePathname();
  const router = useRouter();

  const links = [
    { href: "/playbook", label: "Quick View", icon: BookmarkCheck, ownerOnly: false },
    { href: "/strategy", label: "Monthly Plan", icon: Calculator, ownerOnly: false },
    { href: "/dashboard", label: "Suggestion List", icon: LayoutDashboard, ownerOnly: false },
    { href: "/discover", label: "Top 50 & Radar", icon: Compass, ownerOnly: false },
    { href: "/news", label: "News & Alerts", icon: Newspaper, ownerOnly: false },
    { href: "/sandbox", label: "90d Sandbox Lab", icon: FlaskConical, ownerOnly: false },
    { href: "/portfolio", label: "2027 Portfolio", icon: Briefcase, ownerOnly: true },
    { href: "/validation", label: "Validation", icon: ShieldCheck, ownerOnly: true },
  ];

  const visibleLinks = profile
    ? links.filter((l) => !l.ownerOnly || profile.role === "owner")
    : [];

  async function handleSignOut() {
    const supabase = createBrowserSupabaseClient();
    if (supabase) {
      await supabase.auth.signOut();
    }
    router.push("/login");
    router.refresh();
  }

  return (
    <header className="sticky top-0 z-40 border-b border-slate-800 bg-slate-950/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-6">
          <Link href="/strategy" className="flex items-center gap-2 font-bold text-slate-100">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
              <Activity className="h-4 w-4" />
            </span>
            <span className="text-lg tracking-tight">Stocker</span>
          </Link>

          {visibleLinks.length > 0 && (
            <nav className="hidden md:flex items-center gap-1">
              {visibleLinks.map((link) => {
                const Icon = link.icon;
                const active = pathname === link.href || pathname.startsWith(`${link.href}/`);
                return (
                  <Link
                    key={link.href}
                    href={link.href}
                    className={cn(
                      "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
                      active
                        ? "bg-slate-800 text-emerald-300"
                        : "text-slate-400 hover:bg-slate-900 hover:text-slate-100"
                    )}
                  >
                    <Icon className="h-4 w-4" />
                    {link.label}
                  </Link>
                );
              })}
            </nav>
          )}
        </div>

        <div className="flex items-center gap-2 sm:gap-3">
          {previewMode && (
            <Badge variant="warning" className="hidden sm:inline-flex">
              Local Preview Mode
            </Badge>
          )}
          {profile && (
            <>
              <OnlinePresenceWidget profile={profile} previewMode={previewMode} />
              <NotificationsBell previewMode={previewMode} />
              <div className="hidden sm:flex items-center gap-2 text-xs text-slate-400">
                <span>{profile.display_name || profile.email}</span>
                <Badge variant={profile.role === "owner" ? "success" : "secondary"}>
                  {profile.role}
                </Badge>
              </div>
              {!previewMode && (
                <Button variant="ghost" size="sm" onClick={handleSignOut}>
                  <LogOut className="h-4 w-4" />
                  <span className="hidden sm:inline">Sign Out</span>
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Mobile navigation bar so friends on phones can navigate effortlessly */}
      {visibleLinks.length > 0 && (
        <nav className="flex md:hidden items-center gap-1 overflow-x-auto border-t border-slate-800/80 px-3 py-2">
          {visibleLinks.map((link) => {
            const Icon = link.icon;
            const active = pathname === link.href || pathname.startsWith(`${link.href}/`);
            return (
              <Link
                key={link.href}
                href={link.href}
                className={cn(
                  "flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-slate-800 text-emerald-300"
                    : "text-slate-400 hover:bg-slate-900 hover:text-slate-100"
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {link.label}
              </Link>
            );
          })}
        </nav>
      )}
    </header>
  );
}
