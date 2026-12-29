"use client";

import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Loader2, ShieldCheck, Upload } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import {
  parseRobinhoodCsv,
  type ParsedRobinhoodRow,
} from "@/lib/robinhood-sync";
import type { PortfolioLot } from "@/lib/types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/utils";

interface RobinhoodCsvImporterProps {
  userId: string;
  previewMode: boolean;
  existingLots: PortfolioLot[];
  onImported: (newLots: PortfolioLot[]) => void;
}

export function RobinhoodCsvImporter({
  userId,
  previewMode,
  existingLots,
  onImported,
}: RobinhoodCsvImporterProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [parsedRows, setParsedRows] = useState<ParsedRobinhoodRow[]>([]);
  const [parseErrors, setParseErrors] = useState<string[]>([]);
  const [reviewWarnings, setReviewWarnings] = useState<string[]>([]);
  const [skippedInfo, setSkippedInfo] = useState<number>(0);
  const [fileName, setFileName] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(null);
    setErrorMsg(null);
    setFileName(file.name);
    const text = await file.text();
    const res = parseRobinhoodCsv(text);
    setParsedRows(res.rows);
    setParseErrors(res.errors);
    setReviewWarnings(res.reviewWarnings);
    setSkippedInfo(res.skippedCount);
  }

  async function commitImport() {
    if (parsedRows.length === 0 || parseErrors.length > 0) return;
    setImporting(true);
    setStatusMsg(null);
    setErrorMsg(null);

    const buys = parsedRows.filter((r) => r.action === "buy");
    const sells = parsedRows.filter((r) => r.action === "sell");
    const divs = parsedRows.filter((r) => r.action === "dividend");

    if (previewMode) {
      const fakeLots: PortfolioLot[] = buys.map((b, i) => ({
        id: `rh-local-${Date.now()}-${i}`,
        user_id: userId,
        symbol: b.symbol,
        sleeve: b.sleeve,
        shares: b.shares,
        entry_price: b.price,
        purchase_date: b.activityDate,
        target_weight_pct: b.sleeve === "core" ? 25 : b.sleeve === "reserve" ? 0 : 10,
        profit_target_pct: b.sleeve === "reserve" ? null : 25,
        stop_loss_pct: b.sleeve === "reserve" ? null : b.sleeve === "core" ? 20 : 15,
        status: "open",
        notes: `Robinhood CSV (${b.transCode})`,
      }));
      onImported([...fakeLots, ...existingLots]);
      setStatusMsg(
        `Preview mode: Imported ${buys.length} buys, ${sells.length} sells, and ${divs.length} dividends.`
      );
      setParsedRows([]);
      setImporting(false);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) {
      setErrorMsg("Supabase client unavailable.");
      setImporting(false);
      return;
    }

    try {
      // C1 & H1: Single atomic PostgreSQL transaction (FIFO + row locks + rollback on any error).
      // Private buys are NEVER pushed to public shared_tickers so friends cannot infer owner trades.
      const { data: summary, error: rpcErr } = await supabase.rpc("import_robinhood_csv", {
        p_rows: parsedRows,
      });

      if (rpcErr) {
        throw new Error(rpcErr.message || "Atomic CSV import failed and rolled back cleanly.");
      }

      const resObj = (summary ?? {}) as {
        buys_added?: number;
        sells_added?: number;
        dividends_added?: number;
        reconciled?: number;
        skipped?: number;
      };

      const summaryText =
        `Atomically synced! Added ${resObj.buys_added ?? 0} buys, ${resObj.sells_added ?? 0} FIFO sells, ` +
        `${resObj.dividends_added ?? 0} dividends, reconciled ${resObj.reconciled ?? 0} manual fills, ` +
        `and skipped ${resObj.skipped ?? 0} duplicates.`;

      // N9: Separate committed RPC outcome from UI reload (including thrown network errors!)
      setParsedRows([]);
      setReviewWarnings([]);
      if (fileInputRef.current) fileInputRef.current.value = "";

      try {
        const { data: updatedLots, error: reloadErr } = await supabase
          .from("portfolio_lots")
          .select("*")
          .order("purchase_date", { ascending: false });

        if (reloadErr) {
          setStatusMsg(
            `${summaryText} (Note: automatic table refresh failed — reload the page to view updated lots.)`
          );
        } else {
          if (updatedLots) {
            onImported(updatedLots as PortfolioLot[]);
          }
          setStatusMsg(summaryText);
        }
      } catch {
        setStatusMsg(
          `${summaryText} (Note: automatic table refresh threw a network error — reload the page to view updated lots.)`
        );
      }
    } catch (err) {
      setErrorMsg(
        `Import rolled back (zero partial changes saved): ${
          err instanceof Error ? err.message : "Unknown error"
        }`
      );
    } finally {
      setImporting(false);
    }
  }

  return (
    <Card className="border-emerald-500/30 bg-emerald-500/[0.03]">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <FileSpreadsheet className="h-4 w-4 text-emerald-400" />
              Sync Real Robinhood Account Activity CSV ($0 · Zero Login · Owner Only)
            </CardTitle>
            <CardDescription className="text-xs mt-1">
              Robinhood App → Account → Reports &amp; Statements → Account Activity CSV. Atomic FIFO
              import with automatic duplicate protection and Reserve (`SGOV`) sleeve detection.
            </CardDescription>
          </div>
          <Badge variant="success" className="text-[10px]">
            <ShieldCheck className="mr-1 h-3 w-3" />
            Atomic · Owner Private
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={handleFileChange}
            className="hidden"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" />
            {fileName ? `Selected: ${fileName}` : "Upload Robinhood Activity CSV"}
          </Button>

          {parsedRows.length > 0 && (
            <Button
              type="button"
              size="sm"
              onClick={commitImport}
              disabled={importing || parseErrors.length > 0}
            >
              {importing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" />
              )}
              Commit {parsedRows.length} Verified Rows
            </Button>
          )}
        </div>

        {parseErrors.length > 0 && (
          <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200 space-y-1">
            <div className="font-semibold">Fix these CSV errors before committing:</div>
            {parseErrors.map((e, i) => (
              <div key={i}>• {e}</div>
            ))}
          </div>
        )}

        {reviewWarnings.length > 0 && (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-200 space-y-1">
            <div className="font-semibold flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5" />
              Rows Flagged for Your Review (Excluded From Equity Lots):
            </div>
            {reviewWarnings.slice(0, 6).map((w, i) => (
              <div key={i}>• {w}</div>
            ))}
            {reviewWarnings.length > 6 && (
              <div className="text-amber-300/80">…and {reviewWarnings.length - 6} more flagged rows.</div>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {errorMsg}
          </div>
        )}

        {statusMsg && (
          <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
            {statusMsg}
          </div>
        )}

        {parsedRows.length > 0 && (
          <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-200">
                Preview: {parsedRows.filter((r) => r.action === "buy").length} buys ·{" "}
                {parsedRows.filter((r) => r.action === "sell").length} sells ·{" "}
                {parsedRows.filter((r) => r.action === "dividend").length} dividends
              </span>
              {skippedInfo > 0 && (
                <span className="text-slate-400">{skippedInfo} non-equity rows skipped</span>
              )}
            </div>
            <div className="max-h-48 overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                    <th className="py-1.5 pr-2">Date</th>
                    <th className="py-1.5 px-2">Type</th>
                    <th className="py-1.5 px-2">Symbol</th>
                    <th className="py-1.5 px-2">Sleeve</th>
                    <th className="py-1.5 px-2 text-right">Shares</th>
                    <th className="py-1.5 px-2 text-right">Price</th>
                    <th className="py-1.5 pl-2 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {parsedRows.slice(0, 15).map((r) => (
                    <tr key={r.externalRef}>
                      <td className="py-1.5 pr-2 text-slate-300">{r.activityDate}</td>
                      <td className="py-1.5 px-2 uppercase font-semibold text-emerald-300">
                        {r.transCode}
                      </td>
                      <td className="py-1.5 px-2 font-bold text-slate-100">{r.symbol}</td>
                      <td className="py-1.5 px-2 capitalize text-slate-400">{r.sleeve}</td>
                      <td className="py-1.5 px-2 text-right text-slate-300">
                        {r.shares > 0 ? r.shares.toFixed(8) : "—"}
                      </td>
                      <td className="py-1.5 px-2 text-right text-slate-300">
                        {r.price > 0 ? formatCurrency(r.price) : "—"}
                      </td>
                      <td className="py-1.5 pl-2 text-right font-semibold text-slate-100">
                        {formatCurrency(r.amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
