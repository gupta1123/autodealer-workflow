import { invoiceIdentityEvidence } from "@/lib/line-items";
import type { PurchaseAccountingSettings, PurchaseValidationPolicy, PurchaseValidationRuleKey } from "@/lib/purchase-accounting-settings";
import {
  calculateExactProductPaise,
  calculateLineTaxablePaise,
  calculatePurchaseVoucher,
  calculateScrapGstTds,
  decimalPlaces,
  derivePurchaseTaxMode,
  normalizeGstin,
  normalizeHsn,
  normalizePurchaseUnit,
  postingQuantityForLine,
  PURCHASE_CALCULATION_VERSION,
  SCRAP_GST_TDS_EFFECTIVE_DATE,
  validGstin,
} from "@autodealer/shared/lib/purchase-voucher";
import { getCanonicalInvoiceDocuments, getPurchaseInvoiceCandidates, packetConsistencyWarnings, selectPurchaseInvoice } from "./candidates";
import {
  activeMasters,
  buildDefaultReview,
  hasMaster,
  isPurchaseTaxLedger,
  isWithholdingLedger,
  mappingSelects,
  masterIdentity,
  selectedMaster,
  withholdingLedgerIssue,
} from "./masters";
import { buildSource, findLinkedLineSource, linkedInvoiceDate, printedEwayNumber } from "./source";
import {
  DEFAULT_PURCHASE_VALIDATION_POLICY,
  fieldsOf,
  formatPaise,
  issue,
  isValidIsoDate,
  materialFromHsn,
  moneyPaise,
  normalizeKey,
  parseDate,
  purchaseVoucherNumber,
  quantityMillis,
  rateBasisPoints,
  sum,
  TAX_TOLERANCE_PAISE,
  text,
  TOTAL_TOLERANCE_PAISE,
  type PurchasePostingCalculation,
  type PurchasePostingDocumentInput,
  type PurchasePostingIssue,
  type PurchasePostingMappingInput,
  type PurchasePostingMasterInput,
  type PurchasePostingPrepared,
  type PurchasePostingReview,
  type PurchasePostingReviewLine,
  type PurchasePostingReviewPatch,
  type PurchasePostingSource,
} from "./types";

const POLICY_RULE_BY_CODE: Partial<Record<string, PurchaseValidationRuleKey>> = {
  CASE_NOT_ACCEPTED: "caseNotAccepted",
  TALLY_MASTERS_STALE: "staleTallyMasters",
  COMPANY_IDENTITY_REQUIRED: "companyGstinMissing",
  COMPANY_GSTIN_INVALID: "companyGstinInvalid",
  BUYER_GSTIN_REQUIRED: "buyerGstinMissing",
  SUPPLIER_GSTIN_REQUIRED: "supplierGstinMissing",
  BUYER_COMPANY_GSTIN_MISMATCH: "buyerCompanyGstinMismatch",
  SUPPLIER_LEDGER_GSTIN_MISMATCH: "supplierLedgerGstinMismatch",
  HSN_MAPPING_REQUIRED: "hsnMissing",
  STOCK_ITEM_HSN_MISMATCH: "stockItemHsnMismatch",
  STOCK_ITEM_UNIT_MISMATCH: "stockItemUnitMismatch",
  SOURCE_DOCUMENT_REQUIRED: "sourceDocumentMissing",
  DUPLICATE_INVOICE: "possibleDuplicate",
};

function applyValidationPolicy(blockers: PurchasePostingIssue[], warnings: PurchasePostingIssue[], policy: PurchaseValidationPolicy) {
  const effectiveBlockers: PurchasePostingIssue[] = [];
  const effectiveWarnings = [...warnings];
  for (const b of blockers) {
    const rule = POLICY_RULE_BY_CODE[b.code];
    if (!rule) { effectiveBlockers.push(b); continue; }
    const sev = policy[rule];
    if (sev === "off") continue;
    const controlled = { ...b, policyRule: rule };
    if (sev === "warn") effectiveWarnings.push({ ...controlled, requiresAcknowledgement: true });
    else effectiveBlockers.push(controlled);
  }
  return { blockers: effectiveBlockers, warnings: effectiveWarnings };
}

function calculate(
  source: PurchasePostingSource,
  review: PurchasePostingReview,
  buyerGstin: string,
  settings: PurchaseAccountingSettings
): PurchasePostingCalculation {
  const { taxMode, supplierStateCode, buyerStateCode } = derivePurchaseTaxMode(review.supplierGstin, buyerGstin || review.buyerGstin);
  const basic = sum(review.lines.map((l) => calculateLineTaxablePaise(l)));
  const invoiceLineGst = sum(source.lines.map((l) => sum([
    moneyPaise(l.invoiceCgstAmount), moneyPaise(l.invoiceSgstAmount), moneyPaise(l.invoiceIgstAmount),
    !l.invoiceCgstAmount && !l.invoiceSgstAmount && !l.invoiceIgstAmount ? moneyPaise(l.invoiceTaxAmount) : null,
  ])));
  const invoiceGst = moneyPaise(source.invoiceTaxAmount) ?? invoiceLineGst;
  const gstRateBps = rateBasisPoints(review.gstRate) ?? 0;

  const scrap = calculateScrapGstTds({
    enabled: settings.gstTdsEnabled,
    applied: review.applyGstTds,
    taxMode,
    invoiceDate: review.invoiceDate,
    supplierGstin: review.supplierGstin,
    buyerGstin: buyerGstin || review.buyerGstin,
    lines: review.lines,
    printedCgstTdsAmount: source.invoiceCgstTdsAmount,
    printedSgstTdsAmount: source.invoiceSgstTdsAmount,
    printedIgstTdsAmount: source.invoiceIgstTdsAmount,
  });

  const reviewed194qBasis = moneyPaise(review.tds194qBasisAmount);
  const tds194qBasis = reviewed194qBasis !== null && reviewed194qBasis > 0 ? reviewed194qBasis : basic;
  const tds194qActive = settings.purchaseGoodsTdsEnabled && review.applyTds194q;
  const raw194q = tds194qActive ? Math.round((tds194qBasis * (rateBasisPoints(review.tds194qRate) ?? 10)) / 10000) : 0;
  const tds194q = review.tds194qRounding === "nearest_rupee" ? Math.round(raw194q / 100) * 100 : raw194q;
  const printedTransportTds = moneyPaise(source.invoiceTransportTdsAmount);
  const transportTds = settings.transporterTdsEnabled && review.applyTransportTds && printedTransportTds !== null ? Math.abs(printedTransportTds) : 0;
  const printedWithholding = sum([
    moneyPaise(source.invoiceTds194qAmount) !== null ? tds194q : 0,
    printedTransportTds !== null ? transportTds : 0,
    moneyPaise(source.invoiceCgstTdsAmount) !== null ? scrap.cgstTdsPaise : 0,
    moneyPaise(source.invoiceSgstTdsAmount) !== null ? scrap.sgstTdsPaise : 0,
    moneyPaise(source.invoiceIgstTdsAmount) !== null ? scrap.igstTdsPaise : 0,
  ]);

  const calc = calculatePurchaseVoucher({
    taxMode,
    defaultGstRate: review.gstRate,
    lines: review.lines.map((l) => ({ lineId: l.lineId, taxableAmount: l.taxableAmount || formatPaise(calculateLineTaxablePaise(l)), taxRate: l.taxRate || review.gstRate })),
    freightAmount: review.freightAmount,
    freightGstRate: review.freightGstRate,
    invoiceGstAmount: formatPaise(invoiceGst),
    invoiceTotal: review.invoiceTotal,
    invoiceWithholdingAmount: formatPaise(printedWithholding),
    sourceRoundOffAmount: source.invoiceRoundOffAmount,
    confirmedRoundOffAmount: review.roundOffAmount,
    tcsAmount: review.tcsReceivable ? review.tcsAmount : "0",
    tds194qEnabled: tds194qActive,
    tds194qBasisAmount: formatPaise(tds194qBasis),
    tds194qRate: review.tds194qRate,
    tds194qRounding: review.tds194qRounding,
    transportTdsEnabled: settings.transporterTdsEnabled && review.applyTransportTds,
    sourceTransportTdsAmount: source.invoiceTransportTdsAmount,
    transportTdsRate: review.transportTdsRate,
    cgstTdsAmount: scrap.cgstTdsAmount,
    sgstTdsAmount: scrap.sgstTdsAmount,
    igstTdsAmount: scrap.igstTdsAmount,
  });

  return {
    taxMode,
    gstRate: formatPaise(gstRateBps).replace(/\.00$/, ""),
    supplierStateCode,
    buyerStateCode,
    ...calc,
    tdsAmount: formatPaise(sum([moneyPaise(calc.tds194qAmount), moneyPaise(calc.transportTdsAmount)])),
    tds194qRounding: review.tds194qRounding,
    gstTdsBasisAmount: scrap.gstTdsBasisAmount,
    gstTdsRate: scrap.cgstTdsPaise + scrap.sgstTdsPaise + scrap.igstTdsPaise > 0 ? scrap.gstTdsRate : review.gstTdsRate,
    gstTdsAutomatic: scrap.gstTdsAutomatic,
    scrapGstTdsEligible: scrap.scrapGstTdsEligible,
  };
}

function validateLines(
  review: PurchasePostingReview,
  source: PurchasePostingSource,
  masters: PurchasePostingMasterInput[],
  blockers: PurchasePostingIssue[],
  warnings: PurchasePostingIssue[]
) {
  const printedTaxable = moneyPaise(source.invoiceTaxableAmount);
  const excess = printedTaxable === null ? 0 : sum(review.lines.map((l) => moneyPaise(l.taxableAmount))) - printedTaxable;
  if (printedTaxable !== null && printedTaxable > 0 && excess > 0) {
    const seen = new Map<string, PurchasePostingReviewLine>();
    for (const line of review.lines) {
      if (moneyPaise(line.taxableAmount) !== excess) continue;
      const key = JSON.stringify([normalizeHsn(line.hsn), quantityMillis(line.quantity), normalizePurchaseUnit(line.unit), moneyPaise(line.rate)]);
      const prev = seen.get(key);
      if (prev) {
        const ev = [prev, line].map((c) => { const p = source.lines.find((r) => r.lineId === c.lineId)?.sourcePage; return c.description + (p ? ` (page ${p})` : ""); }).join(" and ");
        blockers.push(issue("POSSIBLE_DUPLICATE_LINE", "Verify repeated invoice rows", `${ev} have the same quantity, rate and amount. The excess equals one row. Check the printed invoice and correct the extraction before posting.`, "line", line.lineId));
        break;
      }
      seen.set(key, line);
    }
  }

  const liveGodowns = activeMasters(masters).filter((m) => m.master_type === "godown");
  for (const line of review.lines) {
    const lineGst = rateBasisPoints(line.taxRate || review.gstRate);
    if (lineGst === null || lineGst < 0 || lineGst > 2800) {
      blockers.push(issue("LINE_GST_RATE_REQUIRED", "Item GST rate is invalid", "Confirm a valid item GST rate; enter zero explicitly for exempt goods.", "line", line.lineId));
    }
    if (!line.hsn || materialFromHsn(line.hsn).material === "unknown") {
      blockers.push(issue("HSN_MAPPING_REQUIRED", "HSN mapping required", `Map ${line.hsn || "the missing HSN"} manually before posting.`, "line", line.lineId));
    }
    const qty = quantityMillis(line.quantity), rate = moneyPaise(line.rate), taxable = moneyPaise(line.taxableAmount);
    const stockItem = selectedMaster(masters, line.stockItemName, ["stock_item"]);
    if (!line.description || !line.unit || qty === null || qty <= 0 || rate === null || rate <= 0 || taxable === null || taxable <= 0) {
      blockers.push(issue("LINE_ACCOUNTING_FIELDS_REQUIRED", "Complete item values", "Description, quantity, unit, rate and taxable amount are required.", "line", line.lineId));
    } else {
      const posting = postingQuantityForLine(line, stockItem?.unit_name) ?? { quantity: line.quantity, rate: line.rate, unit: line.unit, converted: false };
      const unitMaster = selectedMaster(masters, posting.unit, ["unit"]);
      const livePrec = Number(unitMaster?.raw_payload?.decimalPlaces);
      const qtyPrec = Number.isFinite(livePrec) ? Math.max(0, Math.min(6, Math.trunc(livePrec))) : 3;
      if (decimalPlaces(posting.quantity) > qtyPrec || decimalPlaces(posting.rate) > 4) {
        blockers.push(issue("LINE_PRECISION_UNSUPPORTED", "Item precision is unsupported",
          posting.converted
            ? `In Tally's unit this line is ${posting.quantity} ${posting.unit} at ₹${posting.rate}. The ${posting.unit} unit supports ${qtyPrec} quantity decimal place${qtyPrec === 1 ? "" : "s"}; Purchase rates support up to 4 decimals.`
            : `The selected Tally unit supports ${qtyPrec} quantity decimal place${qtyPrec === 1 ? "" : "s"}; Purchase rates support up to 4 decimals.`,
          "line", line.lineId));
      }
      const calcTaxable = calculateExactProductPaise(line.quantity, line.rate);
      if (calcTaxable === null) {
        blockers.push(issue("LINE_PRECISION_UNSUPPORTED", "Item precision is unsupported", "This quantity and rate cannot be represented safely at paise precision.", "line", line.lineId));
        continue;
      }
      const printed = source.lines.find((c) => c.lineId === line.lineId && c.printedTonneRateConfirmed);
      const printedRound = printed && quantityMillis(printed.quantity) === qty && printed.unit === line.unit && printed.rate === line.rate && moneyPaise(printed.taxableAmount) === taxable && Math.abs(calcTaxable - taxable) <= 50;
      if (!printedRound && Math.abs(calcTaxable - taxable) > TOTAL_TOLERANCE_PAISE) {
        blockers.push(issue("LINE_TAXABLE_MISMATCH", "Line taxable amount does not reconcile", `${line.quantity} × ₹${line.rate} does not equal the taxable amount ₹${line.taxableAmount}.`, "line", line.lineId));
      }
    }

    if (!stockItem) {
      blockers.push(issue("STOCK_ITEM_REQUIRED", "Stock item missing", `Select an existing Tally stock item for ${line.description || line.hsn || "this line"}.`, "line", line.lineId));
    } else {
      if (stockItem.hsn_code && normalizeHsn(stockItem.hsn_code) !== normalizeHsn(line.hsn)) {
        blockers.push(issue("STOCK_ITEM_HSN_MISMATCH", "Stock item HSN does not match", `${stockItem.tally_name} uses HSN ${stockItem.hsn_code}, but the invoice line uses ${line.hsn}.`, "line", line.lineId));
      }
      const posting = line.unit ? postingQuantityForLine(line, stockItem.unit_name) : null;
      if (line.unit && !posting) {
        blockers.push(issue("STOCK_ITEM_UNIT_MISMATCH", "Stock item unit does not match", `${stockItem.tally_name} is kept in ${stockItem.unit_name} in Tally, but the invoice line is in ${line.unit}, and ${line.unit} cannot be converted to ${stockItem.unit_name}. Choose a stock item kept in ${line.unit}, or correct the unit.`, "line", line.lineId));
      } else if (posting?.converted) {
        warnings.push(issue("STOCK_ITEM_UNIT_CONVERTED", "Posted in the stock item's unit", `${stockItem.tally_name} is kept in ${posting.unit} in Tally, so this line posts as ${posting.quantity} ${posting.unit} at ₹${posting.rate} per ${posting.unit} (invoice: ${line.quantity} ${line.unit} at ₹${line.rate}). The amount is unchanged.`, "line", line.lineId));
      }
    }

    const purchaseLedger = selectedMaster(masters, line.purchaseLedgerName, ["ledger"]);
    if (!purchaseLedger) blockers.push(issue("PURCHASE_LEDGER_REQUIRED", "Purchase ledger missing", "Select the client purchase ledger from the active Tally company.", "line", line.lineId));
    if (purchaseLedger && normalizeKey(purchaseLedger.tally_name) === normalizeKey(review.supplierLedgerName)) {
      blockers.push(issue("PURCHASE_LEDGER_MATCHES_SUPPLIER", "Purchase ledger cannot be the supplier", "Select a Purchase Accounts ledger for the item. The supplier ledger is posted separately as the party payable.", "line", line.lineId));
    }
    if (purchaseLedger?.parent_name && !/purchase|direct\s*expense/i.test(masterIdentity(purchaseLedger))) {
      warnings.push(issue("PURCHASE_LEDGER_CLASSIFICATION_UNCONFIRMED", "Check this purchase ledger", `${purchaseLedger.tally_name} is grouped under ${purchaseLedger.parent_name} in Tally. Confirm that it is correct for this purchase.`, "line", line.lineId));
    }
    if (line.godownName && !selectedMaster(masters, line.godownName, ["godown"])) {
      blockers.push(issue("GODOWN_REQUIRED", "Godown missing", "Select an existing godown from the active Tally company.", "line", line.lineId));
    } else if (source.godownName && !line.godownName) {
      blockers.push(issue("GODOWN_REQUIRED", "Confirm storage location", `The packet lists ${source.godownName}. Choose the corresponding godown from the active company.`, "line", line.lineId));
    } else if (!line.godownName && liveGodowns.length > 1) {
      const suggestion = review.lines.map((o) => selectedMaster(masters, o.godownName, ["godown"])?.tally_name).find(Boolean) || liveGodowns.find((m) => /main\s+location/i.test(m.tally_name))?.tally_name || liveGodowns[0].tally_name;
      blockers.push({ ...issue("GODOWN_REQUIRED", "Godown missing", `Choose a godown for ${line.description || "this item"} — Tally rejects items without one in this company. Use ${suggestion}.`, "line", line.lineId), suggestion });
    }
  }
}

export function preparePurchasePosting(params: {
  documents: PurchasePostingDocumentInput[];
  masters: PurchasePostingMasterInput[];
  mappings?: PurchasePostingMappingInput[];
  savedReview?: Partial<PurchasePostingReview> | null;
  caseStatus: string;
  connectionReady: boolean;
  masterDataReady?: boolean;
  companyName: string;
  companyGstin?: string | null;
  sourceDocumentReference?: string | null;
  duplicateExists?: boolean;
  accountingSettings?: PurchaseAccountingSettings;
}): PurchasePostingPrepared {
  const blockers: PurchasePostingIssue[] = [];
  const warnings: PurchasePostingIssue[] = [];
  const mappings = params.mappings ?? [];
  const pages = params.documents.map((doc) => ({ type: doc.document_type, fields: fieldsOf(doc), markdown: doc.markdown }));
  const docs = params.documents.map((doc, i) => {
    const updates = invoiceIdentityEvidence(pages[i], pages);
    return Object.keys(updates).length ? { ...doc, extracted_fields: { ...pages[i].fields, ...updates } } : doc;
  });

  const canonicalInvoices = getCanonicalInvoiceDocuments(docs);
  const invoiceCandidates = getPurchaseInvoiceCandidates(docs, params.companyGstin);
  const empty = (eligible: boolean): PurchasePostingPrepared => ({
    eligible, canonicalInvoiceCount: canonicalInvoices.length, invoiceCandidates,
    source: null, review: null, calculation: null, blockers, warnings, tallyPayload: null, suggestedStatus: "correction_required",
  });

  if (canonicalInvoices.length === 0) {
    blockers.push(issue("NO_INVOICE", "Invoice required", "This case does not contain an invoice.", "case"));
    return empty(false);
  }

  const requestedId = text(params.savedReview?.selectedInvoiceDocumentId);
  const { selectedCandidate, missingCompanyInvoice, conflictingCopies } = selectPurchaseInvoice(canonicalInvoices, invoiceCandidates, params.companyGstin, requestedId);
  if (!selectedCandidate) {
    blockers.push(issue("INVOICE_SELECTION_REQUIRED", "Choose the invoice billed to your company",
      missingCompanyInvoice ? "Purchase invoice billed to the active company is missing. Check the bill-to GSTIN or attach the downstream invoice." :
      conflictingCopies ? "Copies of the same supplier invoice disagree on the buyer, date or total. Check the source pages and select the correct invoice." :
      `This packet contains ${canonicalInvoices.length} distinct commercial invoices. Select the invoice whose buyer is the active Tally company; duplicate copies have already been collapsed.`, "case"));
    return empty(true);
  }

  const invoice = canonicalInvoices.find((c) => c.id === selectedCandidate.documentId)!;
  const linkedLineSource = findLinkedLineSource(invoice, docs);
  const source = buildSource(invoice, linkedLineSource ?? invoice, docs);
  if (!isValidIsoDate(source.invoiceDate)) source.invoiceDate = linkedInvoiceDate(invoice, docs);
  if (linkedLineSource) {
    warnings.push(issue("INVOICE_LINES_RECOVERED_FROM_LINKED_DOCUMENT", "Item details came from another matching document",
      `The invoice did not contain readable item rows, so Kalika used the matching ${linkedLineSource.document_type}. Check the item details against the invoice before approval.`, "line"));
  }

  const review = buildDefaultReview(source, params.masters, mappings, normalizeGstin(params.companyGstin) || source.buyerGstin, requestedId && requestedId !== invoice.id ? undefined : params.savedReview);
  const original = pages[params.documents.findIndex((d) => d.id === invoice.id)];
  if (original) {
    const corr = invoiceIdentityEvidence(original, pages);
    if (corr.supplierGstin && review.supplierGstin === original.fields.supplierGstin) review.supplierGstin = corr.supplierGstin;
    if (corr.invoiceNumber && review.invoiceNumber === original.fields.invoiceNumber) review.invoiceNumber = corr.invoiceNumber;
    if (corr.documentDate && review.invoiceDate === parseDate(original.fields.documentDate)) review.invoiceDate = corr.documentDate;
  }
  review.selectedInvoiceDocumentId = invoice.id;
  warnings.push(...packetConsistencyWarnings(review, docs));

  if (review.ewayBill?.record) {
    const invBillNo = printedEwayNumber(invoice);
    if (invBillNo && source.ewayBill?.number && invBillNo !== source.ewayBill.number) {
      warnings.push({ ...issue("EWAY_NUMBER_CONFLICT", "Confirm e-way bill number", `The invoice shows ${invBillNo}; the linked e-way bill shows ${source.ewayBill.number}. Confirm the reference before posting.`, "invoice"), requiresAcknowledgement: true });
    }
    const receipts = docs.filter((d) => /lorry receipt/i.test(d.document_type));
    if (receipts.length && review.ewayBill.vehicleNumber && receipts.every((d) => fieldsOf(d).vehicleNumber && normalizeKey(fieldsOf(d).vehicleNumber) !== normalizeKey(review.ewayBill?.vehicleNumber))) {
      warnings.push({ ...issue("EWAY_RECEIPT_VEHICLE_CONFLICT", "Check the lorry receipt", "The receipt vehicle differs from the e-way bill vehicle. Confirm the transport details.", "invoice"), requiresAcknowledgement: true });
    }
  }
  if (selectedCandidate.role === "mother_bill") {
    warnings.push(issue("MOTHER_BILL_SELECTED", "Upstream mother bill selected", "This invoice appears to be billed to the intermediary rather than the active Tally company. Verify the buyer before approval.", "invoice"));
  }

  const settings: PurchaseAccountingSettings = {
    purchaseGoodsTdsEnabled: false, transporterTdsEnabled: false, gstTdsEnabled: false,
    ...params.accountingSettings,
    validationPolicy: { ...DEFAULT_PURCHASE_VALIDATION_POLICY, ...params.accountingSettings?.validationPolicy },
  };
  const calc = calculate(source, review, params.companyGstin || source.buyerGstin, settings);

  // Header & company checks
  if (params.caseStatus !== "accepted") {
    blockers.push(issue("CASE_NOT_ACCEPTED", "Case approval is separate", params.caseStatus === "rejected" ? "This case is rejected. Tally posting cannot be approved." : "Approve the packet-matching case separately before sending anything to Tally.", "case"));
  }
  if (!params.connectionReady || !params.companyName) blockers.push(issue("TALLY_NOT_READY", "Tally connection required", "Connect TallyPrime and keep the intended company open before posting.", "company"));
  if (params.connectionReady && params.masterDataReady === false) blockers.push(issue("TALLY_MASTERS_STALE", "Tally data is being refreshed", "Kalika is loading the latest ledgers and stock items from the selected company. Try again if the refresh does not finish.", "company"));
  if (!validGstin(review.buyerGstin)) blockers.push(issue("BUYER_GSTIN_REQUIRED", "Buyer GSTIN required", "Confirm the invoice buyer GSTIN before posting.", "invoice"));
  if (!review.invoiceNumber) blockers.push(issue("INVOICE_NUMBER_REQUIRED", "Invoice number required", "Enter the supplier invoice number.", "invoice"));
  if ((moneyPaise(review.invoiceTotal) ?? 0) <= 0) blockers.push(issue("INVOICE_TOTAL_REQUIRED", "Invoice total required", "Confirm a positive final invoice payable amount.", "invoice"));
  if (!isValidIsoDate(review.invoiceDate)) blockers.push(issue("INVOICE_DATE_REQUIRED", "Invoice date required", "Enter a valid invoice date.", "invoice"));
  if (!isValidIsoDate(review.voucherDate)) blockers.push(issue("VOUCHER_DATE_REQUIRED", "Tally voucher date required", "Enter the accounting date for the Tally voucher.", "invoice"));
  if (!validGstin(review.supplierGstin)) blockers.push(issue("SUPPLIER_GSTIN_REQUIRED", "Supplier GSTIN required", "Confirm the supplier GSTIN before posting.", "invoice"));

  const supplierLedger = selectedMaster(params.masters, review.supplierLedgerName, ["ledger"]);
  const supplierByGstin = validGstin(review.supplierGstin)
    ? activeMasters(params.masters).find((m) => m.master_type === "ledger" && normalizeGstin(m.gstin) === normalizeGstin(review.supplierGstin))?.tally_name
    : undefined;
  if (!supplierLedger) {
    blockers.push({ ...issue("SUPPLIER_LEDGER_REQUIRED", "Supplier ledger missing", `${text(review.supplierLedgerName) ? `${review.supplierLedgerName} is not a ledger in the selected Tally company.` : "Choose the party ledger."}${supplierByGstin ? ` Use ${supplierByGstin} (GSTIN ${review.supplierGstin}).` : ""}`, "invoice"), ...(supplierByGstin ? { suggestion: supplierByGstin } : {}) });
  } else if (supplierLedger.gstin && normalizeGstin(supplierLedger.gstin) !== normalizeGstin(review.supplierGstin)) {
    blockers.push({ ...issue("SUPPLIER_LEDGER_GSTIN_MISMATCH", "Supplier ledger GSTIN does not match", `${supplierLedger.tally_name} has GSTIN ${supplierLedger.gstin}, but the invoice is from ${review.supplierGstin}.${supplierByGstin ? ` Use ${supplierByGstin}.` : ""}`, "invoice"), ...(supplierByGstin ? { suggestion: supplierByGstin } : {}) });
  } else if (!supplierLedger.gstin) {
    warnings.push(issue("SUPPLIER_LEDGER_GSTIN_UNAVAILABLE", "GSTIN is missing from this supplier ledger", "Check that this is the correct supplier ledger before approval.", "invoice"));
  }

  if (review.ewayBill?.record) {
    if (!/^\d{12}$/.test(review.ewayBill.number)) blockers.push(issue("EWAY_BILL_NUMBER_INVALID", "E-way bill number not recorded", "Confirm the 12-digit e-way bill number or turn off Record in Tally.", "invoice"));
    if (!isValidIsoDate(review.ewayBill.date)) blockers.push(issue("EWAY_BILL_DATE_INVALID", "E-way bill date missing", "Enter the e-way bill date to record it in Tally.", "invoice"));
    if (review.ewayBill.transportDocumentDate && !isValidIsoDate(review.ewayBill.transportDocumentDate)) blockers.push(issue("EWAY_BILL_TRANSPORT_DATE_INVALID", "Transport document date is invalid", "Correct or clear the transport document date.", "invoice"));
    if (review.ewayBill.distanceKm && !/^\d{1,4}$/.test(review.ewayBill.distanceKm)) blockers.push(issue("EWAY_BILL_DISTANCE_INVALID", "E-way bill distance is not a number", "Enter the distance in whole kilometres.", "invoice"));
  }
  if (review.lines.length === 0) blockers.push(issue("LINE_ITEMS_REQUIRED", "Invoice items required", "No invoice items were found. Add the item details before approval.", "invoice"));

  validateLines(review, source, params.masters, blockers, warnings);

  // Tax, withholding, freight & round-off checks
  const gstRateBps = rateBasisPoints(review.gstRate);
  const gstApplicable = (moneyPaise(calc.invoiceGstAmount) ?? 0) > TAX_TOLERANCE_PAISE || (gstRateBps !== null && gstRateBps > 0);
  if ((gstApplicable || Boolean(text(review.gstRate))) && (gstRateBps === null || gstRateBps < 0 || (gstApplicable && gstRateBps === 0) || gstRateBps > 2800)) {
    blockers.push(issue("GST_RATE_REQUIRED", "GST rate required", "Confirm a valid invoice GST rate before posting.", "tax"));
  }
  const taxTypes = ["ledger", "gst_ledger", "tax_ledger"];
  const checkGstLedger = (head: "cgst" | "sgst" | "igst", name: string, rate: number, code: string, label: string) => {
    const m = selectedMaster(params.masters, name, taxTypes);
    if (!m || (!isPurchaseTaxLedger(m, head) && !mappingSelects(params.masters, mappings, "gst_rate", [`${head}:${rate}`, head], name))) {
      blockers.push(issue(code, label, `Select an existing purchase/input ${head.toUpperCase()} ledger.`, "tax"));
    }
  };
  if (gstApplicable && calc.taxMode === "unknown") blockers.push(issue("GST_STATE_REQUIRED", "GST state cannot be determined", "Confirm supplier and buyer GSTINs before calculating GST.", "tax"));
  else if (gstApplicable && calc.taxMode === "cgst_sgst") {
    checkGstLedger("cgst", review.cgstLedgerName, Number(review.gstRate || 0) / 2, "CGST_LEDGER_REQUIRED", "Input CGST ledger missing");
    checkGstLedger("sgst", review.sgstLedgerName, Number(review.gstRate || 0) / 2, "SGST_LEDGER_REQUIRED", "Input SGST ledger missing");
  } else if (gstApplicable) {
    checkGstLedger("igst", review.igstLedgerName, Number(review.gstRate || 0), "IGST_LEDGER_REQUIRED", "Input IGST ledger missing");
  }

  const hasPostScrap = isValidIsoDate(review.invoiceDate) && review.invoiceDate >= SCRAP_GST_TDS_EFFECTIVE_DATE && review.lines.some((l) => materialFromHsn(l.hsn).material === "ms_scrap");
  if (calc.scrapGstTdsEligible && !settings.gstTdsEnabled) {
    blockers.push(issue("SCRAP_GST_TDS_DISABLED", "Enable GST TDS for this metal-scrap purchase", "This registered-party MS Scrap purchase exceeds ₹2.5 lakh. Enable GST TDS in Purchase accounting settings so Kalika can withhold 1% CGST + 1% SGST, or 2% IGST.", "tax"));
  } else if (hasPostScrap && validGstin(review.supplierGstin) && validGstin(params.companyGstin || review.buyerGstin) && !calc.scrapGstTdsEligible && !review.applyGstTds) {
    warnings.push(issue("SCRAP_GST_TDS_CONTRACT_THRESHOLD_REVIEW", "Confirm the metal-scrap contract value", "This invoice alone does not exceed ₹2.5 lakh of MS Scrap. Confirm whether multiple invoices belong to one contract whose taxable value exceeds the threshold.", "tax"));
  }

  const purchaseGoodsTdsActive = (moneyPaise(calc.tds194qAmount) ?? 0) > 0;
  const gstTdsActive = sum([moneyPaise(calc.cgstTdsAmount), moneyPaise(calc.sgstTdsAmount), moneyPaise(calc.igstTdsAmount)]) > 0;
  const tcsReceivableActive = review.tcsReceivable && (moneyPaise(calc.tcsAmount) ?? 0) > 0;
  const checkWhLedger = (role: "194q" | "transport" | "cgst_tds" | "sgst_tds" | "igst_tds", keys: string[], name: string, code: string, label: string, kind: string) => {
    const m = selectedMaster(params.masters, name, ["ledger", "tax_ledger"]);
    if (!m || (!isWithholdingLedger(m, role) && !mappingSelects(params.masters, mappings, "tds_ledger", keys, name))) {
      blockers.push(withholdingLedgerIssue(code, label, kind, role, name, params.masters));
    }
  };
  const checkDeductionEvidence = (prefix: string, label: string, invAmt: string, calcAmt: string, required: boolean) => {
    const invP = moneyPaise(invAmt), calcP = moneyPaise(calcAmt) ?? 0;
    if (calcP > 0 && invP === null && required) blockers.push(issue(`${prefix}_INVOICE_EVIDENCE_REQUIRED`, `${label} is not confirmed from the invoice`, `The calculated ${label} must match an amount printed on the supplier invoice before approval.`, "tax"));
    else if (invP !== null && Math.abs(calcP - invP) > TAX_TOLERANCE_PAISE) blockers.push(issue(`${prefix}_MISMATCH`, `${label} does not reconcile`, `Calculated ${label} differs from the invoice by ₹${formatPaise(calcP - invP)}.`, "tax"));
  };

  if (purchaseGoodsTdsActive) {
    const bps = rateBasisPoints(review.tds194qRate);
    if (bps === null || bps <= 0 || bps > 1000) blockers.push(issue("TDS_194Q_RATE_REQUIRED", "Purchase TDS rate required", "Confirm the Section 194Q deduction rate.", "tax"));
    if ((moneyPaise(calc.tds194qBasisAmount) ?? 0) <= 0) blockers.push(issue("TDS_194Q_BASIS_REQUIRED", "Purchase TDS basis required", "Confirm the basic amount on which Section 194Q should be calculated.", "tax"));
    checkWhLedger("194q", ["194q", "purchase_goods"], review.tds194qLedgerName, "TDS_194Q_LEDGER_REQUIRED", "Purchase TDS ledger missing", "Section 194Q TDS");
    warnings.push(issue("TDS_194Q_USER_CONFIRMED", "Section 194Q enabled for this voucher", `Kalika calculated ₹${calc.tds194qAmount} at ${review.tds194qRate}% on ₹${calc.tds194qBasisAmount}. Eligibility was confirmed by the reviewer, not inferred from this invoice.`, "tax"));
  }
  if (gstTdsActive) {
    if ((rateBasisPoints(calc.gstTdsRate) ?? 0) <= 0) blockers.push(issue("GST_TDS_RATE_REQUIRED", "GST TDS rate required", "Confirm the GST withholding rate for the selected tax mode.", "tax"));
    if (calc.taxMode === "cgst_sgst") {
      checkDeductionEvidence("CGST_TDS", "CGST TDS", source.invoiceCgstTdsAmount, calc.cgstTdsAmount, !calc.gstTdsAutomatic);
      checkDeductionEvidence("SGST_TDS", "SGST TDS", source.invoiceSgstTdsAmount, calc.sgstTdsAmount, !calc.gstTdsAutomatic);
      checkWhLedger("cgst_tds", ["cgst_tds", "gst_tds_cgst"], review.cgstTdsLedgerName, "CGST_TDS_LEDGER_REQUIRED", "CGST TDS ledger missing", "CGST TDS");
      checkWhLedger("sgst_tds", ["sgst_tds", "gst_tds_sgst"], review.sgstTdsLedgerName, "SGST_TDS_LEDGER_REQUIRED", "SGST TDS ledger missing", "SGST TDS");
    } else if (calc.taxMode === "igst") {
      checkDeductionEvidence("IGST_TDS", "IGST TDS", source.invoiceIgstTdsAmount, calc.igstTdsAmount, !calc.gstTdsAutomatic);
      checkWhLedger("igst_tds", ["igst_tds", "gst_tds_igst"], review.igstTdsLedgerName, "IGST_TDS_LEDGER_REQUIRED", "IGST TDS ledger missing", "IGST TDS");
    }
  }

  const freightAmount = moneyPaise(review.freightAmount) ?? 0;
  if (freightAmount > 0) {
    if (!selectedMaster(params.masters, review.freightLedgerName, ["ledger"])) blockers.push(issue("FREIGHT_LEDGER_REQUIRED", "Freight ledger missing", "Select the Purchase freight or inward-transport ledger from live Tally.", "tax"));
    const fr = rateBasisPoints(review.freightGstRate);
    if (fr === null || fr < 0 || fr > 2800) blockers.push(issue("FREIGHT_GST_RATE_REQUIRED", "Freight GST rate is invalid", "Enter zero for exempt freight or a positive GST rate.", "tax"));
  }

  const transportTdsActive = (moneyPaise(calc.transportTdsAmount) ?? 0) > 0;
  if (transportTdsActive) {
    if ((rateBasisPoints(review.transportTdsRate) ?? 0) <= 0) blockers.push(issue("TRANSPORT_TDS_RATE_REQUIRED", "Transport TDS rate required", "Confirm the goods-transport TDS rate.", "tax"));
    checkWhLedger("transport", ["transport", "goods_transport"], review.transportTdsLedgerName, "TRANSPORT_TDS_LEDGER_REQUIRED", "Transport TDS ledger missing", "goods-transport TDS");
    if (moneyPaise(calc.transportTdsDifference) !== 0) blockers.push(issue("TRANSPORT_TDS_MISMATCH", "Transport TDS amount and rate disagree", `The extracted deduction differs from ${review.transportTdsRate}% of freight by ₹${calc.transportTdsDifference}. Correct the extracted invoice before posting.`, "tax"));
  }
  if (tcsReceivableActive && (!review.tcsLedgerName || !hasMaster(params.masters, review.tcsLedgerName, ["ledger", "tax_ledger"]))) {
    blockers.push(issue("TCS_LEDGER_REQUIRED", "TCS ledger missing", "Select the configured TCS Receivable ledger.", "tax"));
  }

  const gstDelta = moneyPaise(calc.gstDifference) ?? 0;
  const totalDelta = moneyPaise(calc.totalDifference) ?? 0;
  const sharedRoundDiff = gstDelta === totalDelta && Math.abs(gstDelta) <= 200;
  if (Math.abs(gstDelta) > TAX_TOLERANCE_PAISE) {
    blockers.push(issue("GST_MISMATCH", "GST does not reconcile", sharedRoundDiff
      ? `Invoice GST is ₹${source.invoiceTaxAmount}. Calculated GST is ₹${calc.gstAmount}. The same ₹${calc.gstDifference} difference carries into the voucher total. Check the printed tax and round-off before posting.`
      : `Calculated GST (₹${calc.gstAmount}) differs from invoice GST (₹${source.invoiceTaxAmount}) by ₹${calc.gstDifference}.`, "tax"));
  }
  if (Math.abs(totalDelta) > TOTAL_TOLERANCE_PAISE && !(sharedRoundDiff && Math.abs(gstDelta) > TAX_TOLERANCE_PAISE)) {
    blockers.push(issue("TOTAL_MISMATCH", "Invoice total does not reconcile", `Calculated invoice total differs from the supplier invoice by ₹${calc.totalDifference}.`, "tax"));
  }
  if (moneyPaise(calc.roundOffAmount) && !review.roundOffLedgerName) blockers.push(issue("ROUND_OFF_LEDGER_REQUIRED", "Round-off ledger missing", "Select an existing round-off ledger.", "tax"));
  else if (review.roundOffLedgerName && !hasMaster(params.masters, review.roundOffLedgerName, ["ledger"])) blockers.push(issue("ROUND_OFF_LEDGER_REQUIRED", "Round-off ledger missing", "The selected round-off ledger is not present in the active Tally company.", "tax"));

  const supplierKey = normalizeKey(review.supplierLedgerName);
  const collisions = [
    freightAmount > 0 && { role: "freight", name: review.freightLedgerName },
    ...(calc.taxMode === "cgst_sgst" ? [{ role: "CGST", name: review.cgstLedgerName }, { role: "SGST", name: review.sgstLedgerName }] : calc.taxMode === "igst" ? [{ role: "IGST", name: review.igstLedgerName }] : []),
    purchaseGoodsTdsActive && { role: "Section 194Q TDS", name: review.tds194qLedgerName },
    transportTdsActive && { role: "transport TDS", name: review.transportTdsLedgerName },
    ...(gstTdsActive && calc.taxMode === "cgst_sgst" ? [{ role: "CGST TDS", name: review.cgstTdsLedgerName }, { role: "SGST TDS", name: review.sgstTdsLedgerName }] : gstTdsActive && calc.taxMode === "igst" ? [{ role: "IGST TDS", name: review.igstTdsLedgerName }] : []),
    tcsReceivableActive && { role: "TCS", name: review.tcsLedgerName },
    Boolean(moneyPaise(calc.roundOffAmount)) && { role: "round-off", name: review.roundOffLedgerName },
  ].filter((e): e is { role: string; name: string } => Boolean(e && e.name && normalizeKey(e.name) === supplierKey));
  if (collisions.length > 0) {
    const roles = Array.from(new Set(collisions.map((c) => c.role)));
    blockers.push(issue("SUPPLIER_LEDGER_ROLE_COLLISION", "Supplier ledger is reused", `Select separate ${roles.join(", ")} ledger${roles.length === 1 ? "" : "s"}. The supplier ledger is reserved for the final party payable.`, "tax"));
  }
  if (!params.sourceDocumentReference) blockers.push(issue("SOURCE_DOCUMENT_REQUIRED", "Source invoice unavailable", "The original invoice file must remain available from the Tally entry.", "source"));
  if (params.duplicateExists) blockers.push(issue("DUPLICATE_INVOICE", "Possible duplicate invoice", "This supplier invoice has already been approved or sent to the selected Tally company.", "invoice"));

  const tallyPayload = {
    companyName: params.companyName,
    voucherType: "Purchase",
    voucherNumber: purchaseVoucherNumber(review.invoiceNumber, review.invoiceDate),
    supplierInvoiceNumber: text(review.invoiceNumber),
    supplierInvoiceDate: review.invoiceDate,
    voucherDate: review.voucherDate,
    supplierLedgerName: review.supplierLedgerName,
    supplierGstin: review.supplierGstin,
    buyerGstin: review.buyerGstin,
    vehicleNumber: review.vehicleNumber,
    ...(review.ewayBill?.record && /^\d{12}$/.test(review.ewayBill.number) && isValidIsoDate(review.ewayBill.date) ? { ewayBill: { ...review.ewayBill } } : {}),
    taxMode: calc.taxMode,
    items: review.lines.map((line) => {
      const stockItem = selectedMaster(params.masters, line.stockItemName, ["stock_item"]);
      const posting = postingQuantityForLine(line, stockItem?.unit_name) ?? { quantity: line.quantity, rate: line.rate, unit: line.unit, converted: false };
      return {
        lineId: line.lineId, stockItemName: line.stockItemName, purchaseLedgerName: line.purchaseLedgerName,
        description: line.description, hsn: normalizeHsn(line.hsn),
        quantity: posting.quantity, unit: posting.unit, rate: posting.rate,
        taxableAmount: line.taxableAmount || formatPaise(calculateLineTaxablePaise(line)),
        taxRate: line.taxRate || review.gstRate, godownName: line.godownName, batchName: line.batchName,
      };
    }),
    charges: [
      ...(freightAmount > 0 ? [{ kind: "freight", name: review.freightLedgerName, rate: review.freightGstRate, taxableBasis: calc.freightAmount, amount: calc.freightAmount }] : []),
      ...calc.taxBuckets.map((b) => ({ ...b, name: b.kind === "cgst" ? review.cgstLedgerName : b.kind === "sgst" ? review.sgstLedgerName : review.igstLedgerName })),
      ...(tcsReceivableActive ? [{ kind: "tcs", name: review.tcsLedgerName, amount: calc.tcsAmount }] : []),
    ],
    withholdings: [
      ...(purchaseGoodsTdsActive ? [{ kind: "tds_194q", name: review.tds194qLedgerName, rate: review.tds194qRate, taxableBasis: calc.tds194qBasisAmount, rounding: calc.tds194qRounding, amount: calc.tds194qAmount }] : []),
      ...(transportTdsActive ? [{ kind: "transport_tds", name: review.transportTdsLedgerName, rate: review.transportTdsRate, taxableBasis: calc.freightAmount, amount: calc.transportTdsAmount }] : []),
      ...(gstTdsActive && calc.taxMode === "cgst_sgst"
        ? [{ kind: "cgst_tds", name: review.cgstTdsLedgerName, rate: calc.gstTdsRate, taxableBasis: calc.gstTdsBasisAmount, amount: calc.cgstTdsAmount }, { kind: "sgst_tds", name: review.sgstTdsLedgerName, rate: calc.gstTdsRate, taxableBasis: calc.gstTdsBasisAmount, amount: calc.sgstTdsAmount }]
        : gstTdsActive && calc.taxMode === "igst" ? [{ kind: "igst_tds", name: review.igstTdsLedgerName, rate: calc.gstTdsRate, taxableBasis: calc.gstTdsBasisAmount, amount: calc.igstTdsAmount }] : []),
    ],
    ledgers: {
      cgst: calc.taxMode === "cgst_sgst" ? { name: review.cgstLedgerName, amount: calc.cgstAmount } : null,
      sgst: calc.taxMode === "cgst_sgst" ? { name: review.sgstLedgerName, amount: calc.sgstAmount } : null,
      igst: calc.taxMode === "igst" ? { name: review.igstLedgerName, amount: calc.igstAmount } : null,
      tds: null,
      tcs: tcsReceivableActive ? { name: review.tcsLedgerName, amount: calc.tcsAmount } : null,
      roundOff: moneyPaise(calc.roundOffAmount) ? { name: review.roundOffLedgerName, amount: calc.roundOffAmount } : null,
    },
    basicAmount: calc.basicAmount,
    finalPayableAmount: calc.calculatedPayable,
    canonicalVersion: 2,
    calculationVersion: calc.calculationVersion,
    narration: review.narration,
  };

  const effective = applyValidationPolicy(blockers, warnings, settings.validationPolicy);
  return {
    eligible: true, canonicalInvoiceCount: canonicalInvoices.length, invoiceCandidates,
    source, review, calculation: calc, blockers: effective.blockers, warnings: effective.warnings,
    tallyPayload, suggestedStatus: effective.blockers.length > 0 ? "correction_required" : "ready_for_approval",
  };
}

export function compactPurchasePostingReview(base: PurchasePostingReview | null, reviewed: PurchasePostingReview | null): PurchasePostingReviewPatch {
  if (!reviewed) return {};
  if (!base) return reviewed;
  const patch: PurchasePostingReviewPatch = {};
  for (const key of (Object.keys(reviewed) as Array<keyof PurchasePostingReview>).filter((k) => k !== "lines")) {
    if (key === "ewayBill") {
      if (JSON.stringify(reviewed.ewayBill ?? null) !== JSON.stringify(base.ewayBill ?? null)) patch.ewayBill = reviewed.ewayBill;
      continue;
    }
    if (reviewed[key] !== base[key]) (patch as Record<string, unknown>)[key] = reviewed[key];
  }
  const baseLines = new Map(base.lines.map((l) => [l.lineId, l]));
  const linePatches = reviewed.lines.flatMap((line) => {
    const baseLine = baseLines.get(line.lineId);
    const lp: Partial<PurchasePostingReviewLine> & Pick<PurchasePostingReviewLine, "lineId"> = { lineId: line.lineId };
    for (const k of Object.keys(line) as Array<keyof PurchasePostingReviewLine>) {
      if (k !== "lineId" && line[k] !== baseLine?.[k]) (lp as Record<string, unknown>)[k] = line[k];
    }
    return Object.keys(lp).length > 1 ? [lp] : [];
  });
  if (linePatches.length > 0) patch.lines = linePatches;
  return patch;
}
