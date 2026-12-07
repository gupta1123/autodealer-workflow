"use client";

import { memo, useMemo } from "react";
import { AlertTriangle, ChevronDown, Loader2, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  rankPurchaseLedgerRole as rankLedgerRole,
  rankPurchaseStockItems as rankStockItems,
} from "@/lib/purchase-master-performance";
import { money } from "./formatters";
import { Field, MasterCombobox, ReviewWarnings } from "./PurchaseFieldControls";
import type { PurchasePostingController } from "./usePurchasePostingController";

export const PurchaseItemsSection = memo(function PurchaseItemsSection({
  ctrl,
}: {
  ctrl: PurchasePostingController;
}) {
  const { payload, review } = ctrl;
  const sourceLineById = useMemo(
    () => new Map(payload?.source?.lines.map((l) => [l.lineId, l]) ?? []),
    [payload?.source?.lines]
  );
  const stockCache = useMemo(() => { void ctrl.stockItemOptions; return new Map<string, ReturnType<typeof rankStockItems>>(); }, [ctrl.stockItemOptions]);
  const purchaseCache = useMemo(() => { void ctrl.ledgerOptions; return new Map<string, ReturnType<typeof rankLedgerRole>>(); }, [ctrl.ledgerOptions]);

  if (!payload || !review) return null;

  return (
    <section className="scroll-mt-4 rounded-2xl border border-slate-200 bg-white shadow-sm" id="tally-items">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 sm:px-5">
        <h3 className="text-sm font-semibold text-slate-950">Items and Tally mappings</h3>
        {ctrl.matchingLineMasters ? (
          <p className="flex items-center gap-1.5 text-[10px] font-medium text-emerald-700"><Loader2 className="h-3 w-3 animate-spin" /> Matching…</p>
        ) : ctrl.lineMasterMatchError ? (
          <p className="text-[10px] text-rose-600">Matching failed</p>
        ) : null}
      </header>
      {payload.source?.lineRecovery === "linked_document" ? (
        <div className="flex items-start gap-2 border-b border-amber-100 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900 sm:px-5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <p className="leading-5">Item details were found in the matching {payload.source.lineSourceDocumentType}. Check them against the invoice before approval.</p>
        </div>
      ) : null}
      <div className="space-y-4 p-4 sm:p-5">
        <ReviewWarnings warnings={ctrl.scopeWarnings("line")} />
        {review.lines.map((line, index) => {
          const sourceLine = sourceLineById.get(line.lineId);
          const match = ctrl.lineMasterMatches.find((m) => m.lineId === line.lineId);
          const stockCands = match?.stockItem.candidateMasterNames ?? [];
          const purchaseCands = match?.purchaseLedger.candidateMasterNames ?? [];
          const sKey = JSON.stringify([line.lineId, line.description, line.hsn, line.unit, stockCands]);
          let rankedStock = stockCache.get(sKey);
          if (!rankedStock) {
            if (stockCache.size >= 250) stockCache.clear();
            rankedStock = rankStockItems(ctrl.stockItemOptions, line, stockCands);
            stockCache.set(sKey, rankedStock);
          }
          const pKey = JSON.stringify([line.lineId, purchaseCands]);
          let rankedPurchase = purchaseCache.get(pKey);
          if (!rankedPurchase) {
            if (purchaseCache.size >= 250) purchaseCache.clear();
            rankedPurchase = rankLedgerRole(ctrl.ledgerOptions, "purchase", 0, purchaseCands);
            purchaseCache.set(pKey, rankedPurchase);
          }
          const issues = ctrl.lineIssues(line.lineId);
          const warnings = ctrl.lineWarnings(line.lineId);

          return (
            <article className="scroll-mt-24 overflow-hidden border-b border-slate-100 bg-white last:border-b-0" id={`tally-line-${line.lineId}`} key={line.lineId}>
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-semibold text-slate-950">{line.description || `Item ${index + 1}`}</div>
                  <div className="mt-1 grid grid-cols-2 gap-x-5 gap-y-1 sm:grid-cols-5">
                    {[
                      ["HSN", line.hsn || "Missing", false],
                      ["Quantity", `${line.quantity || "0"} ${line.unit || "units"}`, false],
                      ["Rate / unit", money(line.rate), false],
                      ["Taxable amount", money(line.taxableAmount), true],
                      ["GST rate", `${line.taxRate || review.gstRate || "Missing"}%`, false],
                    ].map(([label, val, strong]) => (
                      <div key={String(label)}>
                        <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-slate-400">{label}</div>
                        <div className={`text-[10px] ${strong ? "font-semibold text-slate-700" : "text-slate-600"}`}>{val}</div>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {issues.length > 0 ? <Badge variant="outline" className="border-rose-200 bg-rose-50 text-rose-700">{issues.length} corrections</Badge> : null}
                  {!ctrl.locked && review.lines.length > 1 ? (
                    <button
                      aria-label={`Remove item ${index + 1}`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 text-slate-400 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600"
                      onClick={() => ctrl.removeLine(index)}
                      title="Remove artefact or duplicate line"
                      type="button"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
              </div>
              {warnings.length > 0 ? <div className="px-4 pt-3"><ReviewWarnings warnings={warnings} /></div> : null}
              <div className="grid gap-3 border-t border-slate-100 bg-slate-50/50 p-3 sm:grid-cols-2 sm:p-4 lg:grid-cols-3">
                <Field compact disabled={ctrl.locked} issues={ctrl.lineIssues(line.lineId, ["LINE_GST_RATE_REQUIRED"])} label="Line GST rate %" onChange={(v) => ctrl.updateLine(index, "taxRate", v)} sourceValue={sourceLine?.taxRate} value={line.taxRate || review.gstRate} />
                <MasterCombobox {...ctrl.masterContext} compact disabled={ctrl.masterSelectionDisabled} emptyMessage="No stock item was returned by Tally." hideSourceBadge issues={ctrl.lineIssues(line.lineId, ["STOCK_ITEM_REQUIRED", "STOCK_ITEM_HSN_MISMATCH", "STOCK_ITEM_UNIT_MISMATCH"])} label="Stock item" onChange={(v) => ctrl.updateLine(index, "stockItemName", v)} options={rankedStock.options} suggestedNames={rankedStock.suggestedNames} value={line.stockItemName} />
                <MasterCombobox {...ctrl.masterContext} compact disabled={ctrl.masterSelectionDisabled} emptyMessage="No ledger was returned by live Tally." hideSourceBadge issues={ctrl.lineIssues(line.lineId, ["PURCHASE_LEDGER_REQUIRED"])} label="Purchase ledger" onChange={(v) => ctrl.updateLine(index, "purchaseLedgerName", v)} options={rankedPurchase.options} suggestedNames={rankedPurchase.suggestedNames} value={line.purchaseLedgerName} />
                <MasterCombobox {...ctrl.masterContext} compact disabled={ctrl.masterSelectionDisabled} emptyMessage="No godown was returned by live Tally." hideSourceBadge issues={ctrl.lineIssues(line.lineId, ["GODOWN_REQUIRED"])} label="Godown" onChange={(v) => ctrl.updateGodown(index, v)} options={ctrl.godownOptions} placeholder="No godown allocation" sourceHint={payload.source?.godownName} suggestedNames={sourceLine?.godownName ? [sourceLine.godownName] : []} value={line.godownName} />
              </div>
              <details className="group border-t border-slate-100" open={ctrl.lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED", "HSN_MAPPING_REQUIRED", "LINE_TAXABLE_MISMATCH"]).length > 0 || undefined}>
                <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[10px] font-semibold text-slate-500 hover:bg-slate-50 hover:text-slate-800 sm:px-4">
                  Edit item values <ChevronDown className="h-3 w-3 transition group-open:rotate-180" />
                </summary>
                <div className="grid gap-3 border-t border-slate-100 p-3 sm:grid-cols-2 sm:p-4 lg:grid-cols-3">
                  <Field compact disabled={ctrl.locked} issues={ctrl.lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED"])} label="Description" onChange={(v) => ctrl.updateLine(index, "description", v)} sourceValue={sourceLine?.description} value={line.description} />
                  <Field compact disabled={ctrl.locked} issues={ctrl.lineIssues(line.lineId, ["HSN_MAPPING_REQUIRED"])} label="HSN" onChange={(v) => ctrl.updateLine(index, "hsn", v)} sourceValue={sourceLine?.hsn} value={line.hsn} />
                  <Field compact disabled={ctrl.locked} issues={ctrl.lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED"])} label="Quantity" onChange={(v) => ctrl.updateLine(index, "quantity", v)} sourceValue={sourceLine?.quantity} value={line.quantity} />
                  <Field compact disabled={ctrl.locked} issues={ctrl.lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED", "STOCK_ITEM_UNIT_MISMATCH"])} label="Unit" onChange={(v) => ctrl.updateLine(index, "unit", v)} sourceValue={sourceLine?.unit} value={line.unit} />
                  <Field compact disabled={ctrl.locked} issues={ctrl.lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED"])} label="Rate" onChange={(v) => ctrl.updateLine(index, "rate", v)} sourceValue={sourceLine?.rate} value={line.rate} />
                  <Field compact disabled={ctrl.locked} issues={ctrl.lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED", "LINE_TAXABLE_MISMATCH"])} label="Taxable amount" onChange={(v) => ctrl.updateLine(index, "taxableAmount", v)} sourceValue={sourceLine?.taxableAmount} value={line.taxableAmount} />
                  <Field compact disabled={ctrl.locked} label="Batch / lot (optional)" onChange={(v) => ctrl.updateLine(index, "batchName", v)} sourceValue={sourceLine?.batchName} value={line.batchName} />
                </div>
              </details>
            </article>
          );
        })}
      </div>
    </section>
  );
});
