"use client";

import { useRef, useState } from "react";
import { CheckCircle2, FileSpreadsheet, Loader2, ShieldCheck, Upload } from "lucide-react";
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
  const [skippedInfo, setSkippedInfo] = useState<number>(0);
  const [fileName, setFileName] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(null);
    setFileName(file.name);
    const text = await file.text();
    const res = parseRobinhoodCsv(text);
    setParsedRows(res.rows);
    setParseErrors(res.errors);
    setSkippedInfo(res.skippedCount);
  }

  async function commitImport() {
    if (parsedRows.length === 0) return;
    setImporting(true);
    setStatusMsg(null);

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
        target_weight_pct: b.sleeve === "core" ? 25 : 10,
        profit_target_pct: 25,
        stop_loss_pct: b.sleeve === "core" ? 20 : 15,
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
      setImporting(false);
      return;
    }

    try {
      // Fetch existing external_refs so repeat monthly CSV uploads skip duplicates cleanly
      const [existingLotsRefRes, existingTxRefRes] = await Promise.all([
        supabase
          .from("portfolio_lots")
          .select("external_ref")
          .eq("user_id", userId)
          .not("external_ref", "is", null),
        supabase
          .from("transactions")
          .select("external_ref")
          .eq("user_id", userId)
          .not("external_ref", "is", null),
      ]);

      const knownLotRefs = new Set(
        ((existingLotsRefRes.data as { external_ref: string | null }[] | null) ?? [])
          .map((r) => r.external_ref)
          .filter(Boolean)
      );
      const knownTxRefs = new Set(
        ((existingTxRefRes.data as { external_ref: string | null }[] | null) ?? [])
          .map((r) => r.external_ref)
          .filter(Boolean)
      );

      const newBuys = buys.filter((b) => !knownLotRefs.has(b.externalRef));
      const newSells = sells.filter((s) => !knownTxRefs.has(s.externalRef));
      const newDivs = divs.filter((d) => !knownTxRefs.has(d.externalRef));

      let insertedLotsCount = 0;
      let closedOrReducedLots = 0;

      // 1. Insert new buy lots + buy transactions
      if (newBuys.length > 0) {
        const lotPayloads = newBuys.map((b) => ({
          user_id: userId,
          symbol: b.symbol,
          sleeve: b.sleeve,
          shares: b.shares,
          entry_price: b.price,
          purchase_date: b.activityDate,
          target_weight_pct: b.sleeve === "core" ? 25 : 10,
          profit_target_pct: 25,
          stop_loss_pct: b.sleeve === "core" ? 20 : 15,
          status: "open",
          notes: `Robinhood CSV (${b.transCode})`,
          external_ref: b.externalRef,
        }));

        const { data: insertedLots, error: lotErr } = await supabase
          .from("portfolio_lots")
          .insert(lotPayloads)
          .select("*");

        if (lotErr) throw lotErr;
        insertedLotsCount = insertedLots?.length ?? 0;

        const buyTxPayloads = newBuys
          .filter((b) => !knownTxRefs.has(b.externalRef))
          .map((b) => {
            const matchedLot = (insertedLots as (PortfolioLot & { external_ref?: string })[] | null)?.find(
              (l) => l.external_ref === b.externalRef
            );
            return {
              user_id: userId,
              lot_id: matchedLot?.id ?? null,
              symbol: b.symbol,
              action: "buy",
              shares: b.shares,
              price: b.price,
              total_amount: b.amount,
              executed_at: `${b.activityDate}T14:30:00Z`,
              notes: `Robinhood CSV import (${b.description || b.transCode})`,
              external_ref: b.externalRef,
            };
          });

        if (buyTxPayloads.length > 0) {
          await supabase.from("transactions").insert(buyTxPayloads);
        }
      }

      // 2. Apply new sells using FIFO against open lots + log sell transactions (for 30d wash-sale tracking)
      if (newSells.length > 0) {
        const { data: freshOpenLots } = await supabase
          .from("portfolio_lots")
          .select("*")
          .eq("user_id", userId)
          .neq("status", "closed")
          .order("purchase_date", { ascending: true });

        const mutableOpen = [...((freshOpenLots as PortfolioLot[] | null) ?? [])];

        for (const s of newSells) {
          let remainingToSell = s.shares;
          for (const lot of mutableOpen) {
            if (remainingToSell <= 0.000001) break;
            if (lot.symbol.toUpperCase() !== s.symbol || lot.status === "closed") continue;
            const lotShares = Number(lot.shares);
            if (lotShares <= remainingToSell + 0.000001) {
              await supabase
                .from("portfolio_lots")
                .update({ status: "closed", notes: `${lot.notes || ""} · Closed via RH Sell ${s.activityDate}`.trim() })
                .eq("id", lot.id);
              lot.status = "closed";
              remainingToSell -= lotShares;
              closedOrReducedLots++;
            } else {
              const newShares = Number((lotShares - remainingToSell).toFixed(6));
              await supabase
                .from("portfolio_lots")
                .update({ shares: newShares, status: "partial" })
                .eq("id", lot.id);
              lot.shares = newShares;
              remainingToSell = 0;
              closedOrReducedLots++;
            }
          }
        }

        await supabase.from("transactions").insert(
          newSells.map((s) => ({
            user_id: userId,
            symbol: s.symbol,
            action: "sell",
            shares: s.shares,
            price: s.price,
            total_amount: s.amount,
            executed_at: `${s.activityDate}T15:00:00Z`,
            notes: `Robinhood CSV sell (${s.description || s.transCode})`,
            external_ref: s.externalRef,
          }))
        );
      }

      // 3. Log new dividends into transactions
      if (newDivs.length > 0) {
        await supabase.from("transactions").insert(
          newDivs.map((d) => ({
            user_id: userId,
            symbol: d.symbol,
            action: "dividend",
            shares: d.shares > 0 ? d.shares : null,
            price: d.price > 0 ? d.price : null,
            total_amount: d.amount,
            executed_at: `${d.activityDate}T16:00:00Z`,
            notes: `Robinhood CSV dividend (${d.description || d.transCode})`,
            external_ref: d.externalRef,
          }))
        );
      }

      // 4. Automatically enroll every newly bought stock into active 24/7 live monitoring (up to 50 cap)
      const uniqueBoughtSymbols = Array.from(new Set(newBuys.map((b) => b.symbol.toUpperCase())));
      if (uniqueBoughtSymbols.length > 0) {
        await Promise.allSettled(
          uniqueBoughtSymbols.map((sym) =>
            fetch("/api/tickers/add", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ symbol: sym }),
            })
          )
        );
      }

      // Reload fresh lots from DB
      const { data: updatedLots } = await supabase
        .from("portfolio_lots")
        .select("*")
        .order("purchase_date", { ascending: false });

      if (updatedLots) {
        onImported(updatedLots as PortfolioLot[]);
      }

      const duplicateCount = parsedRows.length - (newBuys.length + newSells.length + newDivs.length);
      setStatusMsg(
        `Synced! Added ${insertedLotsCount} new buy lots (auto-enrolled in 24/7 live dip/high monitoring), applied ${newSells.length} sells (${closedOrReducedLots} lots updated), logged ${newDivs.length} dividends` +
          (duplicateCount > 0 ? `, and skipped ${duplicateCount} already-imported duplicates.` : ".")
      );
      setParsedRows([]);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (err) {
      setStatusMsg(
        `Import error: ${err instanceof Error ? err.message : "Could not save Robinhood CSV rows."}`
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
              In Robinhood: <strong>Account → Statements &amp; History → Account Activity → Generate CSV</strong>.
              Drop the CSV here anytime — Stocker parses buys, sells &amp; dividends, skips duplicates
              automatically, and updates next month&apos;s tax-free rebalance on Quick View!
            </CardDescription>
          </div>
          <Badge variant="success" className="shrink-0">
            <ShieldCheck className="mr-1 h-3 w-3" />
            Owner-Only RLS
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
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
            className="border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10"
          >
            <Upload className="h-4 w-4" />
            {fileName ? `Selected: ${fileName}` : "Choose Robinhood Activity CSV"}
          </Button>
          {parsedRows.length > 0 && (
            <Button type="button" size="sm" onClick={commitImport} disabled={importing}>
              {importing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <CheckCircle2 className="h-4 w-4" />
              )}
              Import {parsedRows.length} Robinhood Rows (Auto-Deduplicate)
            </Button>
          )}
          <span className="text-[11px] text-slate-400">
            Core ETFs (VOO, VXUS, SCHD, QQQM) auto-tag as Core; individual stocks tag as Satellite.
          </span>
        </div>

        {statusMsg && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
            {statusMsg}
          </div>
        )}

        {parseErrors.length > 0 && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200 space-y-1">
            {parseErrors.slice(0, 4).map((err, i) => (
              <div key={i}>{err}</div>
            ))}
          </div>
        )}

        {parsedRows.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs text-slate-300">
              Previewing <strong>{parsedRows.length}</strong> stock/ETF trades &amp; dividends
              {skippedInfo > 0 ? ` (${skippedInfo} non-trade rows like ACH transfers ignored)` : ""}:
            </div>
            <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-900 text-[11px] uppercase text-slate-400">
                  <tr>
                    <th className="py-2 px-3">Date</th>
                    <th className="py-2 px-3">Action</th>
                    <th className="py-2 px-3">Symbol</th>
                    <th className="py-2 px-3">Sleeve</th>
                    <th className="py-2 px-3">Shares</th>
                    <th className="py-2 px-3">Price</th>
                    <th className="py-2 px-3 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {parsedRows.slice(0, 30).map((r) => (
                    <tr key={r.externalRef}>
                      <td className="py-1.5 px-3 text-slate-400">{r.activityDate}</td>
                      <td className="py-1.5 px-3">
                        <Badge
                          variant={
                            r.action === "buy"
                              ? "success"
                              : r.action === "sell"
                              ? "danger"
                              : "secondary"
                          }
                          className="text-[10px] uppercase"
                        >
                          {r.action}
                        </Badge>
                      </td>
                      <td className="py-1.5 px-3 font-bold text-slate-100">{r.symbol}</td>
                      <td className="py-1.5 px-3 text-slate-400">{r.sleeve}</td>
                      <td className="py-1.5 px-3 text-slate-200">{r.shares > 0 ? r.shares : "—"}</td>
                      <td className="py-1.5 px-3 text-slate-300">
                        {r.price > 0 ? formatCurrency(r.price) : "—"}
                      </td>
                      <td className="py-1.5 px-3 text-right font-semibold text-slate-100">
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
