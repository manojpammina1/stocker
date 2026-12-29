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
  if (previewMode) {
    logs = PREVIEW_VALIDATION_LOGS;
    totalCount90d = logs.length;
  } else {
    const supabase = await createServerSupabaseClient();
    if (supabase) {
      const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
      const { data, count } = await supabase
        .from("validation_log")
        .select("*", { count: "exact" })
        .gte("event_time", ninetyDaysAgo)
        .order("event_time", { ascending: false })
        .limit(500);
      logs = (data as ValidationLogRow[] | null) ?? [];
      totalCount90d = typeof count === "number" ? count : logs.length;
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
        previewMode={previewMode}
      />
    </div>
  );
}
