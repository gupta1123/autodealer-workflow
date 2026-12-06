"use client";

import { memo } from "react";
import { AlertTriangle, CheckCircle2, FileCheck2, Loader2, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type {
  TallyPostingIssue,
  TallyPostingResponse,
  TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import {
  formatShortDate,
  money,
  purchasePreviewWeight,
  tallyAmount,
  tallyDate,
  tallyQuantity,
  tallyWeekday,
  tonnesPerUnit,
} from "./formatters";
import { ReviewWarnings } from "./PurchaseFieldControls";
import type { PurchaseTaxesCalculation } from "./PurchaseTaxesSection";

export type PurchaseVoucherPreviewProps = {
  caseId: string;
  payload: TallyPostingResponse;
  review: TallyPostingReview;
  calculation: PurchaseTaxesCalculation | null;
  locked: boolean;
  saving: boolean;
  queueing: boolean;
  hasUnsavedChanges: boolean;
  masterValidationPending: boolean;
  tallyReviewRefreshing: boolean;
  staleMastersBlocking: boolean;
  canApprove: boolean;
  error: string | null;
  correctionBlockers: TallyPostingIssue[];
  remainingCorrectionBlockers: TallyPostingIssue[];
  acknowledgementWarnings: TallyPostingIssue[];
  warningsAcknowledged: boolean;
  onWarningsAcknowledgedChange: (checked: boolean) => void;
  confirmOpen: boolean;
  onConfirmOpenChange: (open: boolean) => void;
  purchaseGoodsTdsActive: boolean;
  transporterTdsActive: boolean;
  cgstTdsActive: boolean;
  sgstTdsActive: boolean;
  igstTdsActive: boolean;
  liveTcsAmount: number;
  liveCalculatedInvoiceTotal: number;
  liveCalculatedPayable: number;
  liveWithholdingTotal: number;
  liveTotalDifference: number;
  scopeWarnings: (scope: TallyPostingIssue["scope"]) => TallyPostingIssue[];
  onUpdateReview: <K extends keyof TallyPostingReview>(key: K, value: TallyPostingReview[K]) => void;
  onOpenSource: () => void;
  onApproveAndQueue: () => void;
};

export const PurchaseVoucherPreview = memo(function PurchaseVoucherPreview({
  caseId,
  payload,
  review,
  calculation,
  locked,
  saving,
  queueing,
  hasUnsavedChanges,
  masterValidationPending,
  tallyReviewRefreshing,
  staleMastersBlocking,
  canApprove,
  error,
  correctionBlockers,
  remainingCorrectionBlockers,
  acknowledgementWarnings,
  warningsAcknowledged,
  onWarningsAcknowledgedChange,
  confirmOpen,
  onConfirmOpenChange,
  purchaseGoodsTdsActive,
  transporterTdsActive,
  cgstTdsActive,
  sgstTdsActive,
  igstTdsActive,
  liveTcsAmount,
  liveCalculatedInvoiceTotal,
  liveCalculatedPayable,
  liveWithholdingTotal,
  liveTotalDifference,
  scopeWarnings,
  onUpdateReview,
  onOpenSource,
  onApproveAndQueue,
}: PurchaseVoucherPreviewProps) {
  const connection = payload.connection;
  const previewPurchaseLedgers = Array.from(new Set(
    review.lines.map((line) => line.purchaseLedgerName).filter(Boolean)
  ));
  const previewPurchaseLedger = previewPurchaseLedgers.length === 1
    ? previewPurchaseLedgers[0]
    : previewPurchaseLedgers.length > 1
      ? "Multiple purchase ledgers"
      : "Purchase ledger not selected";
  const pendingPreviewCheck = payload.posting?.status === "verification_required"
    ? "Posting requires verification"
    : masterValidationPending
      ? "Checking Tally data"
      : !review.supplierLedgerName || review.lines.some((line) => !line.purchaseLedgerName)
        ? "Ledger selection incomplete"
        : !payload.readyForApproval && correctionBlockers.length === 0
          ? "Validation pending"
          : "";
  const purchaseReference = review.invoiceNumber
    ? `${review.invoiceNumber} / ${tallyDate(review.invoiceDate)}`
    : "Invoice number / date missing";
  const previewMeasures = review.lines.map(purchasePreviewWeight);
  const previewTotalQuantity = previewMeasures.reduce(
    (total, line) => total + (Number.isFinite(Number(line.quantity)) ? Number(line.quantity) : 0),
    0
  );
  const previewUnits = Array.from(new Set(previewMeasures.map((line) => line.unit)));
  const previewQuantityLabel = previewUnits.length === 1
    ? `${tallyQuantity(previewTotalQuantity)} ${previewUnits[0]}`
    : `${review.lines.length} item${review.lines.length === 1 ? "" : "s"}`;

  // Gate ₹0.00 withholding and TCS rows out of the voucher preview so it matches the actual Tally XML.
  const previewLedgerRows = [
    Number(calculation?.freightAmount || 0) > 0
      ? { ledger: review.freightLedgerName || "Freight inward", rate: review.freightGstRate, amount: calculation?.freightAmount }
      : null,
    calculation?.taxMode === "cgst_sgst"
      ? { ledger: review.cgstLedgerName || "Input CGST", rate: String(Number(calculation.gstRate || 0) / 2), amount: calculation.cgstAmount }
      : calculation?.taxMode === "igst"
        ? { ledger: review.igstLedgerName || "Input IGST", rate: calculation.gstRate, amount: calculation.igstAmount }
        : null,
    calculation?.taxMode === "cgst_sgst"
      ? { ledger: review.sgstLedgerName || "Input SGST", rate: String(Number(calculation.gstRate || 0) / 2), amount: calculation.sgstAmount }
      : null,
    purchaseGoodsTdsActive && Number(calculation?.tds194qAmount || 0) > 0
      ? { ledger: review.tds194qLedgerName || "Purchase TDS", rate: review.tds194qRate, amount: calculation?.tds194qAmount, credit: true }
      : null,
    transporterTdsActive && Number(calculation?.transportTdsAmount || 0) > 0
      ? { ledger: review.transportTdsLedgerName || "Transport TDS", rate: review.transportTdsRate, amount: calculation?.transportTdsAmount, credit: true }
      : null,
    cgstTdsActive
      ? { ledger: review.cgstTdsLedgerName || "CGST TDS", rate: calculation?.gstTdsRate, amount: calculation?.cgstTdsAmount, credit: true }
      : null,
    sgstTdsActive
      ? { ledger: review.sgstTdsLedgerName || "SGST TDS", rate: calculation?.gstTdsRate, amount: calculation?.sgstTdsAmount, credit: true }
      : null,
    igstTdsActive
      ? { ledger: review.igstTdsLedgerName || "IGST TDS", rate: calculation?.gstTdsRate, amount: calculation?.igstTdsAmount, credit: true }
      : null,
    review.tcsReceivable && liveTcsAmount > 0
      ? { ledger: review.tcsLedgerName || "TCS Receivable", amount: String(liveTcsAmount) }
      : null,
    Number(calculation?.roundOffAmount || 0) !== 0
      ? { ledger: review.roundOffLedgerName || "Round-off", amount: calculation?.roundOffAmount }
      : null,
  ].filter(Boolean) as Array<{
    ledger: string;
    rate?: string;
    amount?: string;
    credit?: boolean;
  }>;

  const tallyItems = Array.isArray(payload.tallyPayload?.items)
    ? (payload.tallyPayload.items as Array<Record<string, unknown>>)
    : [];

  return (
    <>
      <section className="scroll-mt-24 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" id="tally-preview">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 sm:px-5">
          <h3 className="text-sm font-semibold text-slate-950">Confirm Purchase voucher</h3>
          <div className={`inline-flex w-fit items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold ${
            remainingCorrectionBlockers.length > 0
              ? "border-rose-200 bg-rose-50 text-rose-700"
              : correctionBlockers.length > 0
                ? "border-amber-200 bg-amber-50 text-amber-700"
                : pendingPreviewCheck || hasUnsavedChanges
                  ? "border-amber-200 bg-amber-50 text-amber-700"
                  : "border-emerald-200 bg-emerald-50 text-emerald-700"
          }`}>
            {remainingCorrectionBlockers.length > 0 || pendingPreviewCheck ? (
              <AlertTriangle className="h-3.5 w-3.5" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" />
            )}
            {remainingCorrectionBlockers.length > 0
              ? `${remainingCorrectionBlockers.length} correction${remainingCorrectionBlockers.length === 1 ? "" : "s"} remaining`
              : correctionBlockers.length > 0
                ? `${correctionBlockers.length} override${correctionBlockers.length === 1 ? "" : "s"} allowed`
                : hasUnsavedChanges
                  ? "Save to check"
                  : pendingPreviewCheck || "Accounting checks passed"}
          </div>
        </header>

        {scopeWarnings("source").length > 0 ? (
          <div className="border-b border-slate-100 p-4 sm:px-5">
            <ReviewWarnings warnings={scopeWarnings("source")} />
          </div>
        ) : null}

        <div className="border-b border-slate-100 bg-[#eef1f7] p-3 sm:p-5">
          <div className="mb-2 flex items-center justify-between gap-3 px-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
            <span>Tally-style voucher preview</span>
            <span className="normal-case tracking-normal text-slate-400 sm:hidden">Swipe to inspect</span>
          </div>
          <div className="overflow-x-auto rounded-sm border border-[#aeb4c0] bg-[#f6f5fb] shadow-[0_1px_2px_rgba(15,23,42,0.08)]">
            <div className="min-h-[560px] min-w-[760px] p-4 text-[12px] leading-5 text-[#111827] sm:p-5">
              <div className="flex items-start justify-between gap-8">
                <div className="flex items-center gap-2">
                  <span className="inline-flex h-5 items-center bg-[#173b70] px-3 text-[11px] font-bold text-white">Purchase</span>
                  <span className="font-semibold">No.</span>
                  <span className="font-bold tabular-nums">{purchaseReference}</span>
                </div>
                <div className="min-w-48 border border-[#d7c700] bg-[#fffbd1] px-4 py-2 text-right">
                  <div className="font-bold tabular-nums">{tallyDate(review.voucherDate)}</div>
                  <div className="text-[10px] text-[#4b5563]">{tallyWeekday(review.voucherDate)}</div>
                </div>
              </div>

              <div className="mt-4 grid grid-cols-[145px_12px_minmax(180px,1fr)_60px_12px_150px] gap-y-1">
                <span>Supplier Invoice No.</span>
                <span>:</span>
                <strong>{review.invoiceNumber || "Missing"}</strong>
                <span>Date</span>
                <span>:</span>
                <strong>{tallyDate(review.invoiceDate)}</strong>

                <span>Party A/c name</span>
                <span>:</span>
                <div className="col-span-4 min-w-0">
                  <strong>{review.supplierLedgerName || "Supplier ledger not selected"}</strong>
                  <div className="text-[9px] italic text-[#657186]">
                    {review.supplierGstin ? `GSTIN ${review.supplierGstin}` : review.supplierName || "Supplier GSTIN missing"}
                  </div>
                </div>

                <span>Purchase ledger</span>
                <span>:</span>
                <div className="col-span-4">
                  <strong>{previewPurchaseLedger}</strong>
                  <div className="text-[9px] italic text-[#657186]">{connection?.companyName || "Tally company not selected"}</div>
                </div>
              </div>

              <div className="mt-5 border-t border-[#9da5b2]">
                <div className="grid grid-cols-[minmax(280px,1fr)_120px_115px_60px_145px] border-b border-[#aeb4c0] px-1 py-1 font-bold">
                  <span>Name of Item</span>
                  <span className="text-right">Quantity</span>
                  <span className="text-right">Rate</span>
                  <span className="text-center">per</span>
                  <span className="text-right">Amount</span>
                </div>
                <div className="min-h-[255px] py-1">
                  {review.lines.map((line) => {
                    const measure = purchasePreviewWeight(line);
                    const tallyItem = tallyItems.find((item) => item.lineId === line.lineId);
                    const convertedUnit = tallyItem && typeof tallyItem.unit === "string" && tallyItem.unit !== measure.unit &&
                      !(measure.unit === "MT" && tonnesPerUnit(tallyItem.unit) === 1)
                      ? `Posts to Tally as ${tallyQuantity(String(tallyItem.quantity ?? ""))} ${tallyItem.unit} @ ${tallyAmount(String(tallyItem.rate ?? ""))}`
                      : null;
                    return (
                      <div className="grid grid-cols-[minmax(280px,1fr)_120px_115px_60px_145px] items-start px-1 py-1" key={line.lineId}>
                        <div className="pr-5">
                          <strong>{line.stockItemName || line.description || "Item not mapped"}</strong>
                          <div className="text-[9px] text-[#657186]">{line.description || `HSN ${line.hsn || "missing"}`}</div>
                          {convertedUnit ? <div className="text-[9px] font-semibold text-[#173b70]">{convertedUnit}</div> : null}
                        </div>
                        <strong className="text-right tabular-nums">{tallyQuantity(measure.quantity)}</strong>
                        <strong className="text-right tabular-nums">{tallyAmount(measure.rate)}</strong>
                        <span className="text-center">{measure.unit || "—"}</span>
                        <strong className="text-right tabular-nums">{tallyAmount(line.taxableAmount)}</strong>
                      </div>
                    );
                  })}
                  {previewLedgerRows.map((row, index) => (
                    <div className="grid grid-cols-[minmax(280px,1fr)_120px_115px_60px_145px] px-1 py-0.5" key={`${row.ledger}-${index}`}>
                      <strong>{row.ledger}</strong>
                      <span />
                      <span className="text-right tabular-nums">
                        {row.rate && Number(row.rate) > 0
                          ? `${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(Number(row.rate))} %`
                          : ""}
                      </span>
                      <span />
                      <strong className="text-right tabular-nums">{tallyAmount(row.amount, { credit: row.credit })}</strong>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border-t border-[#9da5b2] pt-3">
                <div className="grid grid-cols-[210px_1fr] gap-y-2">
                  <span>Supplier e-way bill</span>
                  <strong>{review.ewayBill?.record
                    ? `${review.ewayBill.number} / ${review.ewayBill.date ? formatShortDate(review.ewayBill.date) : "Generation date required"}`
                    : "Not recorded"}</strong>
                  <span>Narration</span>
                  <strong className="whitespace-pre-wrap">: &nbsp; {review.narration || "No narration"}</strong>
                </div>
                <div className="mt-4 ml-auto grid w-[62%] min-w-[520px] grid-cols-[minmax(120px,1fr)_180px_145px] items-center border-y border-[#9da5b2] py-1 font-bold">
                  <span className="row-span-3 text-center tabular-nums">{previewQuantityLabel}</span>
                  <span className="text-right text-[10px] uppercase tracking-wide text-[#657186]">Supplier invoice total</span>
                  <span className="text-right tabular-nums">{tallyAmount(String(liveCalculatedInvoiceTotal))}</span>
                  <span className="text-right text-[10px] uppercase tracking-wide text-[#657186]">Less: TDS / withholding</span>
                  <span className="text-right tabular-nums">{tallyAmount(String(liveWithholdingTotal), { credit: true })}</span>
                  <span className="text-right text-[10px] uppercase tracking-wide">Net payable</span>
                  <span className="text-right text-[14px] tabular-nums">{tallyAmount(String(liveCalculatedPayable))}</span>
                </div>
              </div>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
            <span>Purchase number: {purchaseReference}</span>
            <span className={`font-semibold ${Math.abs(liveTotalDifference) > 1 ? "text-rose-600" : "text-emerald-700"}`}>
              Supplier invoice difference {money(String(liveTotalDifference))}
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-2 border-t border-slate-100 px-4 py-3 sm:flex-row sm:items-center sm:px-5">
          <div className={`flex shrink-0 items-center gap-1.5 text-[11px] font-semibold ${
            payload.sourceFileId ? "text-emerald-700" : "text-rose-700"
          }`}>
            {payload.sourceFileId ? <FileCheck2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
            <span>{payload.sourceFileId ? "Invoice PDF attached" : "Invoice PDF missing"}</span>
            <button
              className="ml-1 text-slate-500 underline decoration-slate-300 underline-offset-2 hover:text-slate-900 disabled:no-underline disabled:opacity-40"
              disabled={!payload.sourceFileId}
              onClick={onOpenSource}
              type="button"
            >
              Open
            </button>
          </div>
          <label className="flex min-w-0 flex-1 items-center gap-2 sm:ml-4">
            <span className="shrink-0 text-[11px] font-semibold text-slate-500">Narration</span>
            <input
              className="h-8 min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs outline-none transition focus:border-emerald-500 focus:bg-white focus:ring-2 focus:ring-emerald-100 disabled:text-slate-500"
              disabled={locked}
              onChange={(event) => onUpdateReview("narration", event.target.value)}
              value={review.narration}
            />
          </label>
        </div>
      </section>

      <Dialog onOpenChange={onConfirmOpenChange} open={confirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send this Purchase voucher to Tally?</DialogTitle>
            <DialogDescription>
              Kalika will create the voucher in the selected Tally company. The packet decision will not change.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-5 overflow-hidden rounded-2xl border border-slate-200">
            {[
              ["Company", connection?.companyName || "Missing"],
              ["Company GSTIN", connection?.companyGstin || "Missing"],
              ["Supplier invoice", review.invoiceNumber || "Missing"],
              ["Supplier ledger", review.supplierLedgerName || "Missing"],
              ["Final payable", money(String(liveCalculatedPayable))],
            ].map(([label, value]) => (
              <div className="grid grid-cols-[140px_1fr] border-b border-slate-100 px-4 py-3 text-sm last:border-b-0" key={label}>
                <span className="text-slate-500">{label}</span>
                <strong className="text-right text-slate-900">{value}</strong>
              </div>
            ))}
          </div>
          {acknowledgementWarnings.length > 0 ? (
            <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3">
              <input
                checked={warningsAcknowledged}
                className="mt-0.5 h-4 w-4 rounded border-amber-300 accent-amber-700"
                onChange={(event) => onWarningsAcknowledgedChange(event.target.checked)}
                type="checkbox"
              />
              <span className="min-w-0">
                <span className="block text-xs font-semibold text-amber-950">
                  Acknowledge {acknowledgementWarnings.length} validation warning{acknowledgementWarnings.length === 1 ? "" : "s"}
                </span>
                <span className="mt-1 block text-[11px] leading-4 text-amber-800">
                  {acknowledgementWarnings.map((warning) => warning.label).join(" · ")}
                </span>
              </span>
            </label>
          ) : null}
          {Number(calculation?.totalDifference || 0) !== 0 && !payload.source?.invoiceRoundOffAmount ? (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
              <span>The invoice does not reconcile and no source round-off was extracted.</span>
              <a className="shrink-0 font-semibold underline underline-offset-2" href={`/cases/${caseId}`}>
                Correct extracted invoice
              </a>
            </div>
          ) : null}
          {hasUnsavedChanges || saving ? (
            <p role="status" className="text-sm">{error || "Saving and checking your latest changes..."}</p>
          ) : !canApprove ? (
            <p role="status" className="text-sm">Review the remaining corrections before sending.</p>
          ) : null}
          <DialogFooter>
            <Button disabled={queueing} onClick={() => onConfirmOpenChange(false)} variant="outline">Cancel</Button>
            <Button
              className="bg-emerald-700 text-white hover:bg-emerald-800"
              disabled={!canApprove || saving || queueing || tallyReviewRefreshing || staleMastersBlocking || (acknowledgementWarnings.length > 0 && !warningsAcknowledged)}
              onClick={onApproveAndQueue}
            >
              {queueing || tallyReviewRefreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              {tallyReviewRefreshing
                ? "Checking Tally data"
                : staleMastersBlocking
                  ? "Refresh Tally data first"
                  : "Approve and send"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
});
