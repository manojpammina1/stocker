import { requireOwnerProfile } from "@/lib/supabase/auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { PREVIEW_VALIDATION_LOGS } from "@/lib/sample-data";
import type { ValidationLogRow } from "@/lib/types";
import { ValidationLogClient } from "@/components/validation-log-client";

export const dynamic = "force-dynamic";

export default async function ValidationPage() {
  const { previewMode } = await requireOwnerProfile();

  let logs: ValidationLogRow[] = [];
  let totalCount90d = 0;
  let verifiedCount90d = 0;
  if (previewMode) {
    logs = PREVIEW_VALIDATION_LOGS;
    totalCount90d = logs.length;
    verifiedCount90d = logs.filter((l) => l.accuracy_verified).length;
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
      const [logsRes, verifiedRes] = await Promise.all([
        supabase
          .from("validation_log")
          .select("*", { count: "exact" })
          .gte("event_time", ninetyDaysAgo)
          .order("event_time", { ascending: false })
          .limit(500),
        supabase
          .from("validation_log")
          .select("id", { count: "exact", head: true })
          .gte("event_time", ninetyDaysAgo)
          .eq("accuracy_verified", true),
      ]);
      logs = (logsRes.data as ValidationLogRow[] | null) ?? [];
      totalCount90d = typeof logsRes.count === "number" ? logsRes.count : logs.length;
      verifiedCount90d =
        typeof verifiedRes.count === "number"
          ? verifiedRes.count
          : logs.filter((l) => l.accuracy_verified).length;
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-100">
          Validation Log (Owner Only)
        </h1>
        <p className="text-sm text-slate-400">
          Audit 90 days of automated risk alerts, extended-hours triggers, and daily worker uptime pings.
        </p>
      </div>
      <ValidationLogClient
        initialLogs={logs}
        totalCount90d={totalCount90d}
        initialVerifiedCount90d={verifiedCount90d}
        previewMode={previewMode}
      />
    </div>
  );
}
