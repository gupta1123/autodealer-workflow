import {
  GST_STATE_NAMES,
  normalizeMasterKey,
} from "@autodealer/shared/lib/purchase-voucher";
import {
  isPurchaseWithholdingOption,
  selectedMasterOption,
  type PurchaseWithholdingRole,
} from "@/lib/purchase-master-performance";
import type {
  TallyMasterOption,
  TallyPostingIssue,
  TallyPostingLine,
  TallyPostingReview,
} from "@/lib/tally-purchase-posting";

export function formatDateTime(value: string | null | undefined) {
  if (!value) return "Not available";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function formatShortDate(value: string | null | undefined) {
  if (!value) return "Missing";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(date);
}

export function parseNumericInput(value: string | number | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined) return null;
  const cleaned = String(value).replace(/,/g, "").trim();
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

export function money(value: string | null | undefined) {
  if (!value) return "₹0.00";
  const parsed = parseNumericInput(value);
  return parsed !== null
    ? new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(parsed)
    : value;
}

export function closingBalanceLabel(option: TallyMasterOption) {
  if (typeof option.closingBalance !== "number" || !Number.isFinite(option.closingBalance)) return null;
  const balanceType = option.closingBalanceType || (option.closingBalance < 0 ? "Dr" : option.closingBalance > 0 ? "Cr" : null);
  return `Closing ${money(String(Math.abs(option.closingBalance)))}${balanceType ? ` ${balanceType}` : ""}`;
}

export function tallyAmount(
  value: string | number | null | undefined,
  options: { credit?: boolean } = {}
) {
  const parsed = parseNumericInput(value ?? 0);
  if (parsed === null) return String(value ?? "0.00");
  const signed = options.credit && parsed > 0 ? -parsed : parsed;
  return new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(signed);
}

export function tallyQuantity(value: string | number | null | undefined) {
  const parsed = parseNumericInput(value ?? 0);
  if (parsed === null) return String(value ?? "0.000");
  return new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 9,
  }).format(parsed);
}

export function tonnesPerUnit(value: string) {
  const unit = value.trim().toLowerCase().replace(/[.\s]/g, "");
  if (/^(g|gms?|grams?|grms?)$/.test(unit)) return 0.000001;
  if (/^(kgs?|kilos?|kilograms?)$/.test(unit)) return 0.001;
  if (/^(qtls?|quintals?)$/.test(unit)) return 0.1;
  if (/^(mts?|(?:metric)?ton(?:ne)?s?)$/.test(unit)) return 1;
  return null;
}

export function purchasePreviewWeight(line: { quantity: string; unit: string; rate: string }) {
  const scale = tonnesPerUnit(line.unit);
  const quantity = parseNumericInput(line.quantity);
  const rate = parseNumericInput(line.rate);
  if (!scale || quantity === null || rate === null) return line;
  return { quantity: quantity * scale, rate: rate / scale, unit: "MT" };
}

export function tallyDate(value: string | null | undefined) {
  if (!value) return "Date missing";
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return value;
  const [, year, month, day] = match;
  const monthLabel = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(month) - 1];
  return monthLabel ? `${Number(day)}-${monthLabel}-${year.slice(-2)}` : value;
}

export function tallyWeekday(value: string | null | undefined) {
  if (!value) return "";
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return "";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime())
    ? ""
    : new Intl.DateTimeFormat("en-IN", { weekday: "long", timeZone: "UTC" }).format(date);
}

export function isValidDateInput(value: string | null | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

export function moneyOrMissing(value: string | null | undefined) {
  if (value === null || value === undefined || value.trim() === "") return "Not found";
  return money(value);
}

export function stateLabel(code: string | null | undefined) {
  if (!code) return "Not known";
  return GST_STATE_NAMES[code] ? `${GST_STATE_NAMES[code]} (${code})` : `State code ${code}`;
}

export function numericDifference(
  invoice: string | null | undefined,
  calculated: string | null | undefined
) {
  if (invoice === null || invoice === undefined || invoice.trim() === "") return null;
  const invoiceValue = parseNumericInput(invoice);
  const calculatedValue = parseNumericInput(calculated);
  if (invoiceValue === null || calculatedValue === null) return null;
  return String(calculatedValue - invoiceValue);
}

export function dedupeMasterOptions(options: TallyMasterOption[]) {
  const byName = new Map<string, TallyMasterOption>();
  const priority = (option: TallyMasterOption) => {
    if (option.type === "ledger") return 0;
    if (option.type === "gst_ledger") return 1;
    if (option.type === "tax_ledger") return 2;
    return 3;
  };

  for (const option of options) {
    // Preserve decimal points so "Input CGST 2.5%" and "Input CGST 25%" never collide.
    const key = normalizeMasterKey(option.name);
    if (!key) continue;
    const existing = byName.get(key);
    if (!existing || priority(option) < priority(existing)) {
      byName.set(key, option);
    }
  }

  return [...byName.values()];
}

export function caseStatusLabel(status: string | undefined) {
  if (status === "accepted") return "Accepted";
  if (status === "rejected") return "Rejected";
  if (status === "completed") return "Pending decision";
  if (status === "processing") return "Processing";
  if (status === "failed") return "Failed";
  return "Pending";
}

export function statusLabel(status: string | undefined, verificationStatus?: unknown) {
  if (!status) return "Draft";
  if (status === "created" && verificationStatus === "already_in_tally") return "Already in Tally";
  const labels: Record<string, string> = {
    draft: "Draft",
    correction_required: "Needs attention",
    ready_for_approval: "Ready to send",
    approved: "Approved",
    queued: "Sending to Tally",
    creating: "Creating in Tally",
    created: "Created",
    failed: "Failed",
    verification_required: "Check required",
  };
  if (labels[status]) return labels[status];
  return status.replaceAll("_", " ").replace(/\b\w/g, (character) => character.toUpperCase());
}

export function postingProgressMessage(
  status: string | undefined,
  verificationStatus?: unknown,
  tallyMasterId?: string | null
) {
  if (status === "approved") return "Voucher approved. Preparing the Tally command…";
  if (status === "queued") return "Voucher approved and queued. Waiting for Tally…";
  if (status === "creating") return "Tally is creating and verifying the Purchase voucher…";
  if (status === "created" && verificationStatus === "already_in_tally") {
    return "The existing Purchase voucher was found and linked; no duplicate was created.";
  }
  if (status === "created") return "Purchase voucher created and verified in Tally.";
  if (status === "verification_required") {
    return tallyMasterId
      ? `Tally created the voucher (ID ${tallyMasterId}), but verification needs attention.`
      : "The Tally write status needs verification before retrying.";
  }
  return null;
}

export function purchaseStageMessage(phase: string) {
  return ({
    preparing_source: "Preparing the source invoice and checking Tally…",
    checking_duplicates: "Checking this supplier invoice across the financial year…",
    validating_masters: "Validating the selected live Tally masters…",
    importing_voucher: "Creating the Purchase voucher in Tally…",
    verifying_voucher: "Reading the created voucher back from Tally…",
    verification_required: "The write result needs verification before any retry.",
    complete: "Purchase voucher created and verified in Tally.",
  } as Record<string, string>)[phase] ?? `Tally: ${phase.replaceAll("_", " ")}…`;
}

export function purchasePostingFailureMessage(
  error: string | null | undefined,
  result: Record<string, unknown> | null | undefined
) {
  const raw = error?.trim() || "";
  const stage = typeof result?.failureStage === "string" ? result.failureStage : "";
  const sourceDownloadFailed =
    stage === "preparing_source" ||
    /fetch failed|source (invoice|document).*(download|pdf)|download.*(invoice|pdf)|certificate|tls/i.test(raw);

  if (sourceDownloadFailed) {
    return "The connector could not download the source invoice PDF, so nothing was sent to Tally. Check the connector's internet access and retry.";
  }
  if (/currently open to|switch to .* before posting/i.test(raw)) return raw;
  if (/not ready|not reachable|econnrefused|connect.*tally/i.test(raw)) {
    return "Tally is not ready for posting. Keep the correct company open in Tally, refresh the connection, and retry.";
  }
  if (/tally reported \d+ import exception/i.test(raw)) {
    return "Tally rejected the Purchase voucher during import. No voucher was created, but Tally did not provide a field-level reason. Review the selected masters and tax/deduction setup, then retry.";
  }
  if (raw) return raw;
  return "The Purchase voucher could not be created. Check Tally and retry.";
}

export const ISSUE_REVIEW_FIELD: Partial<Record<string, keyof TallyPostingReview>> = {
  SUPPLIER_LEDGER_REQUIRED: "supplierLedgerName",
  SUPPLIER_LEDGER_GSTIN_MISMATCH: "supplierLedgerName",
  SUPPLIER_LEDGER_ROLE_COLLISION: "supplierLedgerName",
  CGST_LEDGER_REQUIRED: "cgstLedgerName",
  SGST_LEDGER_REQUIRED: "sgstLedgerName",
  IGST_LEDGER_REQUIRED: "igstLedgerName",
  FREIGHT_LEDGER_REQUIRED: "freightLedgerName",
  TDS_194Q_LEDGER_REQUIRED: "tds194qLedgerName",
  TRANSPORT_TDS_LEDGER_REQUIRED: "transportTdsLedgerName",
  CGST_TDS_LEDGER_REQUIRED: "cgstTdsLedgerName",
  SGST_TDS_LEDGER_REQUIRED: "sgstTdsLedgerName",
  IGST_TDS_LEDGER_REQUIRED: "igstTdsLedgerName",
  TCS_LEDGER_REQUIRED: "tcsLedgerName",
  ROUND_OFF_LEDGER_REQUIRED: "roundOffLedgerName",
};

export const withholdingIssueRole: Record<string, PurchaseWithholdingRole | undefined> = {
  TDS_194Q_LEDGER_REQUIRED: "194q",
  TRANSPORT_TDS_LEDGER_REQUIRED: "transport",
  CGST_TDS_LEDGER_REQUIRED: "cgst_tds",
  SGST_TDS_LEDGER_REQUIRED: "sgst_tds",
  IGST_TDS_LEDGER_REQUIRED: "igst_tds",
  TCS_LEDGER_REQUIRED: "tcs",
};

export const ISSUE_LINE_FIELDS: Partial<Record<string, Array<keyof TallyPostingLine>>> = {
  STOCK_ITEM_REQUIRED: ["stockItemName"],
  PURCHASE_LEDGER_REQUIRED: ["purchaseLedgerName"],
  PURCHASE_LEDGER_MATCHES_SUPPLIER: ["purchaseLedgerName"],
  LINE_ACCOUNTING_FIELDS_REQUIRED: ["description", "quantity", "unit", "rate", "taxableAmount"],
  LINE_TAXABLE_MISMATCH: ["quantity", "rate", "taxableAmount"],
  GODOWN_REQUIRED: ["godownName"],
};

export function issueFieldChanged(
  issue: TallyPostingIssue,
  checked: TallyPostingReview | null,
  current: TallyPostingReview | null,
  ledgers: TallyMasterOption[]
) {
  if (!checked || !current) return false;
  const field = ISSUE_REVIEW_FIELD[issue.code];
  if (field) {
    const value = current[field];
    if (typeof value !== "string" || !value.trim() || value === checked[field]) return false;
    const master = selectedMasterOption(ledgers, value);
    if (!master) return false;
    const role = withholdingIssueRole[issue.code];
    if (role) return isPurchaseWithholdingOption(master, role);
    if (issue.code === "SUPPLIER_LEDGER_GSTIN_MISMATCH" && master.gstin && current.supplierGstin)
      return master.gstin.trim().toUpperCase() === current.supplierGstin.trim().toUpperCase();
    return true;
  }
  const lineFields = ISSUE_LINE_FIELDS[issue.code];
  if (!lineFields || !issue.lineId) return false;
  const before = checked.lines.find((line) => line.lineId === issue.lineId);
  const after = current.lines.find((line) => line.lineId === issue.lineId);
  if (!before || !after) return false;
  if (issue.code === "PURCHASE_LEDGER_MATCHES_SUPPLIER" &&
      after.purchaseLedgerName.trim().toLowerCase() === current.supplierLedgerName.trim().toLowerCase()) return false;
  const changed = lineFields.some((key) => after[key] !== before[key]);
  const filled = lineFields.every((key) => String(after[key] ?? "").trim());
  return changed && filled;
}

export function issueAnchor(issue: TallyPostingIssue) {
  const byCode: Record<string, string> = {
    INVOICE_NUMBER_REQUIRED: "field-invoice-number",
    INVOICE_DATE_REQUIRED: "field-invoice-date",
    VOUCHER_DATE_REQUIRED: "field-voucher-date",
    INVOICE_TOTAL_REQUIRED: "field-invoice-total",
    SUPPLIER_GSTIN_REQUIRED: "field-supplier-gstin",
    BUYER_GSTIN_REQUIRED: "field-buyer-gstin",
    SUPPLIER_LEDGER_REQUIRED: "field-supplier-ledger",
    SUPPLIER_LEDGER_GSTIN_MISMATCH: "field-supplier-ledger",
    GST_RATE_REQUIRED: "field-gst-rate",
    CGST_LEDGER_REQUIRED: "field-cgst-ledger",
    SGST_LEDGER_REQUIRED: "field-sgst-ledger",
    IGST_LEDGER_REQUIRED: "field-igst-ledger",
    FREIGHT_LEDGER_REQUIRED: "field-freight-ledger",
    FREIGHT_GST_RATE_REQUIRED: "field-freight-rate",
    TDS_194Q_RATE_REQUIRED: "field-tds-194q-rate",
    TDS_194Q_LEDGER_REQUIRED: "field-tds-194q-ledger",
    TRANSPORT_TDS_RATE_REQUIRED: "field-transport-tds-rate",
    TRANSPORT_TDS_LEDGER_REQUIRED: "field-transport-tds-ledger",
    GST_TDS_RATE_REQUIRED: "field-gst-tds-rate",
    CGST_TDS_LEDGER_REQUIRED: "field-cgst-tds-ledger",
    SGST_TDS_LEDGER_REQUIRED: "field-sgst-tds-ledger",
    IGST_TDS_LEDGER_REQUIRED: "field-igst-tds-ledger",
    TCS_AMOUNT_REQUIRED: "field-tcs-amount",
    TCS_LEDGER_REQUIRED: "field-tcs-ledger",
    ROUND_OFF_LEDGER_REQUIRED: "field-round-off-ledger",
    SOURCE_REFERENCE_APPROVAL_REQUIRED: "field-source-reference",
  };
  if (byCode[issue.code]) return byCode[issue.code];
  if (issue.scope === "line" && issue.lineId) return `tally-line-${issue.lineId}`;
  if (issue.scope === "line") return "tally-items";
  if (issue.scope === "tax") return "tally-taxes";
  if (issue.scope === "source") return "tally-preview";
  if (issue.scope === "invoice") return "tally-invoice";
  if (issue.scope === "company") return "tally-header";
  return "tally-header";
}

export function areLineValuesReady(lines: ReadonlyArray<Pick<TallyPostingLine, "quantity" | "rate" | "taxableAmount">>) {
  return lines.length > 0 && lines.every((line) => {
    const qty = parseNumericInput(line.quantity);
    const rate = parseNumericInput(line.rate);
    const taxable = parseNumericInput(line.taxableAmount);
    return qty !== null && qty > 0 && rate !== null && rate > 0 && taxable !== null && taxable > 0;
  });
}
