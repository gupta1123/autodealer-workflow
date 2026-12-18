import type { PurchaseValidationPolicy, PurchaseValidationRuleKey } from "@/lib/purchase-accounting-settings";
import {
  isIsoCalendarDate,
  normalizeGstin,
  normalizeHsn,
  purchaseRateBasisPoints,
} from "@autodealer/shared/lib/purchase-voucher";

export type PurchasePostingStatus =
  | "draft" | "correction_required" | "ready_for_approval" | "approved"
  | "queued" | "creating" | "created" | "verification_required" | "failed";

export type PurchasePostingIssue = {
  code: string;
  label: string;
  message: string;
  scope: "case" | "company" | "invoice" | "line" | "tax" | "source";
  lineId?: string;
  requiresAcknowledgement?: boolean;
  policyRule?: PurchaseValidationRuleKey;
  suggestion?: string;
};

export type PurchasePostingDocumentInput = {
  id: string;
  document_type: string;
  source_file_name: string | null;
  source_hint: string | null;
  title: string;
  extracted_fields: unknown;
  markdown?: string | null;
};

export type PurchasePostingMasterInput = {
  id: string;
  master_type: string;
  master_key: string;
  tally_guid?: string | null;
  tally_name: string;
  parent_name: string | null;
  gstin: string | null;
  hsn_code: string | null;
  unit_name: string | null;
  tax_rate: number | null;
  group_path?: string | null;
  raw_payload?: Record<string, unknown>;
  is_active: boolean;
};

export type PurchasePostingMappingInput = {
  mapping_type: string;
  source_key: string;
  target_master_type?: string | null;
  target_master_key?: string | null;
  target_master_name: string;
  status: string;
};

export type PurchasePostingReviewLine = {
  lineId: string;
  description: string;
  hsn: string;
  quantity: string;
  unit: string;
  rate: string;
  taxableAmount: string;
  taxRate: string;
  stockItemName: string;
  purchaseLedgerName: string;
  godownName: string;
  batchName: string;
};

export type PurchaseEwayBill = {
  record: boolean;
  number: string;
  date: string;
  fromAddress: string;
  fromPlace: string;
  fromPincode: string;
  fromState: string;
  fromName?: string;
  fromGstin?: string;
  fromRegisteredState?: string;
  toName?: string;
  toGstin?: string;
  toRegisteredState?: string;
  transporterId?: string;
  transportDocumentDate?: string;
  subType?: string;
  toAddress?: string;
  transporterName?: string;
  transportDocumentNumber?: string;
  toPlace: string;
  toPincode: string;
  toState: string;
  transportMode: string;
  vehicleNumber: string;
  distanceKm: string;
};

export type PurchasePostingReview = {
  selectedInvoiceDocumentId: string;
  invoiceNumber: string;
  invoiceDate: string;
  voucherDate: string;
  supplierName: string;
  supplierGstin: string;
  buyerName: string;
  buyerGstin: string;
  vehicleNumber: string;
  invoiceTotal: string;
  gstRate: string;
  supplierLedgerName: string;
  cgstLedgerName: string;
  sgstLedgerName: string;
  igstLedgerName: string;
  freightAmount: string;
  freightGstRate: string;
  freightLedgerName: string;
  tds194qLedgerName: string;
  tds194qRate: string;
  applyTds194q: boolean;
  tds194qBasisAmount: string;
  tds194qRounding: "paise" | "nearest_rupee";
  applyTransportTds: boolean;
  applyGstTds: boolean;
  transportTdsLedgerName: string;
  transportTdsRate: string;
  cgstTdsLedgerName: string;
  sgstTdsLedgerName: string;
  igstTdsLedgerName: string;
  gstTdsRate: string;
  tdsLedgerName?: string;
  tdsRate?: string;
  tcsReceivable: boolean;
  tcsLedgerName: string;
  tcsAmount: string;
  roundOffLedgerName: string;
  roundOffAmount: string;
  sourceReferenceApproved: boolean;
  narration: string;
  ewayBill: PurchaseEwayBill | null;
  lines: PurchasePostingReviewLine[];
};

export type PurchasePostingSourceLine = PurchasePostingReviewLine & {
  printedTonneRateConfirmed?: boolean;
  material: "ms_scrap" | "sponge_iron" | "unknown";
  materialLabel: string;
  invoiceCgstAmount: string;
  invoiceSgstAmount: string;
  invoiceIgstAmount: string;
  invoiceTaxAmount: string;
  sourcePage: number | null;
};

export type PurchasePostingSource = {
  ewayBill: PurchaseEwayBill | null;
  documentId: string;
  documentType: string;
  lineSourceDocumentId: string;
  lineSourceDocumentType: string;
  lineRecovery: "invoice" | "linked_document";
  sourceFileName: string | null;
  sourceHint: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  supplierName: string;
  supplierGstin: string;
  buyerName: string;
  buyerGstin: string;
  vehicleNumber: string;
  invoiceTaxableAmount: string;
  invoiceTaxRate: string;
  invoiceTaxAmount: string;
  invoiceTotal: string;
  invoiceTdsAmount: string;
  invoiceTdsRate: string;
  invoiceFreightAmount: string;
  invoiceFreightGstRate: string;
  invoiceTds194qAmount: string;
  invoiceTds194qRate: string;
  invoiceTransportTdsAmount: string;
  invoiceTransportTdsRate: string;
  invoiceCgstTdsAmount: string;
  invoiceSgstTdsAmount: string;
  invoiceIgstTdsAmount: string;
  invoiceGstTdsRate: string;
  invoiceTcsAmount: string;
  invoiceRoundOffAmount: string;
  supersededInferredRoundOff?: string;
  godownName: string;
  batchName: string;
  lines: PurchasePostingSourceLine[];
};

export type PurchasePostingCalculation = {
  calculationVersion: number;
  taxMode: "cgst_sgst" | "igst" | "unknown";
  gstRate: string;
  supplierStateCode: string | null;
  buyerStateCode: string | null;
  basicAmount: string;
  freightAmount: string;
  gstTaxableAmount: string;
  cgstAmount: string;
  sgstAmount: string;
  igstAmount: string;
  gstAmount: string;
  taxBuckets: Array<{ kind: "cgst" | "sgst" | "igst"; rate: string; taxableBasis: string; amount: string }>;
  invoiceGstAmount: string;
  gstDifference: string;
  tdsAmount: string;
  tds194qAmount: string;
  tds194qBasisAmount: string;
  tds194qRounding: "paise" | "nearest_rupee";
  transportTdsAmount: string;
  transportTdsCalculatedAmount: string;
  transportTdsDifference: string;
  cgstTdsAmount: string;
  sgstTdsAmount: string;
  igstTdsAmount: string;
  gstTdsBasisAmount: string;
  gstTdsRate: string;
  gstTdsAutomatic: boolean;
  scrapGstTdsEligible: boolean;
  totalWithholdingAmount: string;
  tcsAmount: string;
  roundOffAmount: string;
  calculatedInvoiceTotal: string;
  calculatedPayable: string;
  invoiceTotal: string;
  totalDifference: string;
};

export type PurchaseInvoiceCandidate = {
  documentId: string;
  invoiceNumber: string;
  invoiceDate: string;
  supplierName: string;
  supplierGstin: string;
  buyerName: string;
  buyerGstin: string;
  sourceFileName: string | null;
  role: "kalika_facing" | "mother_bill" | "other";
  recommended: boolean;
  reason: string;
};

export type PurchasePostingPrepared = {
  eligible: boolean;
  canonicalInvoiceCount: number;
  invoiceCandidates: PurchaseInvoiceCandidate[];
  source: PurchasePostingSource | null;
  review: PurchasePostingReview | null;
  calculation: PurchasePostingCalculation | null;
  blockers: PurchasePostingIssue[];
  warnings: PurchasePostingIssue[];
  tallyPayload: Record<string, unknown> | null;
  suggestedStatus: "draft" | "correction_required" | "ready_for_approval";
};

export type PurchasePostingReviewPatch = Omit<Partial<PurchasePostingReview>, "lines"> & {
  lines?: Array<Partial<PurchasePostingReviewLine> & Pick<PurchasePostingReviewLine, "lineId">>;
};

export const TAX_TOLERANCE_PAISE = 0;
export const TOTAL_TOLERANCE_PAISE = 0;
export const MAX_ROUND_OFF_PAISE = 100;
// Suppliers print the rate rounded to 2 decimals, so quantity x rate can miss the printed
// taxable amount by a few paise. Up to one rupee is rounding; the printed amount is posted.
export const LINE_ROUNDING_TOLERANCE_PAISE = 100;
// The only blockers a reviewer may tick "allow anyway" on. The screen and approval both use this.
export const OVERRIDABLE_BLOCKER_CODES = new Set([
  "COMPANY_IDENTITY_REQUIRED", "COMPANY_GSTIN_INVALID", "BUYER_GSTIN_REQUIRED", "SUPPLIER_GSTIN_REQUIRED",
  "BUYER_COMPANY_GSTIN_MISMATCH", "SUPPLIER_LEDGER_GSTIN_MISMATCH", "HSN_MAPPING_REQUIRED",
  "STOCK_ITEM_HSN_MISMATCH", "STOCK_ITEM_UNIT_MISMATCH", "SOURCE_DOCUMENT_REQUIRED", "TALLY_MASTERS_STALE",
]);
export const DEFAULT_PURCHASE_VALIDATION_POLICY: PurchaseValidationPolicy = {
  companyGstinMissing: "warn",
  companyGstinInvalid: "warn",
  buyerGstinMissing: "warn",
  supplierGstinMissing: "warn",
  buyerCompanyGstinMismatch: "block",
  supplierLedgerGstinMismatch: "block",
  hsnMissing: "warn",
  stockItemHsnMismatch: "warn",
  stockItemUnitMismatch: "block",
  sourceDocumentMissing: "warn",
  caseNotAccepted: "block",
  staleTallyMasters: "warn",
  possibleDuplicate: "block",
};

export function text(value: unknown) {
  return value === null || value === undefined ? "" : String(value).replace(/\s+/g, " ").trim();
}

export function fieldsOf(document: PurchasePostingDocumentInput) {
  return document.extracted_fields && typeof document.extracted_fields === "object" && !Array.isArray(document.extracted_fields)
    ? (document.extracted_fields as Record<string, unknown>)
    : {};
}

export function normalizeKey(value: unknown) {
  return text(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function normalizePurchasePostingDate(value: unknown) {
  const raw = text(value);
  if (!raw) return "";
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/);
  if (iso) return iso[1];
  const parts = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})(?:$|[T\s].*)/);
  if (parts) {
    const year = parts[3].length === 2 ? `20${parts[3]}` : parts[3];
    return `${year}-${parts[2].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
  }
  const named = raw.match(
    /^(\d{1,2})[\s./-]+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[\s,./-]+(\d{2,4})(?:$|[T\s].*)/i
  );
  if (!named) return raw;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const month = months.indexOf(named[2].slice(0, 3).toLowerCase()) + 1;
  const year = named[3].length === 2 ? `20${named[3]}` : named[3];
  return `${year}-${String(month).padStart(2, "0")}-${named[1].padStart(2, "0")}`;
}

export const parseDate = normalizePurchasePostingDate;
export const isValidIsoDate = isIsoCalendarDate;

export function parseScaled(value: unknown, scale: number) {
  const normalized = text(value).replace(/,/g, "").replace(/[^0-9.+-]/g, "");
  const match = normalized.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!match || (!match[2] && !match[3])) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const whole = Number(match[2] || "0");
  if (!Number.isSafeInteger(whole)) return null;
  const decimals = Math.max(0, Math.round(Math.log10(scale)));
  const fractionSource = (match[3] || "").padEnd(decimals + 1, "0");
  const fraction = Number(fractionSource.slice(0, decimals) || "0");
  const roundDigit = Number(fractionSource[decimals] || "0");
  const result = whole * scale + fraction + (roundDigit >= 5 ? 1 : 0);
  return Number.isSafeInteger(result) ? sign * result : null;
}

export const moneyPaise = (value: unknown) => parseScaled(value, 100);
export const quantityMillis = (value: unknown) => parseScaled(value, 1000);
export const rateBasisPoints = (value: unknown) => purchaseRateBasisPoints(value);

export function normalizedRate(value: unknown) {
  const rate = rateBasisPoints(value);
  return rate === null ? text(value) : String(rate / 100);
}

export function formatPaise(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "";
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(Math.round(value));
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

export function sum(values: Array<number | null>) {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

export function materialFromHsn(hsnValue: string) {
  const hsn = normalizeHsn(hsnValue);
  if (hsn.startsWith("7204") || hsn === "73063090") return { material: "ms_scrap" as const, label: "MS Scrap", suggestedStockItem: "M S Scrap & Sponge Iron" };
  if (hsn === "72031000") return { material: "sponge_iron" as const, label: "Sponge Iron", suggestedStockItem: "M S Scrap & Sponge Iron" };
  return { material: "unknown" as const, label: "Manual selection required", suggestedStockItem: "" };
}

export function purchaseVoucherNumber(invoiceNumber: unknown, invoiceDate: unknown) {
  const invoice = text(invoiceNumber);
  const normalizedDate = normalizePurchasePostingDate(invoiceDate);
  if (!invoice || !/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) return invoice;
  const [year, month, day] = normalizedDate.split("-");
  const suffix = `/${day}.${month}.${year.slice(-2)}`;
  return invoice.endsWith(suffix) ? invoice : `${invoice}${suffix}`;
}

export function transportTdsRateForPayee(gstin: unknown) {
  const pan = normalizeGstin(gstin).slice(2, 12);
  if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) return "1";
  return pan[3] === "P" || pan[3] === "H" ? "1" : "2";
}

export function normalizePurchaseDuplicatePart(value: unknown) {
  return text(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function issue(
  code: string,
  label: string,
  message: string,
  scope: PurchasePostingIssue["scope"],
  lineId?: string
): PurchasePostingIssue {
  return { code, label, message, scope, ...(lineId ? { lineId } : {}) };
}
