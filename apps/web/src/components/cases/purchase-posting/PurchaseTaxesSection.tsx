"use client";

import { memo, type ReactNode } from "react";
import { AlertTriangle, ChevronDown, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type {
  TallyMasterOption,
  TallyPostingIssue,
  TallyPostingResponse,
  TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import {
  money,
  moneyOrMissing,
  numericDifference,
  stateLabel,
  tallyDate,
} from "./formatters";
import {
  Field,
  MasterCombobox,
  ReviewWarnings,
  inputClass,
  type MasterContextProps,
} from "./PurchaseFieldControls";

export type PurchaseTaxesCalculation = NonNullable<TallyPostingResponse["calculation"]>;

export type PurchaseTaxesSectionProps = {
  payload: TallyPostingResponse;
  review: TallyPostingReview;
  calculation: PurchaseTaxesCalculation | null;
  calculationReady: boolean;
  locked: boolean;
  saving: boolean;
  refreshingMasters: boolean;
  masterSelectionDisabled: boolean;
  missingApplicableTaxMasters: boolean;
  mastersNeedSync: boolean;
  editingGstRate: boolean;
  onToggleEditGstRate: () => void;
  onRefreshMasters: () => void;
  masterContext: MasterContextProps;
  deductionSwitches: ReactNode;
  purchaseGoodsTdsActive: boolean;
  tds194qBasisPreview: number;
  tds194qAmountPreview: number;
  cgstTdsActive: boolean;
  sgstTdsActive: boolean;
  igstTdsActive: boolean;
  transporterTdsActive: boolean;
  gstTdsOnWithoutAmount: boolean;
  showFreight: boolean;
  showRoundOff: boolean;
  tallyRoundOff: number;
  signedRoundOff: string;
  liveTcsAmount: number;
  liveCalculatedPayable: number;
  liveTotalDifference: number;
  cgstOptions: TallyMasterOption[];
  cgstSuggestedNames: string[];
  sgstOptions: TallyMasterOption[];
  sgstSuggestedNames: string[];
  igstOptions: TallyMasterOption[];
  igstSuggestedNames: string[];
  freightOptions: TallyMasterOption[];
  freightSuggestedNames: string[];
  tds194qOptions: TallyMasterOption[];
  tds194qSuggestedNames: string[];
  transportTdsOptions: TallyMasterOption[];
  transportTdsSuggestedNames: string[];
  cgstTdsOptions: TallyMasterOption[];
  cgstTdsSuggestedNames: string[];
  sgstTdsOptions: TallyMasterOption[];
  sgstTdsSuggestedNames: string[];
  igstTdsOptions: TallyMasterOption[];
  igstTdsSuggestedNames: string[];
  tcsOptions: TallyMasterOption[];
  tcsSuggestedNames: string[];
  roundOffOptions: TallyMasterOption[];
  roundOffSuggestedNames: string[];
  scopeIssues: (scope: TallyPostingIssue["scope"], codes?: string[]) => TallyPostingIssue[];
  scopeWarnings: (scope: TallyPostingIssue["scope"]) => TallyPostingIssue[];
  onUpdateReview: <K extends keyof TallyPostingReview>(key: K, value: TallyPostingReview[K]) => void;
};

export const PurchaseTaxesSection = memo(function PurchaseTaxesSection({
  payload,
  review,
  calculation,
  calculationReady,
  locked,
  refreshingMasters,
  masterSelectionDisabled,
  missingApplicableTaxMasters,
  mastersNeedSync,
  editingGstRate,
  onToggleEditGstRate,
  onRefreshMasters,
  masterContext,
  deductionSwitches,
  purchaseGoodsTdsActive,
  tds194qBasisPreview,
  tds194qAmountPreview,
  cgstTdsActive,
  sgstTdsActive,
  igstTdsActive,
  transporterTdsActive,
  gstTdsOnWithoutAmount,
  showFreight,
  showRoundOff,
  tallyRoundOff,
  signedRoundOff,
  liveTcsAmount,
  liveCalculatedPayable,
  liveTotalDifference,
  cgstOptions,
  cgstSuggestedNames,
  sgstOptions,
  sgstSuggestedNames,
  igstOptions,
  igstSuggestedNames,
  freightOptions,
  freightSuggestedNames,
  tds194qOptions,
  tds194qSuggestedNames,
  transportTdsOptions,
  transportTdsSuggestedNames,
  cgstTdsOptions,
  cgstTdsSuggestedNames,
  sgstTdsOptions,
  sgstTdsSuggestedNames,
  igstTdsOptions,
  igstTdsSuggestedNames,
  tcsOptions,
  tcsSuggestedNames,
  roundOffOptions,
  roundOffSuggestedNames,
  scopeIssues,
  scopeWarnings,
  onUpdateReview,
}: PurchaseTaxesSectionProps) {
  const connection = payload.connection;
  const invoiceTaxKnown = Boolean(payload.source?.invoiceTaxAmount?.trim());
  const invoiceTotalKnown = Boolean(payload.source?.invoiceTotal?.trim());
  const invoiceCgstTdsKnown = Boolean(payload.source?.invoiceCgstTdsAmount?.trim());
  const invoiceSgstTdsKnown = Boolean(payload.source?.invoiceSgstTdsAmount?.trim());
  const invoiceIgstTdsKnown = Boolean(payload.source?.invoiceIgstTdsAmount?.trim());
  const invoiceTcsKnown = Boolean(payload.source?.invoiceTcsAmount?.trim());

  const extractedCgst = payload.source?.lines.reduce((sum, line) => sum + Number(line.invoiceCgstAmount || 0), 0) ?? 0;
  const extractedSgst = payload.source?.lines.reduce((sum, line) => sum + Number(line.invoiceSgstAmount || 0), 0) ?? 0;
  const halfInvoiceGst = invoiceTaxKnown ? String(Number(payload.source?.invoiceTaxAmount) / 2) : null;
  const cgstInvoiceAmount =
    calculation?.taxMode === "cgst_sgst" ? (extractedCgst ? String(extractedCgst) : halfInvoiceGst) : null;
  const sgstInvoiceAmount =
    calculation?.taxMode === "cgst_sgst" ? (extractedSgst ? String(extractedSgst) : halfInvoiceGst) : null;
  const igstInvoiceAmount =
    calculation?.taxMode === "igst" && invoiceTaxKnown
      ? payload.source?.invoiceTaxAmount ?? null
      : null;

  const gstTdsNotAppliedReason = (() => {
    if (!calculation) return "";
    const scrapBasis = Number(calculation.gstTdsBasisAmount || 0);
    if (calculation.scrapGstTdsEligible) {
      return "The invoice does not print a GST TDS amount. Check the invoice and the GST TDS settings.";
    }
    if (scrapBasis <= 0) {
      return "The invoice does not print a GST TDS amount, and it has no MS scrap (HSN 7204) lines for the automatic scrap GST TDS.";
    }
    if (review.invoiceDate && review.invoiceDate < "2024-10-10") {
      return `The automatic scrap GST TDS applies only to invoices dated on or after 10 Oct 2024. This invoice is dated ${tallyDate(review.invoiceDate)}, and it does not print a GST TDS amount.`;
    }
    if (calculation.taxMode === "unknown") {
      return "The supplier or buyer GSTIN is missing or invalid, so the tax type cannot be worked out.";
    }
    return "The invoice does not print a GST TDS amount and the automatic scrap GST TDS conditions are not met.";
  })();

  return (
    <section className="scroll-mt-4 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" id="tally-taxes">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 sm:px-5">
        <h3 className="text-sm font-semibold text-slate-950">Taxes</h3>
        {(missingApplicableTaxMasters || mastersNeedSync) ? (
          <Button
            aria-label="Refresh Tally tax ledgers"
            className="h-7 w-7"
            disabled={!connection?.id || !connection.companyName || refreshingMasters || locked}
            onClick={onRefreshMasters}
            size="icon"
            title="Refresh Tally tax ledgers"
            variant="outline"
          >
            {refreshingMasters ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </Button>
        ) : null}
      </header>

      <div className="space-y-1 px-4 pb-4 sm:px-5">
        <ReviewWarnings warnings={scopeWarnings("tax")} />
        <div className="border-b border-slate-100 py-2.5" id="field-gst-rate">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
            <strong className="text-slate-900">
              {calculation?.taxMode === "cgst_sgst" ? "CGST + SGST" : calculation?.taxMode === "igst" ? "IGST" : "Tax mode missing"}
            </strong>
            <span className="text-slate-400">·</span>
            <span className="text-slate-600">{stateLabel(calculation?.supplierStateCode)} → {stateLabel(calculation?.buyerStateCode)}</span>
            <span className="text-slate-400">·</span>
            <strong className={review.gstRate ? "text-slate-900" : "text-rose-600"}>{review.gstRate ? `${review.gstRate}% GST` : "GST rate missing"}</strong>
            {!locked ? (
              <button className="ml-auto font-semibold text-emerald-700 hover:text-emerald-900" onClick={onToggleEditGstRate} type="button">
                {editingGstRate ? "Done" : "Edit"}
              </button>
            ) : null}
          </div>
          {editingGstRate ? (
            <div className="mt-2 border-t border-slate-100 pt-3">
              <div className="max-w-xs">
                <Field
                  id="field-gst-rate-input"
                  disabled={locked}
                  issues={scopeIssues("tax", ["GST_RATE_REQUIRED"])}
                  label="Confirmed GST rate %"
                  onChange={(value) => onUpdateReview("gstRate", value)}
                  sourceValue={payload.source?.invoiceTaxRate}
                  value={review.gstRate}
                />
              </div>
            </div>
          ) : null}
        </div>

        <div className="border-b border-slate-100">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 py-2.5">
            {deductionSwitches}
            {purchaseGoodsTdsActive ? (
              <details className="group basis-full border-t border-slate-100 pt-2">
                <summary className="cursor-pointer list-none text-[10px] font-semibold text-slate-500 hover:text-slate-800">
                  194Q basis and rounding <ChevronDown className="ml-1 inline h-3 w-3 transition group-open:rotate-180" />
                </summary>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  <Field compact disabled={locked} issues={scopeIssues("tax", ["TDS_194Q_BASIS_REQUIRED"])} label="Taxable basis" onChange={(value) => onUpdateReview("tds194qBasisAmount", value)} sourceValue={calculation?.basicAmount} value={review.tds194qBasisAmount || calculation?.basicAmount || ""} />
                  <Field compact disabled={locked} issues={scopeIssues("tax", ["TDS_194Q_RATE_REQUIRED"])} label="TDS rate %" onChange={(value) => onUpdateReview("tds194qRate", value)} value={review.tds194qRate} />
                  <label className="block text-[11px] font-medium text-slate-600">
                    Rounding
                    <select className={`${inputClass} mt-1 h-8 text-xs`} disabled={locked} onChange={(event) => onUpdateReview("tds194qRounding", event.target.value as TallyPostingReview["tds194qRounding"])} value={review.tds194qRounding}>
                      <option value="nearest_rupee">Nearest rupee</option>
                      <option value="paise">Exact paise</option>
                    </select>
                  </label>
                </div>
              </details>
            ) : null}
          </div>
        </div>

        {!calculationReady ? (
          <div className="flex flex-col gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
              <div>
                <div className="text-sm font-semibold text-amber-950">Calculation is waiting for reviewed invoice values</div>
                <p className="mt-1 text-xs leading-5 text-amber-800">
                  Complete every item&apos;s quantity, rate and taxable amount, confirm the GST rate, and verify the supplier and buyer states. Amounts are intentionally not shown as zero while this is incomplete.
                </p>
              </div>
            </div>
            <Button onClick={() => document.getElementById("tally-items")?.scrollIntoView({ behavior: "smooth", block: "start" })} size="sm" variant="outline">
              Review item values
            </Button>
          </div>
        ) : (
          <div>
            <div className="flex items-center justify-between gap-3 py-2.5 text-[11px]">
              <span className="font-semibold text-slate-700">Ledger reconciliation</span>
              <span className="ml-auto text-slate-500">
                Payable <strong className="text-slate-900">{money(String(liveCalculatedPayable))}</strong>
                {invoiceTotalKnown ? (
                  <span className={`ml-2 font-semibold ${Math.abs(liveTotalDifference) > 1 ? "text-rose-600" : "text-emerald-700"}`}>
                    Δ {money(String(liveTotalDifference))}
                  </span>
                ) : null}
              </span>
            </div>
            <div className="space-y-3 border-t border-slate-100">
              <div className="overflow-x-auto">
                <div className="min-w-[740px]">
                  <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 bg-slate-50 px-3 py-2 text-[9px] font-semibold uppercase tracking-wide text-slate-500">
                    <div>Component</div>
                    <div>Taxable basis</div>
                    <div>On invoice</div>
                    <div>Calculated</div>
                    <div className="flex items-center gap-1.5">
                      <span>Tally ledger</span>
                      <span className="inline-flex items-center gap-1 text-[8px] text-emerald-700">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                        Live
                      </span>
                    </div>
                    <div>Difference</div>
                  </div>

                  {showFreight ? (
                    <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                      <div>
                        <div className="text-xs font-semibold text-slate-900">Freight inward</div>
                        <div className="mt-0.5 text-[10px] text-slate-400">Separate charge</div>
                      </div>
                      <Field id="field-freight-rate" disabled={locked} issues={scopeIssues("tax", ["FREIGHT_GST_RATE_REQUIRED"])} label="GST rate %" onChange={(value) => onUpdateReview("freightGstRate", value)} sourceValue={payload.source?.invoiceFreightGstRate} value={review.freightGstRate} />
                      <div className="pt-1 text-xs text-slate-700">{moneyOrMissing(payload.source?.invoiceFreightAmount)}</div>
                      <Field disabled={locked} label="Freight amount" onChange={(value) => onUpdateReview("freightAmount", value)} sourceValue={payload.source?.invoiceFreightAmount} value={review.freightAmount} />
                      <MasterCombobox {...masterContext} compact hideLabel id="field-freight-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["FREIGHT_LEDGER_REQUIRED"])} label="Freight ledger" onChange={(value) => onUpdateReview("freightLedgerName", value)} options={freightOptions} suggestedNames={freightSuggestedNames} value={review.freightLedgerName} />
                      <div className="pt-1 text-xs font-semibold text-slate-400">Charge</div>
                    </div>
                  ) : null}

                  {calculation?.taxMode === "cgst_sgst" ? (
                    <>
                      <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                        <div>
                          <div className="text-xs font-semibold text-slate-900">Input CGST</div>
                          <div className="mt-0.5 text-[10px] text-slate-400">{Number(review.gstRate) / 2}%</div>
                        </div>
                        <div className="pt-1 text-xs text-slate-700">{money(calculation.gstTaxableAmount)}</div>
                        <div className={`pt-1 text-xs ${invoiceTaxKnown ? "text-slate-700" : "font-medium text-amber-700"}`}>{moneyOrMissing(cgstInvoiceAmount)}</div>
                        <div className="pt-1 text-xs font-semibold text-slate-900">{money(calculation.cgstAmount)}</div>
                        <MasterCombobox {...masterContext} compact hideLabel id="field-cgst-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["CGST_LEDGER_REQUIRED"])} label="CGST purchase ledger" onChange={(value) => onUpdateReview("cgstLedgerName", value)} options={cgstOptions} suggestedNames={cgstSuggestedNames} value={review.cgstLedgerName} />
                        <div className={`pt-1 text-xs font-semibold ${invoiceTaxKnown && Math.abs(Number(numericDifference(cgstInvoiceAmount, calculation.cgstAmount))) > 1 ? "text-rose-600" : invoiceTaxKnown ? "text-emerald-700" : "text-slate-400"}`}>
                          {invoiceTaxKnown ? money(numericDifference(cgstInvoiceAmount, calculation.cgstAmount)) : "—"}
                        </div>
                      </div>
                      <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                        <div>
                          <div className="text-xs font-semibold text-slate-900">Input SGST</div>
                          <div className="mt-0.5 text-[10px] text-slate-400">{Number(review.gstRate) / 2}%</div>
                        </div>
                        <div className="pt-1 text-xs text-slate-700">{money(calculation.gstTaxableAmount)}</div>
                        <div className={`pt-1 text-xs ${invoiceTaxKnown ? "text-slate-700" : "font-medium text-amber-700"}`}>{moneyOrMissing(sgstInvoiceAmount)}</div>
                        <div className="pt-1 text-xs font-semibold text-slate-900">{money(calculation.sgstAmount)}</div>
                        <MasterCombobox {...masterContext} compact hideLabel id="field-sgst-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["SGST_LEDGER_REQUIRED"])} label="SGST purchase ledger" onChange={(value) => onUpdateReview("sgstLedgerName", value)} options={sgstOptions} suggestedNames={sgstSuggestedNames} value={review.sgstLedgerName} />
                        <div className={`pt-1 text-xs font-semibold ${invoiceTaxKnown && Math.abs(Number(numericDifference(sgstInvoiceAmount, calculation.sgstAmount))) > 1 ? "text-rose-600" : invoiceTaxKnown ? "text-emerald-700" : "text-slate-400"}`}>
                          {invoiceTaxKnown ? money(numericDifference(sgstInvoiceAmount, calculation.sgstAmount)) : "—"}
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                      <div>
                        <div className="text-xs font-semibold text-slate-900">Input IGST</div>
                        <div className="mt-0.5 text-[10px] text-slate-400">{review.gstRate}%</div>
                      </div>
                      <div className="pt-1 text-xs text-slate-700">{money(calculation?.gstTaxableAmount)}</div>
                      <div className={`pt-1 text-xs ${invoiceTaxKnown ? "text-slate-700" : "font-medium text-amber-700"}`}>{moneyOrMissing(igstInvoiceAmount)}</div>
                      <div className="pt-1 text-xs font-semibold text-slate-900">{money(calculation?.igstAmount)}</div>
                      <MasterCombobox {...masterContext} compact hideLabel id="field-igst-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["IGST_LEDGER_REQUIRED"])} label="IGST purchase ledger" onChange={(value) => onUpdateReview("igstLedgerName", value)} options={igstOptions} suggestedNames={igstSuggestedNames} value={review.igstLedgerName} />
                      <div className={`pt-1 text-xs font-semibold ${invoiceTaxKnown && Math.abs(Number(numericDifference(igstInvoiceAmount, calculation?.igstAmount))) > 1 ? "text-rose-600" : invoiceTaxKnown ? "text-emerald-700" : "text-slate-400"}`}>
                        {invoiceTaxKnown ? money(numericDifference(igstInvoiceAmount, calculation?.igstAmount)) : "—"}
                      </div>
                    </div>
                  )}

                  {purchaseGoodsTdsActive ? (
                    <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                      <div>
                        <div className="whitespace-nowrap text-xs font-semibold text-slate-900">Purchase TDS</div>
                        <label className="mt-1 flex h-5 items-center gap-1 text-[10px] text-slate-500" id="field-tds-194q-rate">
                          <span>Goods</span>
                          <span aria-hidden="true">·</span>
                          <input
                            aria-invalid={Boolean(scopeIssues("tax", ["TDS_194Q_RATE_REQUIRED"]).length)}
                            aria-label="Purchase TDS rate percentage"
                            className={`h-5 w-10 rounded border bg-white px-1 text-center text-[10px] font-semibold leading-none text-slate-700 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 disabled:cursor-not-allowed disabled:bg-slate-50 ${scopeIssues("tax", ["TDS_194Q_RATE_REQUIRED"]).length ? "border-rose-300" : "border-slate-200"}`}
                            disabled={locked}
                            inputMode="decimal"
                            onChange={(event) => onUpdateReview("tds194qRate", event.target.value)}
                            value={review.tds194qRate}
                          />
                          <span>%</span>
                        </label>
                      </div>
                      <div className="text-[11px] font-medium leading-4 text-slate-500">Reviewer confirmed</div>
                      <div className="pt-1 text-xs text-slate-700">{money(String(tds194qBasisPreview))}</div>
                      <div className="pt-1 text-xs font-semibold text-slate-900">{money(String(tds194qAmountPreview))}</div>
                      <MasterCombobox {...masterContext} compact hideLabel id="field-tds-194q-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["TDS_194Q_LEDGER_REQUIRED"])} label="Purchase TDS ledger" onChange={(value) => onUpdateReview("tds194qLedgerName", value)} options={tds194qOptions} suggestedNames={tds194qSuggestedNames} value={review.tds194qLedgerName} />
                      <div className="pt-1 text-[10px] font-semibold text-emerald-700">Enabled</div>
                    </div>
                  ) : null}

                  {cgstTdsActive || sgstTdsActive ? (
                    <>
                      {cgstTdsActive ? (
                        <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                          <div>
                            <div className="text-xs font-semibold text-slate-900">CGST TDS</div>
                            <div className="mt-0.5 text-[10px] text-slate-400">{calculation?.gstTdsRate || "1"}%</div>
                          </div>
                          <div className="pt-1 text-[11px] font-medium text-slate-500">{calculation?.gstTdsAutomatic ? `Scrap basis ${money(calculation.gstTdsBasisAmount)}` : "Confirmed on invoice"}</div>
                          <div className="pt-1 text-xs text-slate-700">{calculation?.gstTdsAutomatic ? "Automatic" : moneyOrMissing(payload.source?.invoiceCgstTdsAmount)}</div>
                          <div className="text-xs font-semibold text-slate-900">{money(calculation?.cgstTdsAmount)}</div>
                          <MasterCombobox {...masterContext} compact hideLabel id="field-cgst-tds-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["CGST_TDS_LEDGER_REQUIRED"])} label="CGST TDS ledger" onChange={(value) => onUpdateReview("cgstTdsLedgerName", value)} options={cgstTdsOptions} suggestedNames={cgstTdsSuggestedNames} value={review.cgstTdsLedgerName} />
                          <div className={`pt-1 text-xs font-semibold ${invoiceCgstTdsKnown && Math.abs(Number(numericDifference(payload.source?.invoiceCgstTdsAmount, calculation?.cgstTdsAmount))) > 1 ? "text-rose-600" : invoiceCgstTdsKnown ? "text-emerald-700" : "text-slate-400"}`}>
                            {invoiceCgstTdsKnown ? money(numericDifference(payload.source?.invoiceCgstTdsAmount, calculation?.cgstTdsAmount)) : "—"}
                          </div>
                        </div>
                      ) : null}
                      {sgstTdsActive ? (
                        <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                          <div>
                            <div className="text-xs font-semibold text-slate-900">SGST TDS</div>
                            <div className="mt-0.5 text-[10px] text-slate-400">{calculation?.gstTdsRate || "1"}%</div>
                          </div>
                          <div className="pt-1 text-[11px] font-medium text-slate-500">{calculation?.gstTdsAutomatic ? `Scrap basis ${money(calculation.gstTdsBasisAmount)}` : "Confirmed on invoice"}</div>
                          <div className="pt-1 text-xs text-slate-700">{calculation?.gstTdsAutomatic ? "Automatic" : moneyOrMissing(payload.source?.invoiceSgstTdsAmount)}</div>
                          <div className="pt-1 text-xs font-semibold text-slate-900">{money(calculation?.sgstTdsAmount)}</div>
                          <MasterCombobox {...masterContext} compact hideLabel id="field-sgst-tds-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["SGST_TDS_LEDGER_REQUIRED"])} label="SGST TDS ledger" onChange={(value) => onUpdateReview("sgstTdsLedgerName", value)} options={sgstTdsOptions} suggestedNames={sgstTdsSuggestedNames} value={review.sgstTdsLedgerName} />
                          <div className={`pt-1 text-xs font-semibold ${invoiceSgstTdsKnown && Math.abs(Number(numericDifference(payload.source?.invoiceSgstTdsAmount, calculation?.sgstTdsAmount))) > 1 ? "text-rose-600" : invoiceSgstTdsKnown ? "text-emerald-700" : "text-slate-400"}`}>
                            {invoiceSgstTdsKnown ? money(numericDifference(payload.source?.invoiceSgstTdsAmount, calculation?.sgstTdsAmount)) : "—"}
                          </div>
                        </div>
                      ) : null}
                    </>
                  ) : igstTdsActive ? (
                    <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                      <div>
                        <div className="text-xs font-semibold text-slate-900">IGST TDS</div>
                        <div className="mt-0.5 text-[10px] text-slate-400">{calculation?.gstTdsRate || "2"}%</div>
                      </div>
                      <div className="pt-1 text-[11px] font-medium text-slate-500">{calculation?.gstTdsAutomatic ? `Scrap basis ${money(calculation.gstTdsBasisAmount)}` : "Confirmed on invoice"}</div>
                      <div className="pt-1 text-xs text-slate-700">{calculation?.gstTdsAutomatic ? "Automatic" : moneyOrMissing(payload.source?.invoiceIgstTdsAmount)}</div>
                      <div className="text-xs font-semibold text-slate-900">{money(calculation?.igstTdsAmount)}</div>
                      <MasterCombobox {...masterContext} compact hideLabel id="field-igst-tds-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["IGST_TDS_LEDGER_REQUIRED"])} label="IGST TDS ledger" onChange={(value) => onUpdateReview("igstTdsLedgerName", value)} options={igstTdsOptions} suggestedNames={igstTdsSuggestedNames} value={review.igstTdsLedgerName} />
                      <div className={`pt-1 text-xs font-semibold ${invoiceIgstTdsKnown && Math.abs(Number(numericDifference(payload.source?.invoiceIgstTdsAmount, calculation?.igstTdsAmount))) > 1 ? "text-rose-600" : invoiceIgstTdsKnown ? "text-emerald-700" : "text-slate-400"}`}>
                        {invoiceIgstTdsKnown ? money(numericDifference(payload.source?.invoiceIgstTdsAmount, calculation?.igstTdsAmount)) : "—"}
                      </div>
                    </div>
                  ) : null}

                  {gstTdsOnWithoutAmount ? (
                    <div className="border-t border-slate-100 bg-amber-50 px-3 py-2 text-xs text-amber-800" id="gst-tds-not-applied">
                      <span className="font-semibold">GST TDS is on, but no amount applies, so no row was added.</span>{" "}
                      {gstTdsNotAppliedReason}
                    </div>
                  ) : null}

                  {transporterTdsActive ? (
                    <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                      <div className="text-xs font-semibold text-slate-900">Transport TDS</div>
                      <div className="pt-1 text-xs text-slate-700">{money(calculation?.freightAmount)}</div>
                      <div className="pt-1 text-xs text-slate-700">{moneyOrMissing(payload.source?.invoiceTransportTdsAmount)}</div>
                      <Field id="field-transport-tds-rate" disabled={locked} issues={scopeIssues("tax", ["TRANSPORT_TDS_RATE_REQUIRED"])} label={`Calculated ${money(calculation?.transportTdsAmount)} · rate %`} onChange={(value) => onUpdateReview("transportTdsRate", value)} sourceValue={payload.source?.invoiceTransportTdsRate} value={review.transportTdsRate} />
                      <MasterCombobox {...masterContext} compact hideLabel id="field-transport-tds-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["TRANSPORT_TDS_LEDGER_REQUIRED"])} label="Transport TDS ledger" onChange={(value) => onUpdateReview("transportTdsLedgerName", value)} options={transportTdsOptions} suggestedNames={transportTdsSuggestedNames} value={review.transportTdsLedgerName} />
                      <div className="pt-1 text-xs font-semibold text-slate-400">Deduction</div>
                    </div>
                  ) : null}

                  {review.tcsReceivable ? (
                    <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                      <div className="text-xs font-semibold text-slate-900">TCS Receivable</div>
                      <div className="pt-1 text-xs text-slate-400">Adjustment</div>
                      <div className={`pt-1 text-xs ${invoiceTcsKnown ? "text-slate-700" : "font-medium text-amber-700"}`}>{moneyOrMissing(payload.source?.invoiceTcsAmount)}</div>
                      <Field compact hideLabel id="field-tcs-amount" disabled={locked} issues={scopeIssues("tax", ["TCS_AMOUNT_REQUIRED"])} label="Confirmed TCS amount" onChange={(value) => onUpdateReview("tcsAmount", value)} sourceValue={payload.source?.invoiceTcsAmount} value={review.tcsAmount} />
                      <MasterCombobox {...masterContext} compact hideLabel id="field-tcs-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["TCS_LEDGER_REQUIRED"])} label="TCS Receivable ledger" onChange={(value) => onUpdateReview("tcsLedgerName", value)} options={tcsOptions} suggestedNames={tcsSuggestedNames} value={review.tcsLedgerName} />
                      <div className={`pt-1 text-xs font-semibold ${invoiceTcsKnown && Math.abs(Number(numericDifference(payload.source?.invoiceTcsAmount, review.tcsAmount))) > 1 ? "text-rose-600" : invoiceTcsKnown ? "text-emerald-700" : "text-slate-400"}`}>
                        {invoiceTcsKnown ? money(numericDifference(payload.source?.invoiceTcsAmount, review.tcsAmount)) : "—"}
                      </div>
                    </div>
                  ) : null}

                  {showRoundOff ? (
                    <div className="grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2">
                      <div className="text-xs font-semibold text-slate-900">Round-off</div>
                      <div className="pt-1 text-xs text-slate-400">To whole rupee</div>
                      <div className="pt-1 text-xs text-slate-400">—</div>
                      <div className="pt-1 text-xs font-semibold text-slate-900" title="Rounds the final payable after deductions to a whole rupee">{signedRoundOff}</div>
                      <MasterCombobox {...masterContext} compact hideLabel id="field-round-off-ledger" disabled={masterSelectionDisabled} emptyMessage="No live Tally ledger is available." issues={scopeIssues("tax", ["ROUND_OFF_LEDGER_REQUIRED"])} label="Round-off ledger" onChange={(value) => onUpdateReview("roundOffLedgerName", value)} options={roundOffOptions} suggestedNames={roundOffSuggestedNames} value={review.roundOffLedgerName} />
                      <div className="pt-1 text-xs text-slate-400">—</div>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="rounded-xl border border-[#e5ddd0] bg-[#f5f0e8] px-3.5 py-3 text-slate-900">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                  <div>
                    <div className="text-[9px] font-semibold uppercase tracking-wide text-[#8a7f72]">Calculated payable</div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
                      <span>{money(calculation?.basicAmount)} basic</span>
                      {Number(calculation?.freightAmount) > 0 ? (
                        <>
                          <span className="text-[#8a7f72]">+</span>
                          <span>{money(calculation?.freightAmount)} freight</span>
                        </>
                      ) : null}
                      <span className="text-[#8a7f72]">+</span>
                      <span>{money(calculation?.gstAmount)} GST</span>
                      <span className="text-[#8a7f72]">−</span>
                      <span>{money(calculation?.totalWithholdingAmount)} deductions</span>
                      <span className="text-[#8a7f72]">+</span>
                      <span>{money(String(liveTcsAmount))} TCS</span>
                      {showRoundOff ? (
                        <>
                          <span className="text-[#8a7f72]">{tallyRoundOff > 0 ? "+" : "−"}</span>
                          <span>{money(String(Math.abs(tallyRoundOff)))} round-off</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex items-end gap-5 lg:text-right">
                    <div>
                      <div className="text-[9px] uppercase tracking-wide text-[#8a7f72]">Invoice total</div>
                      <div className={`mt-0.5 text-xs font-semibold ${invoiceTotalKnown ? "text-slate-900" : "text-amber-700"}`}>{moneyOrMissing(payload.source?.invoiceTotal)}</div>
                    </div>
                    <div>
                      <div className="text-[9px] uppercase tracking-wide text-[#8a7f72]">Difference</div>
                      <div className={`mt-0.5 text-xs font-semibold ${invoiceTotalKnown && Math.abs(liveTotalDifference) > 1 ? "text-rose-700" : invoiceTotalKnown ? "text-emerald-700" : "text-[#8a7f72]"}`}>
                        {invoiceTotalKnown ? money(String(liveTotalDifference)) : "—"}
                      </div>
                    </div>
                    <div className="min-w-28">
                      <div className="text-[9px] uppercase tracking-wide text-[#8a7f72]">Supplier payable</div>
                      <div className="mt-0.5 text-base font-semibold">{money(String(liveCalculatedPayable))}</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
});
