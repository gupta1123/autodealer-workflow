"use client";

import { memo } from "react";
import { ChevronDown, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatShortDate, money } from "./formatters";
import { Field, MasterCombobox, ReviewWarnings } from "./PurchaseFieldControls";
import type { PurchasePostingController } from "./usePurchasePostingController";

const EWAY_FIELDS = [
  ["number", "E-way bill number", "text"], ["date", "E-way bill date", "date"],
  ["fromName", "Consignor name", "text"], ["fromGstin", "Consignor GSTIN", "text"],
  ["fromRegisteredState", "Consignor registered state", "text"], ["toName", "Consignee name", "text"],
  ["toGstin", "Consignee GSTIN", "text"], ["toRegisteredState", "Consignee registered state", "text"],
  ["subType", "Sub type", "text"], ["transporterId", "Transporter ID", "text"],
  ["transportDocumentDate", "Transport document date", "date"], ["fromAddress", "Dispatch address", "text"],
  ["toAddress", "Ship-to address", "text"], ["toPlace", "To place", "text"],
  ["toPincode", "To PIN", "text"], ["toState", "To state", "text"],
  ["transporterName", "Transporter", "text"], ["transportDocumentNumber", "Transport document number", "text"],
  ["fromPlace", "From place", "text"], ["fromPincode", "From PIN", "text"],
  ["fromState", "From state", "text"], ["vehicleNumber", "Vehicle", "text"],
  ["distanceKm", "Distance (km)", "text"], ["transportMode", "Mode", "text"],
] as const;

export const PurchaseInvoiceSection = memo(function PurchaseInvoiceSection({
  ctrl,
}: {
  ctrl: PurchasePostingController;
}) {
  const { payload, review } = ctrl;
  if (!payload || !review) return null;

  const chosen = ctrl.supplierLedgerOptions.find((o) => o.name === review.supplierLedgerName);
  const chosenGstin = chosen?.gstin?.trim().toUpperCase();
  const invoiceGstin = review.supplierGstin?.trim().toUpperCase();
  const gstinMismatch = Boolean(chosenGstin && invoiceGstin && chosenGstin !== invoiceGstin);
  const sameGstin = gstinMismatch ? ctrl.supplierLedgerOptions.find((o) => o.gstin?.trim().toUpperCase() === invoiceGstin) : null;
  const src = payload.source;

  return (
    <section className="scroll-mt-24 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" id="tally-invoice">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 sm:px-5">
        <h3 className="text-sm font-semibold text-slate-950">Source invoice</h3>
        <Button className="h-7 shrink-0 px-2.5 text-[10px]" disabled={!payload.sourceFileId} onClick={() => void ctrl.handleOpenSource()} size="sm" variant="outline">
          <ExternalLink className="h-3.5 w-3.5" /> View
        </Button>
      </header>
      <div>
        <div className={`grid grid-cols-2 gap-x-4 gap-y-2 px-4 py-2.5 sm:px-5 ${review.vehicleNumber ? "sm:grid-cols-5" : "sm:grid-cols-4"}`}>
          {[
            ["Invoice no.", review.invoiceNumber || "Missing", true],
            ["Invoice date", formatShortDate(review.invoiceDate), false],
            ["Voucher date", formatShortDate(review.voucherDate), false],
            ...(review.vehicleNumber ? [["Vehicle", review.vehicleNumber, false] as const] : []),
            ["Invoice total", money(review.invoiceTotal), true],
          ].map(([label, val, strong]) => (
            <div key={String(label)}>
              <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">{label}</div>
              <div className={`mt-0.5 text-[11px] ${strong ? "font-semibold text-slate-950" : "text-slate-700"}`}>{val}</div>
            </div>
          ))}
        </div>

        <div className="grid gap-3 border-t border-slate-100 bg-slate-50/60 px-4 py-3 sm:px-5 lg:grid-cols-[minmax(0,1fr)_280px] lg:items-center">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-slate-950">{review.supplierName || "Supplier missing"}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10px] text-slate-500">
              <span>{review.supplierGstin || "Supplier GSTIN missing"}</span>
              <span className="text-slate-300">→</span>
              <span>{review.buyerName || "Buyer missing"}</span>
              <span>{review.buyerGstin || "Buyer GSTIN missing"}</span>
            </div>
          </div>
          <MasterCombobox
            {...ctrl.masterContext}
            compact
            disabled={ctrl.locked || !ctrl.liveMastersReady || ctrl.matchingSupplierLedger}
            emptyMessage="No ledger matched this search in the selected Tally company."
            id="field-supplier-ledger"
            issues={ctrl.scopeIssues("invoice", ["SUPPLIER_LEDGER_REQUIRED", "SUPPLIER_LEDGER_GSTIN_MISMATCH"])}
            label="Supplier ledger"
            onChange={(v) => ctrl.updateReview("supplierLedgerName", v)}
            options={ctrl.supplierLedgerOptions}
            suggestedNames={[...(ctrl.supplierLedgerMatch?.ledgerName ? [ctrl.supplierLedgerMatch.ledgerName] : []), ...(ctrl.supplierLedgerMatch?.candidateLedgerNames ?? [])]}
            syncing={(!ctrl.locked && !ctrl.liveMastersReady) || ctrl.matchingSupplierLedger}
            value={review.supplierLedgerName}
          />
          {gstinMismatch ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[10px] leading-4 text-rose-700 lg:col-span-2">
              {review.supplierLedgerName} has GSTIN {chosenGstin}, but this invoice is from {invoiceGstin}.
              {sameGstin ? (
                <button type="button" className="ml-1 font-semibold underline" disabled={ctrl.locked} onClick={() => ctrl.updateReview("supplierLedgerName", sameGstin.name)}>
                  Use {sameGstin.name}
                </button>
              ) : " Pick the party ledger with the invoice's GSTIN."}
            </div>
          ) : null}
          {ctrl.supplierLedgerMatch?.matchType === "suspense" ? (
            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-[10px] leading-4 text-slate-500 lg:col-span-2">
              No ledger was safe to select automatically. Search the complete ledger list above.
            </div>
          ) : null}
          {ctrl.supplierLedgerMatchError ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[10px] leading-4 text-rose-700 lg:col-span-2">
              {ctrl.supplierLedgerMatchError} You can still search all ledgers manually.
            </div>
          ) : null}
          <div className="lg:col-span-2"><ReviewWarnings warnings={ctrl.scopeWarnings("invoice")} /></div>
        </div>

        <details className="group border-t border-slate-100" open={ctrl.scopeIssues("invoice").some((i) => i.code !== "SUPPLIER_LEDGER_REQUIRED" && i.code !== "SUPPLIER_LEDGER_GSTIN_MISMATCH") || undefined}>
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-4 py-2 text-[10px] font-semibold text-slate-500 hover:bg-slate-50 hover:text-slate-800 sm:px-5">
            Edit invoice details <ChevronDown className="h-3 w-3 transition group-open:rotate-180" />
          </summary>
          <div className="grid gap-3 border-t border-slate-100 bg-white p-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-3">
            <Field compact id="field-invoice-number" disabled={ctrl.locked} issues={ctrl.scopeIssues("invoice", ["INVOICE_NUMBER_REQUIRED"])} label="Invoice number" onChange={(v) => ctrl.updateReview("invoiceNumber", v)} sourceValue={src?.invoiceNumber} value={review.invoiceNumber} />
            <Field compact id="field-invoice-date" disabled={ctrl.locked} issues={ctrl.scopeIssues("invoice", ["INVOICE_DATE_REQUIRED"])} label="Supplier invoice date" onChange={(v) => ctrl.updateReview("invoiceDate", v)} sourceValue={src?.invoiceDate} type="date" value={review.invoiceDate} />
            <Field compact id="field-voucher-date" disabled={ctrl.locked} issues={ctrl.scopeIssues("invoice", ["VOUCHER_DATE_REQUIRED"])} label="Tally voucher date" onChange={(v) => ctrl.updateReview("voucherDate", v)} type="date" value={review.voucherDate} />
            <Field compact disabled={ctrl.locked} label="Vehicle number" onChange={(v) => ctrl.updateReview("vehicleNumber", v)} sourceValue={src?.vehicleNumber} value={review.vehicleNumber} />
            <Field compact id="field-invoice-total" disabled={ctrl.locked} issues={ctrl.scopeIssues("invoice", ["INVOICE_TOTAL_REQUIRED"])} label="Final invoice payable" onChange={(v) => ctrl.updateReview("invoiceTotal", v)} sourceValue={src?.invoiceTotal} value={review.invoiceTotal} />
            <Field compact disabled={ctrl.locked} label="Supplier name" onChange={(v) => ctrl.updateReview("supplierName", v)} sourceValue={src?.supplierName} value={review.supplierName} />
            <Field compact id="field-supplier-gstin" disabled={ctrl.locked} issues={ctrl.scopeIssues("invoice", ["SUPPLIER_GSTIN_REQUIRED"])} label="Supplier GSTIN" onChange={(v) => ctrl.updateReview("supplierGstin", v.toUpperCase())} sourceValue={src?.supplierGstin} value={review.supplierGstin} />
            <Field compact disabled={ctrl.locked} label="Buyer name" onChange={(v) => ctrl.updateReview("buyerName", v)} sourceValue={src?.buyerName} value={review.buyerName} />
            <Field compact id="field-buyer-gstin" disabled={ctrl.locked} issues={ctrl.scopeIssues("invoice", ["BUYER_GSTIN_REQUIRED"])} label="Buyer GSTIN" onChange={(v) => ctrl.updateReview("buyerGstin", v.toUpperCase())} sourceValue={src?.buyerGstin} value={review.buyerGstin} />
          </div>
        </details>

        {review.ewayBill ? (
          <div className="border-t border-slate-100" id="tally-eway-bill">
            <div className="flex items-center justify-between gap-2 px-4 pt-2.5 sm:px-5">
              <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">E-way bill</div>
              <label className="flex items-center gap-1.5 text-[10px] font-medium text-slate-600" title="Record the supplier's existing e-way bill on the purchase voucher.">
                <input checked={review.ewayBill.record} className="h-3 w-3 accent-emerald-700" disabled={ctrl.locked} onChange={(e) => ctrl.updateReview("ewayBill", { ...review.ewayBill!, record: e.target.checked })} type="checkbox" />
                Record in Tally
              </label>
            </div>
            <div className={`grid grid-cols-2 gap-x-4 gap-y-2 px-4 py-2 sm:grid-cols-5 sm:px-5 ${review.ewayBill.record ? "" : "opacity-50"}`}>
              {([
                ["E-way bill no.", review.ewayBill.number || "Missing", true],
                ["E-way bill date", formatShortDate(review.ewayBill.date), false],
                ["From", [review.ewayBill.fromPlace, review.ewayBill.fromPincode].filter(Boolean).join(" ") || "—", false],
                ["Vehicle", review.ewayBill.vehicleNumber || review.vehicleNumber || "—", false],
                ["Distance", review.ewayBill.distanceKm ? `${review.ewayBill.distanceKm} km · ${review.ewayBill.transportMode.replace(/^\d+\s*-\s*/, "")}` : "—", false],
              ] as const).map(([label, val, strong]) => (
                <div key={label}>
                  <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">{label}</div>
                  <div className={`mt-0.5 text-[11px] ${strong ? "font-semibold text-slate-950" : "text-slate-700"}`}>{val}</div>
                </div>
              ))}
            </div>
            <details className="group border-t border-slate-100">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-4 py-2 text-[10px] font-semibold text-slate-500 hover:bg-slate-50 hover:text-slate-800 sm:px-5">
                Edit e-way bill details <ChevronDown className="h-3 w-3 transition group-open:rotate-180" />
              </summary>
              <div className="grid gap-3 border-t border-slate-100 bg-white p-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
                {EWAY_FIELDS.map(([key, label, type]) => (
                  <Field compact disabled={ctrl.locked} key={key} label={label} onChange={(v) => ctrl.updateReview("ewayBill", { ...review.ewayBill!, [key]: v })} type={type} value={review.ewayBill![key] ?? ""} />
                ))}
              </div>
            </details>
          </div>
        ) : null}
      </div>
    </section>
  );
});
