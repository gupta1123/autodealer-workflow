"use client";

import { memo, type ReactNode } from "react";
import { AlertTriangle, ChevronDown, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { TallyMasterOption, TallyPostingReview } from "@/lib/tally-purchase-posting";
import { money, moneyOrMissing, numericDifference, stateLabel, tallyDate } from "./formatters";
import { Field, MasterCombobox, ReviewWarnings, inputClass } from "./PurchaseFieldControls";
import type { PurchasePostingController } from "./usePurchasePostingController";

const GRID_ROW = "grid grid-cols-[100px_105px_95px_100px_minmax(200px,1fr)_72px] items-center gap-2 border-t border-slate-100 px-3 py-2";

function DiffCell({ known, invoice, calculated, fallback = "—" }: { known?: boolean; invoice?: string | null; calculated?: string | null; fallback?: string }) {
  if (!known) return <div className="pt-1 text-xs font-semibold text-slate-400">{fallback}</div>;
  const diff = numericDifference(invoice, calculated);
  const cls = Math.abs(Number(diff)) > 1 ? "text-rose-600" : "text-emerald-700";
  return <div className={`pt-1 text-xs font-semibold ${cls}`}>{money(diff)}</div>;
}

function TaxRow({
  title, subtitle, basis, onInvoice, onInvoiceWarn, calculated, ledger, diff,
}: {
  title: string;
  subtitle?: ReactNode;
  basis: ReactNode;
  onInvoice: ReactNode;
  onInvoiceWarn?: boolean;
  calculated: ReactNode;
  ledger: ReactNode;
  diff: ReactNode;
}) {
  return (
    <div className={GRID_ROW}>
      <div>
        <div className="whitespace-nowrap text-xs font-semibold text-slate-900">{title}</div>
        {subtitle ? <div className="mt-0.5 text-[10px] text-slate-400">{subtitle}</div> : null}
      </div>
      <div className="pt-1 text-xs text-slate-700">{basis}</div>
      <div className={`pt-1 text-xs ${onInvoiceWarn ? "font-medium text-amber-700" : "text-slate-700"}`}>{onInvoice}</div>
      <div className="pt-1 text-xs font-semibold text-slate-900">{calculated}</div>
      {ledger}
      {diff}
    </div>
  );
}

export const PurchaseTaxesSection = memo(function PurchaseTaxesSection({
  ctrl,
  deductionSwitches,
}: {
  ctrl: PurchasePostingController;
  deductionSwitches: ReactNode;
}) {
  const { payload, review, derived } = ctrl;
  if (!payload || !review || !derived) return null;
  const { calculation } = derived;
  const connection = payload.connection;
  const src = payload.source;

  const invoiceTaxKnown = Boolean(src?.invoiceTaxAmount?.trim());
  const invoiceTotalKnown = Boolean(src?.invoiceTotal?.trim());
  const extractedCgst = src?.lines.reduce((s, l) => s + Number(l.invoiceCgstAmount || 0), 0) ?? 0;
  const extractedSgst = src?.lines.reduce((s, l) => s + Number(l.invoiceSgstAmount || 0), 0) ?? 0;
  const halfGst = invoiceTaxKnown ? String(Number(src?.invoiceTaxAmount) / 2) : null;
  const cgstInv = calculation?.taxMode === "cgst_sgst" ? (extractedCgst ? String(extractedCgst) : halfGst) : null;
  const sgstInv = calculation?.taxMode === "cgst_sgst" ? (extractedSgst ? String(extractedSgst) : halfGst) : null;
  const igstInv = calculation?.taxMode === "igst" && invoiceTaxKnown ? src?.invoiceTaxAmount ?? null : null;

  const ledgerPicker = (
    id: string,
    label: string,
    field: keyof TallyPostingReview,
    issueCode: string,
    options: TallyMasterOption[],
    suggestedNames: string[]
  ) => (
    <MasterCombobox
      {...ctrl.masterContext}
      compact
      hideLabel
      id={id}
      disabled={ctrl.masterSelectionDisabled}
      emptyMessage="No live Tally ledger is available."
      issues={ctrl.scopeIssues("tax", [issueCode])}
      label={label}
      onChange={(v) => ctrl.updateReview(field, v as never)}
      options={options}
      suggestedNames={suggestedNames}
      value={String(review[field] ?? "")}
    />
  );

  const gstTdsReason = !calculation ? "" : calculation.scrapGstTdsEligible
    ? "The invoice does not print a GST TDS amount. Check the invoice and the GST TDS settings."
    : Number(calculation.gstTdsBasisAmount || 0) <= 0
      ? "The invoice does not print a GST TDS amount, and it has no MS scrap (HSN 7204) lines for the automatic scrap GST TDS."
      : review.invoiceDate && review.invoiceDate < "2024-10-10"
        ? `The automatic scrap GST TDS applies only to invoices dated on or after 10 Oct 2024. This invoice is dated ${tallyDate(review.invoiceDate)}, and it does not print a GST TDS amount.`
        : calculation.taxMode === "unknown"
          ? "The supplier or buyer GSTIN is missing or invalid, so the tax type cannot be worked out."
          : "The invoice does not print a GST TDS amount and the automatic scrap GST TDS conditions are not met.";

  const gstTdsRows = [
    derived.cgstTdsActive && { title: "CGST TDS", rate: calculation?.gstTdsRate || "1", inv: src?.invoiceCgstTdsAmount, amt: calculation?.cgstTdsAmount, id: "field-cgst-tds-ledger", label: "CGST TDS ledger", field: "cgstTdsLedgerName" as const, code: "CGST_TDS_LEDGER_REQUIRED", opts: ctrl.cgstTdsOptions, sug: ctrl.rankedLedgerRoles.cgstTds.suggestedNames },
    derived.sgstTdsActive && { title: "SGST TDS", rate: calculation?.gstTdsRate || "1", inv: src?.invoiceSgstTdsAmount, amt: calculation?.sgstTdsAmount, id: "field-sgst-tds-ledger", label: "SGST TDS ledger", field: "sgstTdsLedgerName" as const, code: "SGST_TDS_LEDGER_REQUIRED", opts: ctrl.sgstTdsOptions, sug: ctrl.rankedLedgerRoles.sgstTds.suggestedNames },
    !derived.cgstTdsActive && !derived.sgstTdsActive && derived.igstTdsActive && { title: "IGST TDS", rate: calculation?.gstTdsRate || "2", inv: src?.invoiceIgstTdsAmount, amt: calculation?.igstTdsAmount, id: "field-igst-tds-ledger", label: "IGST TDS ledger", field: "igstTdsLedgerName" as const, code: "IGST_TDS_LEDGER_REQUIRED", opts: ctrl.igstTdsOptions, sug: ctrl.rankedLedgerRoles.igstTds.suggestedNames },
  ].filter(Boolean) as Array<{ title: string; rate: string; inv?: string; amt?: string; id: string; label: string; field: keyof TallyPostingReview; code: string; opts: TallyMasterOption[]; sug: string[] }>;

  return (
    <section className="scroll-mt-4 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" id="tally-taxes">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 sm:px-5">
        <h3 className="text-sm font-semibold text-slate-950">Taxes</h3>
        {(derived.missingApplicableTaxMasters || ctrl.mastersNeedSync) ? (
          <Button
            aria-label="Refresh Tally tax ledgers"
            className="h-7 w-7"
            disabled={!connection?.id || !connection.companyName || ctrl.refreshingMasters || ctrl.locked}
            onClick={() => void ctrl.handleRefreshMasters()}
            size="icon"
            title="Refresh Tally tax ledgers"
            variant="outline"
          >
            {ctrl.refreshingMasters ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </Button>
        ) : null}
      </header>

      <div className="space-y-1 px-4 pb-4 sm:px-5">
        <ReviewWarnings warnings={ctrl.scopeWarnings("tax")} />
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
            {!ctrl.locked ? (
              <button className="ml-auto font-semibold text-emerald-700 hover:text-emerald-900" onClick={() => ctrl.setEditingGstRate((c) => !c)} type="button">
                {ctrl.editingGstRate ? "Done" : "Edit"}
              </button>
            ) : null}
          </div>
          {ctrl.editingGstRate ? (
            <div className="mt-2 max-w-xs border-t border-slate-100 pt-3">
              <Field id="field-gst-rate-input" disabled={ctrl.locked} issues={ctrl.scopeIssues("tax", ["GST_RATE_REQUIRED"])} label="Confirmed GST rate %" onChange={(v) => ctrl.updateReview("gstRate", v)} sourceValue={src?.invoiceTaxRate} value={review.gstRate} />
            </div>
          ) : null}
        </div>

        <div className="border-b border-slate-100">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 py-2.5">
            {deductionSwitches}
            {derived.purchaseGoodsTdsActive ? (
              <details className="group basis-full border-t border-slate-100 pt-2">
                <summary className="cursor-pointer list-none text-[10px] font-semibold text-slate-500 hover:text-slate-800">
                  194Q basis and rounding <ChevronDown className="ml-1 inline h-3 w-3 transition group-open:rotate-180" />
                </summary>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  <Field compact disabled={ctrl.locked} issues={ctrl.scopeIssues("tax", ["TDS_194Q_BASIS_REQUIRED"])} label="Taxable basis" onChange={(v) => ctrl.updateReview("tds194qBasisAmount", v)} sourceValue={calculation?.basicAmount} value={review.tds194qBasisAmount || calculation?.basicAmount || ""} />
                  <Field compact disabled={ctrl.locked} issues={ctrl.scopeIssues("tax", ["TDS_194Q_RATE_REQUIRED"])} label="TDS rate %" onChange={(v) => ctrl.updateReview("tds194qRate", v)} value={review.tds194qRate} />
                  <label className="block text-[11px] font-medium text-slate-600">
                    Rounding
                    <select className={`${inputClass} mt-1 h-8 text-xs`} disabled={ctrl.locked} onChange={(e) => ctrl.updateReview("tds194qRounding", e.target.value as TallyPostingReview["tds194qRounding"])} value={review.tds194qRounding}>
                      <option value="nearest_rupee">Nearest rupee</option>
                      <option value="paise">Exact paise</option>
                    </select>
                  </label>
                </div>
              </details>
            ) : null}
          </div>
        </div>

        {!derived.calculationReady ? (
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
                Payable <strong className="text-slate-900">{money(String(derived.liveCalculatedPayable))}</strong>
                {invoiceTotalKnown ? (
                  <span className={`ml-2 font-semibold ${Math.abs(derived.liveTotalDifference) > 1 ? "text-rose-600" : "text-emerald-700"}`}>
                    Δ {money(String(derived.liveTotalDifference))}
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
                      <span className="inline-flex items-center gap-1 text-[8px] text-emerald-700"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />Live</span>
                    </div>
                    <div>Difference</div>
                  </div>

                  {derived.showFreight ? (
                    <TaxRow
                      title="Freight inward"
                      subtitle="Separate charge"
                      basis={<Field id="field-freight-rate" disabled={ctrl.locked} issues={ctrl.scopeIssues("tax", ["FREIGHT_GST_RATE_REQUIRED"])} label="GST rate %" onChange={(v) => ctrl.updateReview("freightGstRate", v)} sourceValue={src?.invoiceFreightGstRate} value={review.freightGstRate} />}
                      onInvoice={moneyOrMissing(src?.invoiceFreightAmount)}
                      calculated={<Field disabled={ctrl.locked} label="Freight amount" onChange={(v) => ctrl.updateReview("freightAmount", v)} sourceValue={src?.invoiceFreightAmount} value={review.freightAmount} />}
                      ledger={ledgerPicker("field-freight-ledger", "Freight ledger", "freightLedgerName", "FREIGHT_LEDGER_REQUIRED", ctrl.rankedLedgerRoles.freight.options, ctrl.rankedLedgerRoles.freight.suggestedNames)}
                      diff={<div className="pt-1 text-xs font-semibold text-slate-400">Charge</div>}
                    />
                  ) : null}

                  {calculation?.taxMode === "cgst_sgst" ? (
                    <>
                      <TaxRow
                        title="Input CGST"
                        subtitle={`${Number(review.gstRate) / 2}%`}
                        basis={money(calculation.gstTaxableAmount)}
                        onInvoice={moneyOrMissing(cgstInv)}
                        onInvoiceWarn={!invoiceTaxKnown}
                        calculated={money(calculation.cgstAmount)}
                        ledger={ledgerPicker("field-cgst-ledger", "CGST purchase ledger", "cgstLedgerName", "CGST_LEDGER_REQUIRED", ctrl.rankedLedgerRoles.cgst.options, ctrl.rankedLedgerRoles.cgst.suggestedNames)}
                        diff={<DiffCell known={invoiceTaxKnown} invoice={cgstInv} calculated={calculation.cgstAmount} />}
                      />
                      <TaxRow
                        title="Input SGST"
                        subtitle={`${Number(review.gstRate) / 2}%`}
                        basis={money(calculation.gstTaxableAmount)}
                        onInvoice={moneyOrMissing(sgstInv)}
                        onInvoiceWarn={!invoiceTaxKnown}
                        calculated={money(calculation.sgstAmount)}
                        ledger={ledgerPicker("field-sgst-ledger", "SGST purchase ledger", "sgstLedgerName", "SGST_LEDGER_REQUIRED", ctrl.rankedLedgerRoles.sgst.options, ctrl.rankedLedgerRoles.sgst.suggestedNames)}
                        diff={<DiffCell known={invoiceTaxKnown} invoice={sgstInv} calculated={calculation.sgstAmount} />}
                      />
                    </>
                  ) : (
                    <TaxRow
                      title="Input IGST"
                      subtitle={`${review.gstRate}%`}
                      basis={money(calculation?.gstTaxableAmount)}
                      onInvoice={moneyOrMissing(igstInv)}
                      onInvoiceWarn={!invoiceTaxKnown}
                      calculated={money(calculation?.igstAmount)}
                      ledger={ledgerPicker("field-igst-ledger", "IGST purchase ledger", "igstLedgerName", "IGST_LEDGER_REQUIRED", ctrl.rankedLedgerRoles.igst.options, ctrl.rankedLedgerRoles.igst.suggestedNames)}
                      diff={<DiffCell known={invoiceTaxKnown} invoice={igstInv} calculated={calculation?.igstAmount} />}
                    />
                  )}

                  {derived.purchaseGoodsTdsActive ? (
                    <TaxRow
                      title="Purchase TDS"
                      subtitle={(
                        <label className="mt-1 flex h-5 items-center gap-1 text-[10px] text-slate-500" id="field-tds-194q-rate">
                          <span>Goods ·</span>
                          <input
                            aria-invalid={Boolean(ctrl.scopeIssues("tax", ["TDS_194Q_RATE_REQUIRED"]).length)}
                            aria-label="Purchase TDS rate percentage"
                            className={`h-5 w-10 rounded border bg-white px-1 text-center text-[10px] font-semibold leading-none text-slate-700 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 disabled:cursor-not-allowed disabled:bg-slate-50 ${ctrl.scopeIssues("tax", ["TDS_194Q_RATE_REQUIRED"]).length ? "border-rose-300" : "border-slate-200"}`}
                            disabled={ctrl.locked}
                            inputMode="decimal"
                            onChange={(e) => ctrl.updateReview("tds194qRate", e.target.value)}
                            value={review.tds194qRate}
                          />
                          <span>%</span>
                        </label>
                      )}
                      basis={<span className="text-[11px] font-medium text-slate-500">Reviewer confirmed</span>}
                      onInvoice={money(String(derived.tds194qBasisPreview))}
                      calculated={money(String(derived.tds194qAmountPreview))}
                      ledger={ledgerPicker("field-tds-194q-ledger", "Purchase TDS ledger", "tds194qLedgerName", "TDS_194Q_LEDGER_REQUIRED", ctrl.tds194qOptions, ctrl.rankedLedgerRoles.tds194q.suggestedNames)}
                      diff={<div className="pt-1 text-[10px] font-semibold text-emerald-700">Enabled</div>}
                    />
                  ) : null}

                  {gstTdsRows.map((row) => (
                    <TaxRow
                      key={row.id}
                      title={row.title}
                      subtitle={`${row.rate}%`}
                      basis={<span className="text-[11px] font-medium text-slate-500">{calculation?.gstTdsAutomatic ? `Scrap basis ${money(calculation.gstTdsBasisAmount)}` : "Confirmed on invoice"}</span>}
                      onInvoice={calculation?.gstTdsAutomatic ? "Automatic" : moneyOrMissing(row.inv)}
                      calculated={money(row.amt)}
                      ledger={ledgerPicker(row.id, row.label, row.field, row.code, row.opts, row.sug)}
                      diff={<DiffCell known={Boolean(row.inv?.trim())} invoice={row.inv} calculated={row.amt} />}
                    />
                  ))}

                  {derived.gstTdsOnWithoutAmount ? (
                    <div className="border-t border-slate-100 bg-amber-50 px-3 py-2 text-xs text-amber-800" id="gst-tds-not-applied">
                      <span className="font-semibold">GST TDS is on, but no amount applies, so no row was added.</span> {gstTdsReason}
                    </div>
                  ) : null}

                  {derived.transporterTdsActive ? (
                    <TaxRow
                      title="Transport TDS"
                      basis={money(calculation?.freightAmount)}
                      onInvoice={moneyOrMissing(src?.invoiceTransportTdsAmount)}
                      calculated={<Field id="field-transport-tds-rate" disabled={ctrl.locked} issues={ctrl.scopeIssues("tax", ["TRANSPORT_TDS_RATE_REQUIRED"])} label={`Calculated ${money(calculation?.transportTdsAmount)} · rate %`} onChange={(v) => ctrl.updateReview("transportTdsRate", v)} sourceValue={src?.invoiceTransportTdsRate} value={review.transportTdsRate} />}
                      ledger={ledgerPicker("field-transport-tds-ledger", "Transport TDS ledger", "transportTdsLedgerName", "TRANSPORT_TDS_LEDGER_REQUIRED", ctrl.transportTdsOptions, ctrl.rankedLedgerRoles.transportTds.suggestedNames)}
                      diff={<div className="pt-1 text-xs font-semibold text-slate-400">Deduction</div>}
                    />
                  ) : null}

                  {review.tcsReceivable ? (
                    <TaxRow
                      title="TCS Receivable"
                      basis={<span className="text-slate-400">Adjustment</span>}
                      onInvoice={moneyOrMissing(src?.invoiceTcsAmount)}
                      onInvoiceWarn={!src?.invoiceTcsAmount?.trim()}
                      calculated={<Field compact hideLabel id="field-tcs-amount" disabled={ctrl.locked} issues={ctrl.scopeIssues("tax", ["TCS_AMOUNT_REQUIRED"])} label="Confirmed TCS amount" onChange={(v) => ctrl.updateReview("tcsAmount", v)} sourceValue={src?.invoiceTcsAmount} value={review.tcsAmount} />}
                      ledger={ledgerPicker("field-tcs-ledger", "TCS Receivable ledger", "tcsLedgerName", "TCS_LEDGER_REQUIRED", ctrl.tcsOptions, ctrl.rankedLedgerRoles.tcs.suggestedNames)}
                      diff={<DiffCell known={Boolean(src?.invoiceTcsAmount?.trim())} invoice={src?.invoiceTcsAmount} calculated={review.tcsAmount} />}
                    />
                  ) : null}

                  {derived.showRoundOff ? (
                    <TaxRow
                      title="Round-off"
                      basis={<span className="text-slate-400">To whole rupee</span>}
                      onInvoice={<span className="text-slate-400">—</span>}
                      calculated={<span title="Rounds the final payable after deductions to a whole rupee">{derived.signedRoundOff}</span>}
                      ledger={ledgerPicker("field-round-off-ledger", "Round-off ledger", "roundOffLedgerName", "ROUND_OFF_LEDGER_REQUIRED", ctrl.roundOffOptions, ctrl.rankedLedgerRoles.roundOff.suggestedNames)}
                      diff={<div className="pt-1 text-xs text-slate-400">—</div>}
                    />
                  ) : null}
                </div>
              </div>

              <div className="rounded-xl border border-[#e5ddd0] bg-[#f5f0e8] px-3.5 py-3 text-slate-900">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                  <div>
                    <div className="text-[9px] font-semibold uppercase tracking-wide text-[#8a7f72]">Calculated payable</div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
                      <span>{money(calculation?.basicAmount)} basic</span>
                      {Number(calculation?.freightAmount) > 0 ? <><span className="text-[#8a7f72]">+</span><span>{money(calculation?.freightAmount)} freight</span></> : null}
                      <span className="text-[#8a7f72]">+</span><span>{money(calculation?.gstAmount)} GST</span>
                      <span className="text-[#8a7f72]">−</span><span>{money(calculation?.totalWithholdingAmount)} deductions</span>
                      <span className="text-[#8a7f72]">+</span><span>{money(String(derived.liveTcsAmount))} TCS</span>
                      {derived.showRoundOff ? <><span className="text-[#8a7f72]">{derived.tallyRoundOff > 0 ? "+" : "−"}</span><span>{money(String(Math.abs(derived.tallyRoundOff)))} round-off</span></> : null}
                    </div>
                  </div>
                  <div className="flex items-end gap-5 lg:text-right">
                    <div>
                      <div className="text-[9px] uppercase tracking-wide text-[#8a7f72]">Invoice total</div>
                      <div className={`mt-0.5 text-xs font-semibold ${invoiceTotalKnown ? "text-slate-900" : "text-amber-700"}`}>{moneyOrMissing(src?.invoiceTotal)}</div>
                    </div>
                    <div>
                      <div className="text-[9px] uppercase tracking-wide text-[#8a7f72]">Difference</div>
                      <div className={`mt-0.5 text-xs font-semibold ${invoiceTotalKnown && Math.abs(derived.liveTotalDifference) > 1 ? "text-rose-700" : invoiceTotalKnown ? "text-emerald-700" : "text-[#8a7f72]"}`}>
                        {invoiceTotalKnown ? money(String(derived.liveTotalDifference)) : "—"}
                      </div>
                    </div>
                    <div className="min-w-28">
                      <div className="text-[9px] uppercase tracking-wide text-[#8a7f72]">Supplier payable</div>
                      <div className="mt-0.5 text-base font-semibold">{money(String(derived.liveCalculatedPayable))}</div>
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
