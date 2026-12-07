"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, Database, FileCheck2, Loader2, RefreshCw, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PurchaseApprovalControls } from "@/components/access/PurchaseApprovalControls";
import { caseStatusLabel, formatDateTime, statusLabel } from "./purchase-posting/formatters";
import { Field } from "./purchase-posting/PurchaseFieldControls";
import { PurchaseInvoiceSection } from "./purchase-posting/PurchaseInvoiceSection";
import { PurchaseItemsSection } from "./purchase-posting/PurchaseItemsSection";
import { PurchaseTaxesSection } from "./purchase-posting/PurchaseTaxesSection";
import { PurchaseVoucherPreview } from "./purchase-posting/PurchaseVoucherPreview";
import {
  usePurchasePostingController,
  type TallyPurchaseHeaderState,
  type TallyPurchaseValidationItem,
  type TallyPurchaseValidationState,
} from "./purchase-posting/usePurchasePostingController";

export type { TallyPurchaseHeaderState, TallyPurchaseValidationItem, TallyPurchaseValidationState };

function ToggleSwitch({ checked, disabled, label, onToggle }: { checked: boolean; disabled: boolean; label: string; onToggle: () => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-800">
      <button
        aria-checked={checked}
        className={`relative h-5 w-9 shrink-0 rounded-full transition ${checked ? "bg-emerald-700" : "bg-slate-300"}`}
        disabled={disabled}
        onClick={onToggle}
        role="switch"
        type="button"
      >
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition ${checked ? "left-[18px]" : "left-0.5"}`} />
      </button>
      {label}
    </label>
  );
}

export function TallyPurchasePostingPanel({
  caseId,
  onApprovePacket,
  quickView = false,
  onHeaderStateChange,
  onRefreshReady,
  onValidationStateChange,
  allowedBlockerKeys = [],
}: {
  caseId: string;
  quickView?: boolean;
  onApprovePacket?: () => Promise<void>;
  onHeaderStateChange?: (state: TallyPurchaseHeaderState) => void;
  onRefreshReady?: (refresh: () => Promise<void>) => void;
  onValidationStateChange?: (state: TallyPurchaseValidationState) => void;
  allowedBlockerKeys?: string[];
}) {
  const [showDetails, setShowDetails] = useState(false);
  const ctrl = usePurchasePostingController({ caseId, onApprovePacket, onHeaderStateChange, onRefreshReady, onValidationStateChange, allowedBlockerKeys });

  if (ctrl.state === "loading" && !ctrl.payload) {
    return (
      <div className="flex min-h-[420px] items-center justify-center text-sm text-slate-500">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Preparing the accounting review…
      </div>
    );
  }
  if (ctrl.state === "error" && !ctrl.payload) {
    return (
      <div className="mx-auto mt-8 max-w-2xl rounded-2xl border border-rose-200 bg-white p-6 shadow-sm">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 text-rose-600" />
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold text-slate-950">Tally posting is not available</h2>
            <p className="mt-1 text-sm text-rose-700">{ctrl.error}</p>
            <Button className="mt-4" onClick={() => void ctrl.load()} variant="outline">Retry</Button>
          </div>
        </div>
      </div>
    );
  }
  if (!ctrl.payload || !ctrl.payload.eligibility.eligible) {
    return (
      <div className="mx-auto mt-8 max-w-2xl rounded-2xl border border-amber-200 bg-white p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-950">Purchase invoice required</h2>
        <p className="mt-2 text-sm text-slate-600">The saved analysis contains no purchase invoice. Open Documents to check the original PDF.</p>
      </div>
    );
  }

  const { payload, review, derived } = ctrl;

  if (!review || !derived) {
    return (
      <div className="mx-auto mt-8 max-w-4xl rounded-2xl border border-amber-200 bg-white p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-950">Choose the invoice Kalika should post</h2>
        <p className="mt-2 text-sm text-slate-600">Duplicate copies have already been combined. Select the invoice billed to the active Tally company; an upstream mother bill should normally be left unselected.</p>
        {ctrl.error ? <div role="alert" className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{ctrl.error}</div> : null}
        <div className="mt-5 grid gap-3">
          {payload.eligibility.invoiceCandidates.map((c) => (
            <div className={`rounded-xl border p-4 ${c.recommended ? "border-emerald-300 bg-emerald-50/60" : "border-slate-200"}`} key={c.documentId}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-950">{c.invoiceNumber || "Invoice number missing"}</span>
                    {c.recommended ? <Badge className="bg-emerald-100 text-emerald-800">Recommended</Badge> : null}
                    {c.role === "mother_bill" ? <Badge variant="outline">Mother bill</Badge> : null}
                  </div>
                  <p className="mt-1 text-sm text-slate-700">{c.supplierName || "Unknown supplier"} → {c.buyerName || "Unknown buyer"}</p>
                  <p className="mt-1 text-xs text-slate-500">{c.reason}</p>
                </div>
                <Button disabled={!ctrl.selectedConnectionId || !ctrl.selectedCompanyName || ctrl.saving || ctrl.selectingInvoiceId !== null} onClick={() => void ctrl.handleInvoiceSelection(c.documentId)} variant={c.recommended ? "default" : "outline"}>
                  {ctrl.selectingInvoiceId === c.documentId ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  Use this invoice
                </Button>
              </div>
            </div>
          ))}
        </div>
        {!ctrl.selectedConnectionId || !ctrl.selectedCompanyName ? <p className="mt-4 text-sm font-medium text-amber-700">Select the Tally workstation and company above before choosing the invoice.</p> : null}
      </div>
    );
  }

  const switchDisabled = ctrl.locked || ctrl.saving;
  const deductionSwitches = (
    <>
      {derived.deductionSettings.purchaseGoodsTdsEnabled ? <ToggleSwitch checked={review.applyTds194q} disabled={switchDisabled} label="194Q TDS" onToggle={() => void ctrl.handleAdjustmentToggle("applyTds194q")} /> : null}
      {derived.deductionSettings.transporterTdsEnabled ? <ToggleSwitch checked={review.applyTransportTds} disabled={switchDisabled} label="Transport TDS" onToggle={() => void ctrl.handleAdjustmentToggle("applyTransportTds")} /> : null}
      {derived.deductionSettings.gstTdsEnabled ? <ToggleSwitch checked={review.applyGstTds} disabled={switchDisabled} label={derived.calculation?.taxMode === "cgst_sgst" ? "GST TDS (CGST + SGST)" : derived.calculation?.taxMode === "igst" ? "GST TDS (IGST)" : "GST TDS"} onToggle={() => void ctrl.handleAdjustmentToggle("applyGstTds")} /> : null}
      {derived.gstTdsOnWithoutAmount && !ctrl.saving ? <span className="text-xs font-medium text-amber-800">GST TDS enabled · ₹0 deducted</span> : null}
      <ToggleSwitch checked={review.tcsReceivable} disabled={switchDisabled} label="TCS Receivable" onToggle={() => void ctrl.handleAdjustmentToggle("tcsReceivable")} />
    </>
  );

  return (
    <div className="tally-purchase-workflow mx-auto max-w-6xl space-y-3 p-3 pb-32 sm:p-4 sm:pb-32" id="tally-header">
      {(!quickView || showDetails) && (
        <details className="rounded-xl border bg-white p-3 text-xs">
          <summary className="cursor-pointer font-semibold">Diagnose this invoice</summary>
          <p className="mt-2">{ctrl.selectedCompanyName} / {payload.connection?.machineName || "Connector"} / Catalogue validated {formatDateTime(payload.connection?.masterValidatedAt ?? null)}</p>
          <p>{ctrl.refreshingMasters ? "Checking Tally catalogue..." : ctrl.liveMastersReady ? "Catalogue loaded" : "Waiting for connector data"}</p>
          <p>Supplier: {review.supplierLedgerName || "Awaiting selection"} / {ctrl.editedFields.current.has("supplierLedgerName") ? "Edited in this session" : ctrl.supplierLedgerMatch?.reason || "No matching decision recorded"}</p>
          {review.lines.map((l) => <p key={l.lineId}>{l.description} / {l.stockItemName || "Stock item unresolved"} / {l.purchaseLedgerName || "Purchase ledger unresolved"}</p>)}
          {Object.entries(ctrl.readTimes).map(([phase, ms]) => <p key={phase}>{phase}: {(ms / 1000).toFixed(1)} s</p>)}
        </details>
      )}

      {payload.eligibility.invoiceCandidates.length > 1 && !ctrl.locked ? (
        <section className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="mb-2 text-xs font-semibold text-slate-900">Invoice selected for this Purchase voucher</div>
          <div className="flex flex-wrap gap-2">
            {payload.eligibility.invoiceCandidates.map((c) => (
              <Button className="h-auto min-h-9 whitespace-normal px-3 py-2 text-left" disabled={ctrl.locked || ctrl.saving || ctrl.selectingInvoiceId !== null} key={c.documentId} onClick={() => void ctrl.handleInvoiceSelection(c.documentId)} variant={c.documentId === review.selectedInvoiceDocumentId ? "default" : "outline"}>
                {ctrl.selectingInvoiceId === c.documentId ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : null}
                {c.invoiceNumber || "Invoice number missing"}{c.role === "mother_bill" ? " · Mother bill" : ""}
              </Button>
            ))}
          </div>
        </section>
      ) : null}

      {payload.posting?.status === "created" ? (
        <section className="flex items-center gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h3 className="text-xs font-semibold text-emerald-950">Purchase voucher created</h3>
            <p className="text-[11px] text-emerald-700">
              Tally voucher {payload.posting.tallyVoucherNumber || "—"}
              {payload.posting.invoiceNumber ? ` · Supplier invoice ${payload.posting.invoiceNumber}` : ""}
              {` · Verified ${formatDateTime(payload.posting.verifiedAt)}`}
            </p>
          </div>
        </section>
      ) : null}

      {payload.posting?.status !== "created" && ctrl.correctionBlockers.length === 0 && ctrl.tallyReviewRefreshing ? (
        <section className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-[11px] text-blue-800">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking latest Tally data…
        </section>
      ) : payload.posting?.status === "verification_required" ? (
        <section className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <strong className="block text-sm">{payload.posting.tallyMasterId ? `Voucher created. Tally master ID ${payload.posting.tallyMasterId}` : "Voucher status requires verification"}</strong>
              <span className="mt-0.5 block text-xs leading-5 text-amber-800">
                {payload.posting.lastError?.includes("25 MB connector limit")
                  ? "The last attempt exceeded the installed connector limit of 25 MB. Update that PC to version 1.2.50 or later, then verify in Tally before retrying."
                  : payload.posting.lastError || "Refresh after checking the voucher in Tally. Kalika will not create a duplicate voucher."}
              </span>
            </div>
            <Button className="shrink-0 border-amber-300 bg-white text-amber-900 hover:bg-amber-100" disabled={ctrl.queueing} onClick={() => void ctrl.handleVerifyExisting()} size="sm" variant="outline">
              {ctrl.queueing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Verify in Tally
            </Button>
          </div>
        </section>
      ) : null}

      {quickView && (
        <Button size="sm" variant="outline" aria-expanded={showDetails} onClick={() => setShowDetails((v) => !v)}>
          {showDetails ? "Hide voucher details" : ctrl.remainingCorrectionBlockers.length ? "Review required corrections" : "Review voucher details"}
        </Button>
      )}

      {(!quickView || showDetails) && (
        <>
          <PurchaseInvoiceSection ctrl={ctrl} />
          <PurchaseItemsSection ctrl={ctrl} />
          <PurchaseTaxesSection ctrl={ctrl} deductionSwitches={deductionSwitches} />
        </>
      )}

      {quickView && !showDetails && review.ewayBill?.record && (
        <div className="flex flex-wrap items-end gap-4 rounded-xl border bg-white px-4 py-3">
          <div className="flex-1 text-sm">
            E-way bill <strong>{review.ewayBill.number}</strong>
            <p className="text-xs text-slate-600">{[review.ewayBill.transportMode, review.ewayBill.vehicleNumber, review.ewayBill.transporterName, review.ewayBill.transportDocumentNumber && `LR ${review.ewayBill.transportDocumentNumber}`, review.ewayBill.toAddress && `Ship to ${review.ewayBill.toAddress}`].filter(Boolean).join(" / ")}</p>
          </div>
          <Field compact disabled={ctrl.locked} label="E-way bill generation date" onChange={(date) => ctrl.updateReview("ewayBill", { ...review.ewayBill!, date })} type="date" value={review.ewayBill.date} />
        </div>
      )}

      {quickView && !showDetails && (
        <div role="group" aria-label="Voucher tax adjustments" className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-slate-200 bg-white px-4 py-3">
          {deductionSwitches}
        </div>
      )}

      <PurchaseVoucherPreview ctrl={ctrl} />
      <PurchaseApprovalControls approval={ctrl.approval} hasUnsavedChanges={ctrl.hasUnsavedChanges} ready={Boolean(payload.posting && ctrl.effectivelyReadyForApproval)} />

      {(ctrl.error || ctrl.notice) ? (
        <div className={`sticky bottom-24 z-20 rounded-xl border px-4 py-3 text-sm shadow-lg ${
          ctrl.error ? "border-rose-200 bg-rose-50 text-rose-700"
            : ["approved", "queued", "creating"].includes(payload.posting?.status ?? "") || /waiting|refreshing|queued|creating|sending|preparing|reading|in line|tally is busy/i.test(ctrl.notice ?? "")
              ? "border-blue-200 bg-blue-50 text-blue-800"
              : payload.posting?.status === "verification_required" ? "border-amber-200 bg-amber-50 text-amber-800" : "border-emerald-200 bg-emerald-50 text-emerald-700"
        }`}>
          {ctrl.error || ctrl.notice}
        </div>
      ) : null}

      <div className={`${quickView ? "sticky bottom-0" : "fixed bottom-0 right-0 lg:left-[340px]"} z-30 border-t border-slate-200 bg-white/95 px-4 py-2.5 shadow-[0_-8px_24px_rgba(15,23,42,0.08)] backdrop-blur`}>
        <div className="mx-auto flex max-w-6xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <Database className="h-4 w-4" />
            <span>Packet: <strong>{caseStatusLabel(payload.caseStatus)}</strong></span>
            {payload.posting?.status !== "created" ? <><span>·</span><span>Tally voucher: <strong>{statusLabel(payload.posting?.status, payload.posting?.verificationResult?.verificationStatus)}</strong></span></> : null}
            {ctrl.saving ? <Badge variant="outline" className="border-slate-200 bg-slate-50 text-slate-600"><Loader2 className="mr-1 h-3 w-3 animate-spin" />Saving…</Badge>
              : ctrl.hasUnsavedChanges && ctrl.error ? <Badge variant="outline" className="border-red-200 bg-red-50 text-red-700">Not saved</Badge>
                : ctrl.hasUnsavedChanges ? <Badge variant="outline" className="border-slate-200 bg-slate-50 text-slate-600">Saving…</Badge>
                  : payload.posting ? <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-emerald-700">All changes saved</Badge> : null}
          </div>
          {payload.posting?.status === "created" ? (
            <div className="flex items-center justify-end gap-2 text-xs font-medium text-emerald-700">
              <CheckCircle2 className="h-4 w-4" />
              <span>Tally voucher {payload.posting.tallyVoucherNumber || "—"} created and verified{payload.posting.invoiceNumber ? ` · Invoice ${payload.posting.invoiceNumber}` : ""}</span>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              {ctrl.canSave && ctrl.error && !ctrl.saving ? (
                <Button disabled={!ctrl.canSave} onClick={() => void ctrl.handleSave()} variant="outline">
                  <FileCheck2 className="h-4 w-4" /> {ctrl.saveConflict ? "Reload latest" : "Retry save"}
                </Button>
              ) : null}
              {onApprovePacket && !ctrl.approval.required ? (
                <Button className="bg-emerald-700 text-white hover:bg-emerald-800" disabled={ctrl.approvingPacket || ctrl.locked || ctrl.saving} onClick={() => void ctrl.handleApprovePacket()}>
                  {ctrl.approvingPacket ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  {ctrl.approvingPacket ? "Approving packet" : "Approve packet"}
                </Button>
              ) : (
                <Button className={ctrl.canOpenConfirmation ? "bg-emerald-700 text-white hover:bg-emerald-800" : "bg-slate-200 text-slate-500"} disabled={!ctrl.canOpenConfirmation || ctrl.queueing} onClick={() => ctrl.setConfirmOpen(true)} title={ctrl.staleMastersBlocking ? "Refresh Tally data before approving this voucher." : undefined}>
                  {ctrl.tallyReviewRefreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  {ctrl.tallyReviewRefreshing ? "Checking Tally data" : ctrl.staleMastersBlocking ? "Refresh Tally data first" : ctrl.approval.required ? "Post approved purchase" : quickView ? "Post to Tally" : "Approve and send"}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
