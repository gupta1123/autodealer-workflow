"use client";

import { memo } from "react";
import { ChevronDown, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import type {
  SupplierLedgerMatch,
  TallyMasterOption,
  TallyPostingIssue,
  TallyPostingResponse,
  TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import { formatShortDate, money } from "./formatters";
import {
  Field,
  MasterCombobox,
  ReviewWarnings,
  type MasterContextProps,
} from "./PurchaseFieldControls";

export type PurchaseInvoiceSectionProps = {
  payload: TallyPostingResponse;
  review: TallyPostingReview;
  locked: boolean;
  liveMastersReady: boolean;
  matchingSupplierLedger: boolean;
  masterContext: MasterContextProps;
  supplierLedgerOptions: TallyMasterOption[];
  supplierLedgerMatch: SupplierLedgerMatch | null;
  supplierLedgerMatchError: string | null;
  scopeIssues: (scope: TallyPostingIssue["scope"], codes?: string[]) => TallyPostingIssue[];
  scopeWarnings: (scope: TallyPostingIssue["scope"]) => TallyPostingIssue[];
  onUpdateReview: <K extends keyof TallyPostingReview>(key: K, value: TallyPostingReview[K]) => void;
  onOpenSource: () => void;
};

export const PurchaseInvoiceSection = memo(function PurchaseInvoiceSection({
  payload,
  review,
  locked,
  liveMastersReady,
  matchingSupplierLedger,
  masterContext,
  supplierLedgerOptions,
  supplierLedgerMatch,
  supplierLedgerMatchError,
  scopeIssues,
  scopeWarnings,
  onUpdateReview,
  onOpenSource,
}: PurchaseInvoiceSectionProps) {
  const chosen = supplierLedgerOptions.find((option) => option.name === review.supplierLedgerName);
  const chosenGstin = chosen?.gstin?.trim().toUpperCase();
  const invoiceGstin = review.supplierGstin?.trim().toUpperCase();
  const gstinMismatch = Boolean(chosenGstin && invoiceGstin && chosenGstin !== invoiceGstin);
  const sameGstin = gstinMismatch
    ? supplierLedgerOptions.find((option) => option.gstin?.trim().toUpperCase() === invoiceGstin)
    : null;

  return (
    <section className="scroll-mt-24 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" id="tally-invoice">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 sm:px-5">
        <h3 className="text-sm font-semibold text-slate-950">Source invoice</h3>
        <div className="flex items-center gap-2">
          <Button className="h-7 shrink-0 px-2.5 text-[10px]" disabled={!payload.sourceFileId} onClick={onOpenSource} size="sm" variant="outline">
            <ExternalLink className="h-3.5 w-3.5" /> View
          </Button>
        </div>
      </header>
      <div>
        <div className={`grid grid-cols-2 gap-x-4 gap-y-2 px-4 py-2.5 sm:px-5 ${review.vehicleNumber ? "sm:grid-cols-5" : "sm:grid-cols-4"}`}>
          <div>
            <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">Invoice no.</div>
            <div className="mt-0.5 text-[11px] font-semibold text-slate-950">
              {review.invoiceNumber || "Missing"}
            </div>
          </div>
          <div>
            <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">Invoice date</div>
            <div className="mt-0.5 text-[11px] text-slate-700">{formatShortDate(review.invoiceDate)}</div>
          </div>
          <div>
            <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">Voucher date</div>
            <div className="mt-0.5 text-[11px] text-slate-700">{formatShortDate(review.voucherDate)}</div>
          </div>
          {review.vehicleNumber ? (
            <div>
              <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">Vehicle</div>
              <div className="mt-0.5 text-[11px] text-slate-700">{review.vehicleNumber}</div>
            </div>
          ) : null}
          <div>
            <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">Invoice total</div>
            <div className="mt-0.5 text-[11px] font-semibold text-slate-950">{money(review.invoiceTotal)}</div>
          </div>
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
            {...masterContext}
            compact
            disabled={locked || !liveMastersReady || matchingSupplierLedger}
            emptyMessage="No ledger matched this search in the selected Tally company."
            id="field-supplier-ledger"
            issues={scopeIssues("invoice", ["SUPPLIER_LEDGER_REQUIRED", "SUPPLIER_LEDGER_GSTIN_MISMATCH"])}
            label="Supplier ledger"
            onChange={(value) => onUpdateReview("supplierLedgerName", value)}
            options={supplierLedgerOptions}
            suggestedNames={[
              ...(supplierLedgerMatch?.ledgerName ? [supplierLedgerMatch.ledgerName] : []),
              ...(supplierLedgerMatch?.candidateLedgerNames ?? []),
            ]}
            syncing={!liveMastersReady || matchingSupplierLedger}
            value={review.supplierLedgerName}
          />
          {gstinMismatch ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[10px] leading-4 text-rose-700 lg:col-span-2">
              {review.supplierLedgerName} has GSTIN {chosenGstin}, but this invoice is from {invoiceGstin}.
              {sameGstin ? (
                <button type="button" className="ml-1 font-semibold underline" disabled={locked} onClick={() => onUpdateReview("supplierLedgerName", sameGstin.name)}>
                  Use {sameGstin.name}
                </button>
              ) : " Pick the party ledger with the invoice's GSTIN."}
            </div>
          ) : null}
          {supplierLedgerMatch?.matchType === "suspense" ? (
            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-[10px] leading-4 text-slate-500 lg:col-span-2">
              No ledger was safe to select automatically. Search the complete ledger list above.
            </div>
          ) : null}
          {supplierLedgerMatchError ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[10px] leading-4 text-rose-700 lg:col-span-2">
              {supplierLedgerMatchError} You can still search all ledgers manually.
            </div>
          ) : null}
          <div className="lg:col-span-2">
            <ReviewWarnings warnings={scopeWarnings("invoice")} />
          </div>
        </div>

        <details className="group border-t border-slate-100" open={scopeIssues("invoice").some((issue) => issue.code !== "SUPPLIER_LEDGER_REQUIRED" && issue.code !== "SUPPLIER_LEDGER_GSTIN_MISMATCH") || undefined}>
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-4 py-2 text-[10px] font-semibold text-slate-500 hover:bg-slate-50 hover:text-slate-800 sm:px-5">
            Edit invoice details <ChevronDown className="h-3 w-3 transition group-open:rotate-180" />
          </summary>
          <div className="grid gap-3 border-t border-slate-100 bg-white p-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-3">
            <Field compact id="field-invoice-number" disabled={locked} issues={scopeIssues("invoice", ["INVOICE_NUMBER_REQUIRED"])} label="Invoice number" onChange={(value) => onUpdateReview("invoiceNumber", value)} sourceValue={payload.source?.invoiceNumber} value={review.invoiceNumber} />
            <Field compact id="field-invoice-date" disabled={locked} issues={scopeIssues("invoice", ["INVOICE_DATE_REQUIRED"])} label="Supplier invoice date" onChange={(value) => onUpdateReview("invoiceDate", value)} sourceValue={payload.source?.invoiceDate} type="date" value={review.invoiceDate} />
            <Field compact id="field-voucher-date" disabled={locked} issues={scopeIssues("invoice", ["VOUCHER_DATE_REQUIRED"])} label="Tally voucher date" onChange={(value) => onUpdateReview("voucherDate", value)} type="date" value={review.voucherDate} />
            <Field compact disabled={locked} label="Vehicle number" onChange={(value) => onUpdateReview("vehicleNumber", value)} sourceValue={payload.source?.vehicleNumber} value={review.vehicleNumber} />
            <Field compact id="field-invoice-total" disabled={locked} issues={scopeIssues("invoice", ["INVOICE_TOTAL_REQUIRED"])} label="Final invoice payable" onChange={(value) => onUpdateReview("invoiceTotal", value)} sourceValue={payload.source?.invoiceTotal} value={review.invoiceTotal} />
            <Field compact disabled={locked} label="Supplier name" onChange={(value) => onUpdateReview("supplierName", value)} sourceValue={payload.source?.supplierName} value={review.supplierName} />
            <Field compact id="field-supplier-gstin" disabled={locked} issues={scopeIssues("invoice", ["SUPPLIER_GSTIN_REQUIRED"])} label="Supplier GSTIN" onChange={(value) => onUpdateReview("supplierGstin", value.toUpperCase())} sourceValue={payload.source?.supplierGstin} value={review.supplierGstin} />
            <Field compact disabled={locked} label="Buyer name" onChange={(value) => onUpdateReview("buyerName", value)} sourceValue={payload.source?.buyerName} value={review.buyerName} />
            <Field compact id="field-buyer-gstin" disabled={locked} issues={scopeIssues("invoice", ["BUYER_GSTIN_REQUIRED"])} label="Buyer GSTIN" onChange={(value) => onUpdateReview("buyerGstin", value.toUpperCase())} sourceValue={payload.source?.buyerGstin} value={review.buyerGstin} />
          </div>
        </details>

        {review.ewayBill ? (
          <div className="border-t border-slate-100" id="tally-eway-bill">
            <div className="flex items-center justify-between gap-2 px-4 pt-2.5 sm:px-5">
              <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">E-way bill</div>
              <label
                className="flex items-center gap-1.5 text-[10px] font-medium text-slate-600"
                title="Record the supplier's existing e-way bill on the purchase voucher."
              >
                <input
                  checked={review.ewayBill.record}
                  className="h-3 w-3 accent-emerald-700"
                  disabled={locked}
                  onChange={(event) => onUpdateReview("ewayBill", { ...review.ewayBill!, record: event.target.checked })}
                  type="checkbox"
                />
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
              ] as const).map(([label, value, strong]) => (
                <div key={label}>
                  <div className="text-[8px] font-semibold uppercase tracking-[0.12em] text-slate-400">{label}</div>
                  <div className={`mt-0.5 text-[11px] ${strong ? "font-semibold text-slate-950" : "text-slate-700"}`}>{value}</div>
                </div>
              ))}
            </div>
            <details className="group border-t border-slate-100">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-4 py-2 text-[10px] font-semibold text-slate-500 hover:bg-slate-50 hover:text-slate-800 sm:px-5">
                Edit e-way bill details <ChevronDown className="h-3 w-3 transition group-open:rotate-180" />
              </summary>
              <div className="grid gap-3 border-t border-slate-100 bg-white p-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
                {([
                  ["number", "E-way bill number", "text"],
                  ["date", "E-way bill date", "date"],
                  ["fromName", "Consignor name", "text"],
                  ["fromGstin", "Consignor GSTIN", "text"],
                  ["fromRegisteredState", "Consignor registered state", "text"],
                  ["toName", "Consignee name", "text"],
                  ["toGstin", "Consignee GSTIN", "text"],
                  ["toRegisteredState", "Consignee registered state", "text"],
                  ["subType", "Sub type", "text"],
                  ["transporterId", "Transporter ID", "text"],
                  ["transportDocumentDate", "Transport document date", "date"],
                  ["fromAddress", "Dispatch address", "text"],
                  ["toAddress", "Ship-to address", "text"],
                  ["toPlace", "To place", "text"],
                  ["toPincode", "To PIN", "text"],
                  ["toState", "To state", "text"],
                  ["transporterName", "Transporter", "text"],
                  ["transportDocumentNumber", "Transport document number", "text"],
                  ["fromPlace", "From place", "text"],
                  ["fromPincode", "From PIN", "text"],
                  ["fromState", "From state", "text"],
                  ["vehicleNumber", "Vehicle", "text"],
                  ["distanceKm", "Distance (km)", "text"],
                  ["transportMode", "Mode", "text"],
                ] as const).map(([key, label, type]) => (
                  <Field
                    compact
                    disabled={locked}
                    key={key}
                    label={label}
                    onChange={(value) => onUpdateReview("ewayBill", { ...review.ewayBill!, [key]: value })}
                    type={type}
                    value={review.ewayBill![key] ?? ""}
                  />
                ))}
              </div>
            </details>
          </div>
        ) : null}
      </div>
    </section>
  );
});
