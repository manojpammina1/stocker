"use client";

import { useState } from "react";
import { CheckCircle2, Clock, ShieldCheck } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { ValidationLogRow } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface ValidationLogClientProps {
  initialLogs: ValidationLogRow[];
  totalCount90d?: number;
  initialVerifiedCount90d?: number;
  previewMode: boolean;
}

export function ValidationLogClient({
  initialLogs,
  totalCount90d,
  initialVerifiedCount90d,
  previewMode,
}: ValidationLogClientProps) {
  const [logs, setLogs] = useState<ValidationLogRow[]>(initialLogs);
  const [verifiedDelta, setVerifiedDelta] = useState<number>(0);
  const [sessionFilter, setSessionFilter] = useState<string>("all");
  const [notesDraft, setNotesDraft] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);

  const filtered = logs.filter((row) =>
    sessionFilter === "all" ? true : row.market_session === sessionFilter
  );

  // L2: Full 90-day verified count & percentage (not truncated at latest 500 rows!)
  const displayTotal90d = totalCount90d ?? logs.length;
  const verifiedCount =
    initialVerifiedCount90d !== undefined
      ? Math.max(0, initialVerifiedCount90d + verifiedDelta)
      : logs.filter((l) => l.accuracy_verified).length;

  async function toggleVerified(row: ValidationLogRow) {
    setActionError(null);
    const prevVal = row.accuracy_verified;
    const nextVal = !prevVal;
    const step = nextVal ? 1 : -1;
    setVerifiedDelta((d) => d + step);
    setLogs((prev) =>
      prev.map((item) =>
        item.id === row.id ? { ...item, accuracy_verified: nextVal } : item
      )
    );
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setActionError("Supabase client unavailable — change reverted.");
      setVerifiedDelta((d) => d - step);
      setLogs((prev) =>
        prev.map((item) =>
          item.id === row.id ? { ...item, accuracy_verified: prevVal } : item
        )
      );
      return;
    }
    const { data, error } = await supabase
      .from("validation_log")
      .update({ accuracy_verified: nextVal })
      .eq("id", row.id)
      .select("id");
    if (error || !data || data.length === 0) {
      setActionError(
        error
          ? `Could not update verification status: ${error.message}`
          : "Update was not applied (row not found or insufficient permissions)."
      );
      setVerifiedDelta((d) => d - step);
      setLogs((prev) =>
        prev.map((item) =>
          item.id === row.id ? { ...item, accuracy_verified: prevVal } : item
        )
      );
    }
  }

  async function saveNote(row: ValidationLogRow) {
    setActionError(null);
    const prevText = row.expected_vs_actual;
    const text = (notesDraft[row.id] ?? row.expected_vs_actual ?? "").trim();
    setLogs((prev) =>
      prev.map((item) =>
        item.id === row.id ? { ...item, expected_vs_actual: text } : item
      )
    );
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setActionError("Supabase client unavailable — note reverted.");
      setLogs((prev) =>
        prev.map((item) =>
          item.id === row.id ? { ...item, expected_vs_actual: prevText } : item
        )
      );
      return;
    }
    const { data, error } = await supabase
      .from("validation_log")
      .update({ expected_vs_actual: text })
      .eq("id", row.id)
      .select("id");
    if (error || !data || data.length === 0) {
      setActionError(
        error
          ? `Could not save audit note: ${error.message}`
          : "Note update was not applied (row not found or insufficient permissions)."
      );
      setLogs((prev) =>
        prev.map((item) =>
          item.id === row.id ? { ...item, expected_vs_actual: prevText } : item
        )
      );
    }
  }

  return (
    <div className="space-y-6">
      {actionError && (
        <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {actionError}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>
              Total 90-Day Events
              {displayTotal90d > logs.length ? ` (showing latest ${logs.length})` : ""}
            </CardDescription>
            <CardTitle className="text-2xl">{displayTotal90d}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Verified Accurate</CardDescription>
            <CardTitle className="text-2xl text-emerald-400">{verifiedCount}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Verification Rate (90-Day)</CardDescription>
            <CardTitle className="text-2xl">
              {displayTotal90d > 0 ? `${Math.round((verifiedCount / displayTotal90d) * 100)}%` : "—"}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              90-Day Private Validation Audit Log
            </CardTitle>
            <CardDescription>
              Owner-only RLS table logging every urgent risk alert, extended/regular drop, earnings
              warning, and 9:00 AM ET worker health check.
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {["all", "regular", "pre_market", "after_hours", "system"].map((session) => (
              <Button
                key={session}
                size="sm"
                variant={sessionFilter === session ? "default" : "outline"}
                onClick={() => setSessionFilter(session)}
              >
                {session}
              </Button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {filtered.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-400">
              No validation events logged for this filter yet.
            </p>
          ) : (
            filtered.map((row) => (
              <div
                key={row.id}
                className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={
                        row.event_type.includes("risk") || row.event_type.includes("drop")
                          ? "danger"
                          : row.event_type.includes("health")
                          ? "success"
                          : "warning"
                      }
                    >
                      {row.event_type}
                    </Badge>
                    {row.symbol && <Badge variant="secondary">{row.symbol}</Badge>}
                    <Badge variant="outline">{row.market_session}</Badge>
                    <span className="text-xs text-slate-400">via {row.trigger_source}</span>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <Clock className="h-3.5 w-3.5" />
                    {new Date(row.event_time).toLocaleString()}
                  </div>
                </div>

                <pre className="overflow-x-auto rounded-md bg-slate-900 p-2.5 text-xs text-slate-300">
                  {JSON.stringify(row.details, null, 2)}
                </pre>

                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    placeholder="Expected vs actual latency / accuracy audit note..."
                    value={notesDraft[row.id] ?? row.expected_vs_actual ?? ""}
                    onChange={(e) =>
                      setNotesDraft((prev) => ({ ...prev, [row.id]: e.target.value }))
                    }
                  />
                  <div className="flex gap-2 shrink-0">
                    <Button size="sm" variant="secondary" onClick={() => saveNote(row)}>
                      Save Note
                    </Button>
                    <Button
                      size="sm"
                      variant={row.accuracy_verified ? "default" : "outline"}
                      onClick={() => toggleVerified(row)}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {row.accuracy_verified ? "Verified" : "Mark Verified"}
                    </Button>
                  </div>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
