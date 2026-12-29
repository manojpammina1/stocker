"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { AlertTriangle, Eye, ShieldCheck, Users } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { Profile } from "@/lib/types";
import { Badge } from "@/components/ui/badge";

interface PresencePayload {
  sessionId: string;
  role: "owner" | "friend";
  label: string;
  page: string;
  joinedAt: string;
}

interface OnlinePresenceWidgetProps {
  profile: Profile;
  previewMode: boolean;
}

function getOrCreateSessionId(): string {
  if (typeof window === "undefined") return "ssr";
  try {
    const key = "stocker_presence_sid_v1";
    const existing = window.sessionStorage.getItem(key);
    if (existing) return existing;
    const created =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    window.sessionStorage.setItem(key, created);
    return created;
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

/**
 * Joins Supabase Realtime Presence for every authenticated browser session.
 * - Friends participate silently (zero telemetry UI shown to friends).
 * - Owner sees a live "N online" indicator in the navbar with breakdown of active
 *   owner vs. friend-guest tabs, active pages, and an alert if guests >= 5.
 * Uses ONLY the public anon/publishable key (Hard Constraint #5).
 */
export function OnlinePresenceWidget({ profile, previewMode }: OnlinePresenceWidgetProps) {
  const pathname = usePathname();
  const isOwner = profile.role === "owner";
  const [onlineUsers, setOnlineUsers] = useState<PresencePayload[]>([]);
  const [open, setOpen] = useState(false);
  const channelRef = useRef<ReturnType<NonNullable<ReturnType<typeof createBrowserSupabaseClient>>["channel"]> | null>(
    null
  );
  const sessionIdRef = useRef<string>("");
  const joinedAtRef = useRef<string>(new Date().toISOString());
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (previewMode) {
      if (isOwner) {
        setOnlineUsers([
          {
            sessionId: "preview-owner",
            role: "owner",
            label: profile.display_name || "Owner",
            page: pathname || "/playbook",
            joinedAt: joinedAtRef.current,
          },
        ]);
      }
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const sid = getOrCreateSessionId();
    sessionIdRef.current = sid;

    const channel = supabase.channel("stocker-live-presence", {
      config: { presence: { key: sid } },
    });
    channelRef.current = channel;

    const syncState = () => {
      const state = channel.presenceState<PresencePayload>();
      const flattened: PresencePayload[] = [];
      for (const key of Object.keys(state)) {
        const metas = state[key];
        if (metas && metas.length > 0) {
          flattened.push(metas[metas.length - 1]);
        }
      }
      setOnlineUsers(flattened);
    };

    channel
      .on("presence", { event: "sync" }, syncState)
      .on("presence", { event: "join" }, syncState)
      .on("presence", { event: "leave" }, syncState)
      .subscribe(async (status) => {
        if (status === "SUBSCRIBED") {
          await channel.track({
            sessionId: sid,
            role: profile.role,
            label:
              profile.role === "owner"
                ? profile.display_name || "Owner (You)"
                : "Friend Guest",
            page: pathname || "/playbook",
            joinedAt: joinedAtRef.current,
          } satisfies PresencePayload);
        }
      });

    return () => {
      channelRef.current = null;
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewMode, profile.role, profile.display_name]);

  // Update tracked page path whenever user navigates between routes
  useEffect(() => {
    const channel = channelRef.current;
    if (!channel || previewMode || !sessionIdRef.current) return;
    channel.track({
      sessionId: sessionIdRef.current,
      role: profile.role,
      label:
        profile.role === "owner"
          ? profile.display_name || "Owner (You)"
          : "Friend Guest",
      page: pathname || "/playbook",
      joinedAt: joinedAtRef.current,
    } satisfies PresencePayload);
  }, [pathname, previewMode, profile.role, profile.display_name]);

  // Close popover on outside click
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const { totalOnline, friendCount, ownerCount } = useMemo(() => {
    const friends = onlineUsers.filter((u) => u.role !== "owner").length;
    const owners = onlineUsers.filter((u) => u.role === "owner").length;
    return {
      totalOnline: Math.max(1, onlineUsers.length),
      friendCount: friends,
      ownerCount: owners,
    };
  }, [onlineUsers]);

  // Friends track presence silently — never show the owner monitor pill to friends
  if (!isOwner) return null;

  const highGuestTraffic = friendCount >= 5;

  return (
    <div ref={panelRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors ${
          highGuestTraffic
            ? "border-amber-500/50 bg-amber-500/15 text-amber-300 hover:bg-amber-500/20"
            : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
        }`}
        title="Owner-only live active users monitor"
      >
        <span
          className={`h-2 w-2 rounded-full ${
            highGuestTraffic ? "bg-amber-400 animate-ping" : "bg-emerald-400 animate-pulse"
          }`}
        />
        <span>{totalOnline} online</span>
        {friendCount > 0 && (
          <span className="hidden sm:inline text-[11px] text-slate-300">
            ({friendCount} {friendCount === 1 ? "guest" : "guests"})
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 rounded-xl border border-slate-800 bg-slate-950 p-3.5 shadow-2xl z-50 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-100">
              <Users className="h-3.5 w-3.5 text-emerald-400" />
              Live Active Sessions (Owner Only)
            </div>
            <Badge variant={highGuestTraffic ? "warning" : "success"} className="text-[10px]">
              {totalOnline} Live
            </Badge>
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2">
              <div className="text-[10px] uppercase text-slate-400">Your Sessions</div>
              <div className="text-base font-bold text-emerald-300">{ownerCount}</div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2">
              <div className="text-[10px] uppercase text-slate-400">Friend Guests</div>
              <div
                className={`text-base font-bold ${
                  highGuestTraffic ? "text-amber-300" : "text-sky-300"
                }`}
              >
                {friendCount}
              </div>
            </div>
          </div>

          {highGuestTraffic && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-[11px] text-amber-200 space-y-1">
              <div className="flex items-center gap-1 font-semibold">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                High Guest Activity Detected ({friendCount} active)
              </div>
              <p className="text-amber-200/80">
                Your friend link may have been forwarded. To revoke access instantly, change or
                clear <code>FRIEND_SHARE_TOKEN</code> in Vercel Environment Variables.
              </p>
            </div>
          )}

          <div className="space-y-1.5 max-h-44 overflow-y-auto">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Active Tabs Right Now
            </div>
            {onlineUsers.map((u, idx) => (
              <div
                key={`${u.sessionId}-${idx}`}
                className="flex items-center justify-between gap-2 rounded-md border border-slate-800/80 bg-slate-900/60 px-2.5 py-1.5 text-[11px]"
              >
                <span className="flex items-center gap-1.5 text-slate-200 truncate">
                  <Eye className="h-3 w-3 shrink-0 text-slate-400" />
                  <span className="truncate font-medium">
                    {u.role === "owner" ? `${u.label} (Owner)` : `Guest #${idx + 1}`}
                  </span>
                </span>
                <code className="rounded bg-slate-950 px-1.5 py-0.5 text-[10px] text-emerald-300 shrink-0">
                  {u.page}
                </code>
              </div>
            ))}
          </div>

          <div className="flex items-start gap-1.5 border-t border-slate-800 pt-2 text-[10px] text-slate-400">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400 mt-0.5" />
            <span>
              Friends never see this counter or your private Robinhood/Portfolio tables (RLS-locked).
              Rotate <code>FRIEND_SHARE_TOKEN</code> in Vercel anytime to revoke shared links.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
