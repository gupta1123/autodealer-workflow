"use client";

import { memo, useMemo } from "react";
import { AlertTriangle, ChevronDown, Loader2, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  rankPurchaseLedgerRole as rankLedgerRole,
  rankPurchaseStockItems as rankStockItems,
} from "@/lib/purchase-master-performance";
import type {
  PurchaseLineMasterSuggestion,
  TallyMasterOption,
  TallyPostingIssue,
  TallyPostingLine,
  TallyPostingResponse,
  TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import { money } from "./formatters";
import {
  Field,
  MasterCombobox,
  ReviewWarnings,
  type MasterContextProps,
} from "./PurchaseFieldControls";

export type PurchaseItemsSectionProps = {
  payload: TallyPostingResponse;
  review: TallyPostingReview;
  locked: boolean;
  masterSelectionDisabled: boolean;
  matchingLineMasters: boolean;
  lineMasterMatchError: string | null;
  lineMasterMatches: PurchaseLineMasterSuggestion[];
  ledgerOptions: TallyMasterOption[];
  stockItemOptions: TallyMasterOption[];
  godownOptions: TallyMasterOption[];
  masterContext: MasterContextProps;
  scopeWarnings: (scope: TallyPostingIssue["scope"]) => TallyPostingIssue[];
  lineIssues: (lineId: string, codes?: string[]) => TallyPostingIssue[];
  lineWarnings: (lineId: string) => TallyPostingIssue[];
  onUpdateLine: (index: number, key: keyof TallyPostingLine, value: string) => void;
  onUpdateGodown: (index: number, value: string) => void;
  onRemoveLine: (index: number) => void;
};

export const PurchaseItemsSection = memo(function PurchaseItemsSection({
  payload,
  review,
  locked,
  masterSelectionDisabled,
  matchingLineMasters,
  lineMasterMatchError,
  lineMasterMatches,
  ledgerOptions,
  stockItemOptions,
  godownOptions,
  masterContext,
  scopeWarnings,
  lineIssues,
  lineWarnings,
  onUpdateLine,
  onUpdateGodown,
  onRemoveLine,
}: PurchaseItemsSectionProps) {
  const sourceLineById = useMemo(
    () => new Map(payload.source?.lines.map((line) => [line.lineId, line]) ?? []),
    [payload.source?.lines]
  );
  const stockRankingCache = useMemo(() => {
    void stockItemOptions;
    return new Map<string, ReturnType<typeof rankStockItems>>();
  }, [stockItemOptions]);
  const purchaseRankingCache = useMemo(() => {
    void ledgerOptions;
    return new Map<string, ReturnType<typeof rankLedgerRole>>();
  }, [ledgerOptions]);

  return (
    <section className="scroll-mt-4 rounded-2xl border border-slate-200 bg-white shadow-sm" id="tally-items">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 sm:px-5">
        <h3 className="text-sm font-semibold text-slate-950">Items and Tally mappings</h3>
        {matchingLineMasters ? (
          <p className="flex items-center gap-1.5 text-[10px] font-medium text-emerald-700">
            <Loader2 className="h-3 w-3 animate-spin" /> Matching…
          </p>
        ) : lineMasterMatchError ? (
          <p className="text-[10px] text-rose-600">Matching failed</p>
        ) : null}
      </header>
      {payload.source?.lineRecovery === "linked_document" ? (
        <div className="flex items-start gap-2 border-b border-amber-100 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900 sm:px-5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <p className="leading-5">
            Item details were found in the matching {payload.source.lineSourceDocumentType}. Check them against the invoice before approval.
          </p>
        </div>
      ) : null}
      <div className="space-y-4 p-4 sm:p-5">
        <ReviewWarnings warnings={scopeWarnings("line")} />
        {review.lines.map((line, index) => {
          const sourceLine = sourceLineById.get(line.lineId);
          const masterMatch = lineMasterMatches.find((match) => match.lineId === line.lineId);
          const stockCandidates = masterMatch?.stockItem.candidateMasterNames ?? [];
          const purchaseCandidates = masterMatch?.purchaseLedger.candidateMasterNames ?? [];
          const stockRankingKey = JSON.stringify([
            line.lineId, line.description, line.hsn, line.unit, stockCandidates,
          ]);
          let rankedStockItems = stockRankingCache.get(stockRankingKey);
          if (!rankedStockItems) {
            if (stockRankingCache.size >= 250) stockRankingCache.clear();
            rankedStockItems = rankStockItems(stockItemOptions, line, stockCandidates);
            stockRankingCache.set(stockRankingKey, rankedStockItems);
          }
          const purchaseRankingKey = JSON.stringify([line.lineId, purchaseCandidates]);
          let rankedPurchaseLedgers = purchaseRankingCache.get(purchaseRankingKey);
          if (!rankedPurchaseLedgers) {
            if (purchaseRankingCache.size >= 250) purchaseRankingCache.clear();
            rankedPurchaseLedgers = rankLedgerRole(ledgerOptions, "purchase", 0, purchaseCandidates);
            purchaseRankingCache.set(purchaseRankingKey, rankedPurchaseLedgers);
          }

          return (
            <article className="scroll-mt-24 overflow-hidden border-b border-slate-100 bg-white last:border-b-0" id={`tally-line-${line.lineId}`} key={line.lineId}>
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-semibold text-slate-950">{line.description || `Item ${index + 1}`}</div>
                  <div className="mt-1 grid grid-cols-2 gap-x-5 gap-y-1 sm:grid-cols-5">
                    <div>
                      <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-slate-400">HSN</div>
                      <div className="text-[10px] text-slate-600">{line.hsn || "Missing"}</div>
                    </div>
                    <div>
                      <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-slate-400">Quantity</div>
                      <div className="text-[10px] text-slate-600">{line.quantity || "0"} {line.unit || "units"}</div>
                    </div>
                    <div>
                      <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-slate-400">Rate / unit</div>
                      <div className="text-[10px] text-slate-600">{money(line.rate)}</div>
                    </div>
                    <div>
                      <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-slate-400">Taxable amount</div>
                      <div className="text-[10px] font-semibold text-slate-700">{money(line.taxableAmount)}</div>
                    </div>
                    <div>
                      <div className="text-[8px] font-semibold uppercase tracking-[0.1em] text-slate-400">GST rate</div>
                      <div className="text-[10px] text-slate-600">{line.taxRate || review.gstRate || "Missing"}%</div>
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {lineIssues(line.lineId).length > 0 ? (
                    <Badge variant="outline" className="border-rose-200 bg-rose-50 text-rose-700">{lineIssues(line.lineId).length} corrections</Badge>
                  ) : null}
                  {!locked && review.lines.length > 1 ? (
                    <button
                      aria-label={`Remove item ${index + 1}`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 text-slate-400 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600"
                      onClick={() => onRemoveLine(index)}
                      title="Remove artefact or duplicate line"
                      type="button"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
              </div>
              {lineWarnings(line.lineId).length > 0 ? (
                <div className="px-4 pt-3">
                  <ReviewWarnings warnings={lineWarnings(line.lineId)} />
                </div>
              ) : null}
              <div className="grid gap-3 border-t border-slate-100 bg-slate-50/50 p-3 sm:grid-cols-2 sm:p-4 lg:grid-cols-3">
                <div>
                  <Field
                    compact
                    disabled={locked}
                    issues={lineIssues(line.lineId, ["LINE_GST_RATE_REQUIRED"])}
                    label="Line GST rate %"
                    onChange={(value) => onUpdateLine(index, "taxRate", value)}
                    sourceValue={sourceLine?.taxRate}
                    value={line.taxRate || review.gstRate}
                  />
                </div>
                <div>
                  <MasterCombobox
                    {...masterContext}
                    compact
                    disabled={masterSelectionDisabled}
                    emptyMessage="No stock item was returned by Tally."
                    hideSourceBadge
                    issues={lineIssues(line.lineId, ["STOCK_ITEM_REQUIRED", "STOCK_ITEM_HSN_MISMATCH", "STOCK_ITEM_UNIT_MISMATCH"])}
                    label="Stock item"
                    onChange={(value) => onUpdateLine(index, "stockItemName", value)}
                    options={rankedStockItems.options}
                    suggestedNames={rankedStockItems.suggestedNames}
                    value={line.stockItemName}
                  />
                </div>
                <div>
                  <MasterCombobox
                    {...masterContext}
                    compact
                    disabled={masterSelectionDisabled}
                    emptyMessage="No ledger was returned by live Tally."
                    hideSourceBadge
                    issues={lineIssues(line.lineId, ["PURCHASE_LEDGER_REQUIRED"])}
                    label="Purchase ledger"
                    onChange={(value) => onUpdateLine(index, "purchaseLedgerName", value)}
                    options={rankedPurchaseLedgers.options}
                    suggestedNames={rankedPurchaseLedgers.suggestedNames}
                    value={line.purchaseLedgerName}
                  />
                </div>
                <div>
                  <MasterCombobox
                    {...masterContext}
                    compact
                    disabled={masterSelectionDisabled}
                    emptyMessage="No godown was returned by live Tally."
                    hideSourceBadge
                    issues={lineIssues(line.lineId, ["GODOWN_REQUIRED"])}
                    label="Godown"
                    onChange={(value) => onUpdateGodown(index, value)}
                    options={godownOptions}
                    placeholder="No godown allocation"
                    sourceHint={payload.source?.godownName}
                    suggestedNames={sourceLine?.godownName ? [sourceLine.godownName] : []}
                    value={line.godownName}
                  />
                </div>
              </div>
              <details className="group border-t border-slate-100" open={lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED", "HSN_MAPPING_REQUIRED", "LINE_TAXABLE_MISMATCH"]).length > 0 || undefined}>
                <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[10px] font-semibold text-slate-500 hover:bg-slate-50 hover:text-slate-800 sm:px-4">
                  Edit item values <ChevronDown className="h-3 w-3 transition group-open:rotate-180" />
                </summary>
                <div className="grid gap-3 border-t border-slate-100 p-3 sm:grid-cols-2 sm:p-4 lg:grid-cols-3">
                  <Field compact disabled={locked} issues={lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED"])} label="Description" onChange={(value) => onUpdateLine(index, "description", value)} sourceValue={sourceLine?.description} value={line.description} />
                  <Field compact disabled={locked} issues={lineIssues(line.lineId, ["HSN_MAPPING_REQUIRED"])} label="HSN" onChange={(value) => onUpdateLine(index, "hsn", value)} sourceValue={sourceLine?.hsn} value={line.hsn} />
                  <Field compact disabled={locked} issues={lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED"])} label="Quantity" onChange={(value) => onUpdateLine(index, "quantity", value)} sourceValue={sourceLine?.quantity} value={line.quantity} />
                  <Field compact disabled={locked} issues={lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED", "STOCK_ITEM_UNIT_MISMATCH"])} label="Unit" onChange={(value) => onUpdateLine(index, "unit", value)} sourceValue={sourceLine?.unit} value={line.unit} />
                  <Field compact disabled={locked} issues={lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED"])} label="Rate" onChange={(value) => onUpdateLine(index, "rate", value)} sourceValue={sourceLine?.rate} value={line.rate} />
                  <Field compact disabled={locked} issues={lineIssues(line.lineId, ["LINE_ACCOUNTING_FIELDS_REQUIRED", "LINE_TAXABLE_MISMATCH"])} label="Taxable amount" onChange={(value) => onUpdateLine(index, "taxableAmount", value)} sourceValue={sourceLine?.taxableAmount} value={line.taxableAmount} />
                  <Field compact disabled={locked} label="Batch / lot (optional)" onChange={(value) => onUpdateLine(index, "batchName", value)} sourceValue={sourceLine?.batchName} value={line.batchName} />
                </div>
              </details>
            </article>
          );
        })}
      </div>
    </section>
  );
});
