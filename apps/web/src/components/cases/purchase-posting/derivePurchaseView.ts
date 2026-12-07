import {
  calculatePurchaseVoucher,
  calculateScrapGstTds,
} from "@autodealer/shared/lib/purchase-voucher";
import type {
  TallyMasterOption,
  TallyPostingIssue,
  TallyPostingResponse,
  TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import { areLineValuesReady, money, parseNumericInput } from "./formatters";

export type PurchaseTaxesCalculation = NonNullable<TallyPostingResponse["calculation"]>;

export type DerivedPurchaseView = {
  deductionSettings: TallyPostingResponse["accountingSettings"];
  calculation: PurchaseTaxesCalculation | null;
  calculationReady: boolean;
  purchaseGoodsTdsActive: boolean;
  tds194qBasisPreview: number;
  tds194qAmountPreview: number;
  cgstTdsActive: boolean;
  sgstTdsActive: boolean;
  igstTdsActive: boolean;
  transporterTdsActive: boolean;
  gstTdsOnWithoutAmount: boolean;
  showFreight: boolean;
  tallyRoundOff: number;
  showRoundOff: boolean;
  signedRoundOff: string;
  liveTcsAmount: number;
  liveCalculatedInvoiceTotal: number;
  liveCalculatedPayable: number;
  liveWithholdingTotal: number;
  liveTotalDifference: number;
  missingApplicableTaxMasters: boolean;
};

export function derivePurchaseView(input: {
  payload: TallyPostingResponse;
  review: TallyPostingReview;
  connectionReadable: boolean;
  mastersNeedSync: boolean;
  cgstOptions: TallyMasterOption[];
  sgstOptions: TallyMasterOption[];
  igstOptions: TallyMasterOption[];
  freightIssuesCount: number;
}): DerivedPurchaseView {
  const { payload, review } = input;
  const deductionSettings = payload.accountingSettings;
  const supplierState = review.supplierGstin.match(/^\d{2}/)?.[0] ?? null;
  const buyerState = (review.buyerGstin || payload.connection?.companyGstin || "").match(/^\d{2}/)?.[0] ?? null;
  const localTaxMode = supplierState && buyerState
    ? (supplierState === buyerState ? "cgst_sgst" as const : "igst" as const)
    : "unknown" as const;

  const scrapGstTds = calculateScrapGstTds({
    enabled: deductionSettings.gstTdsEnabled,
    applied: review.applyGstTds,
    taxMode: localTaxMode,
    invoiceDate: review.invoiceDate,
    supplierGstin: review.supplierGstin,
    buyerGstin: review.buyerGstin || payload.connection?.companyGstin || "",
    lines: review.lines.map((line) => ({ hsn: line.hsn, taxableAmount: line.taxableAmount })),
    printedCgstTdsAmount: payload.source?.invoiceCgstTdsAmount ?? "",
    printedSgstTdsAmount: payload.source?.invoiceSgstTdsAmount ?? "",
    printedIgstTdsAmount: payload.source?.invoiceIgstTdsAmount ?? "",
  });

  const sourceWithholdingAmount = [
    payload.source?.invoiceTds194qAmount?.trim() ? Number(payload.calculation?.tds194qAmount || 0) : 0,
    payload.source?.invoiceTransportTdsAmount?.trim() ? Number(payload.calculation?.transportTdsAmount || 0) : 0,
    payload.source?.invoiceCgstTdsAmount?.trim() ? Number(scrapGstTds.cgstTdsAmount || 0) : 0,
    payload.source?.invoiceSgstTdsAmount?.trim() ? Number(scrapGstTds.sgstTdsAmount || 0) : 0,
    payload.source?.invoiceIgstTdsAmount?.trim() ? Number(scrapGstTds.igstTdsAmount || 0) : 0,
  ].reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);

  const liveCore = calculatePurchaseVoucher({
    taxMode: localTaxMode,
    defaultGstRate: review.gstRate,
    lines: review.lines.map((line) => ({
      lineId: line.lineId,
      taxableAmount: line.taxableAmount,
      taxRate: line.taxRate || review.gstRate,
    })),
    freightAmount: review.freightAmount,
    freightGstRate: review.freightGstRate,
    invoiceGstAmount: payload.source?.invoiceTaxAmount ?? "",
    invoiceTotal: review.invoiceTotal,
    invoiceWithholdingAmount: String(sourceWithholdingAmount),
    sourceRoundOffAmount: payload.source?.invoiceRoundOffAmount ?? "",
    confirmedRoundOffAmount: review.roundOffAmount,
    tcsAmount: review.tcsReceivable ? review.tcsAmount : "0",
    tds194qEnabled: deductionSettings.purchaseGoodsTdsEnabled && review.applyTds194q,
    tds194qBasisAmount: review.tds194qBasisAmount,
    tds194qRate: review.tds194qRate,
    tds194qRounding: review.tds194qRounding,
    transportTdsEnabled: deductionSettings.transporterTdsEnabled && review.applyTransportTds,
    sourceTransportTdsAmount: payload.source?.invoiceTransportTdsAmount ?? "",
    transportTdsRate: review.transportTdsRate,
    cgstTdsAmount: scrapGstTds.cgstTdsAmount,
    sgstTdsAmount: scrapGstTds.sgstTdsAmount,
    igstTdsAmount: scrapGstTds.igstTdsAmount,
  });

  const calculation = payload.calculation
    ? {
        ...payload.calculation,
        ...liveCore,
        taxMode: localTaxMode,
        supplierStateCode: supplierState,
        buyerStateCode: buyerState,
        gstRate: review.gstRate,
        tds194qRounding: review.tds194qRounding,
        gstTdsRate: scrapGstTds.gstTdsRate,
        gstTdsBasisAmount: scrapGstTds.gstTdsBasisAmount,
        gstTdsAutomatic: scrapGstTds.gstTdsAutomatic,
        scrapGstTdsEligible: scrapGstTds.scrapGstTdsEligible,
      }
    : null;

  const calculationReady = Boolean(
    calculation &&
      areLineValuesReady(review.lines) &&
      calculation.taxMode !== "unknown" &&
      Number(review.gstRate) > 0 &&
      Number(calculation.basicAmount) > 0
  );
  const purchaseGoodsTdsActive = deductionSettings.purchaseGoodsTdsEnabled && review.applyTds194q;
  const cgstTdsActive = Number(calculation?.cgstTdsAmount || 0) > 0;
  const sgstTdsActive = Number(calculation?.sgstTdsAmount || 0) > 0;
  const igstTdsActive = Number(calculation?.igstTdsAmount || 0) > 0;
  const transporterTdsActive = deductionSettings.transporterTdsEnabled && review.applyTransportTds;
  const tallyRoundOff = Number(calculation?.roundOffAmount || 0);
  const reviewedTcs = parseNumericInput(review.tcsAmount);
  const liveTcsAmount = review.tcsReceivable && reviewedTcs !== null ? Math.abs(reviewedTcs) : 0;

  return {
    deductionSettings,
    calculation,
    calculationReady,
    purchaseGoodsTdsActive,
    tds194qBasisPreview: Number(review.tds194qBasisAmount || calculation?.basicAmount || 0),
    tds194qAmountPreview: Number(calculation?.tds194qAmount || 0),
    cgstTdsActive,
    sgstTdsActive,
    igstTdsActive,
    transporterTdsActive,
    gstTdsOnWithoutAmount: Boolean(
      deductionSettings.gstTdsEnabled && review.applyGstTds && calculation && !cgstTdsActive && !sgstTdsActive && !igstTdsActive
    ),
    showFreight: Number(payload.source?.invoiceFreightAmount) > 0 || Number(review.freightAmount) > 0 || input.freightIssuesCount > 0,
    tallyRoundOff,
    showRoundOff: tallyRoundOff !== 0,
    signedRoundOff: `${tallyRoundOff > 0 ? "+" : "−"} ${money(String(Math.abs(tallyRoundOff)))}`,
    liveTcsAmount,
    liveCalculatedInvoiceTotal: Number(calculation?.calculatedInvoiceTotal || 0),
    liveCalculatedPayable: Number(calculation?.calculatedPayable || 0),
    liveWithholdingTotal: Number(calculation?.totalWithholdingAmount || 0),
    liveTotalDifference: Number(calculation?.totalDifference || 0),
    missingApplicableTaxMasters:
      input.connectionReadable &&
      !input.mastersNeedSync &&
      (calculation?.taxMode === "cgst_sgst"
        ? input.cgstOptions.length === 0 || input.sgstOptions.length === 0
        : calculation?.taxMode === "igst"
          ? input.igstOptions.length === 0
          : false),
  };
}

export function groupIssuesByScope(issues: TallyPostingIssue[]) {
  const map = new Map<string, TallyPostingIssue[]>();
  for (const issue of issues) {
    const key = issue.lineId ? `line:${issue.lineId}` : issue.scope;
    const list = map.get(key);
    if (list) list.push(issue);
    else map.set(key, [issue]);
  }
  return map;
}
