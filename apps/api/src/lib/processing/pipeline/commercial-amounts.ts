import { enrichDocumentsWithPacketGstTaxContext, recoverPrintedTonneLine } from "@/lib/line-items";
import type { CaseDoc, CommercialLineItem, FieldKey } from "@/types/pipeline";
import { COMMERCIAL_TOTAL_DOC_TYPES } from "./constants";
import { areFieldRecordsEqual } from "./packet-consensus";
import { applyConsigneeBuyerGuard, isInvoiceDocType, isPurchaseOrderDocType } from "./prompts-and-guards";
import { formatNumberForField, isClearMagnitudeError, numbersClose, parseLooseNumber } from "./shared-helpers";


function normalizeTaxRateValue(value: number | null) {
  if (value === null || !Number.isFinite(value)) return null;
  const rounded = Math.round(value * 100) / 100;
  return rounded >= 0 && rounded <= 40 ? rounded : null;
}


function parseTaxRateField(value: string | number | null | undefined) {
  return normalizeTaxRateValue(parseLooseNumber(value));
}


function selectDominantTaxRate(rates: number[]) {
  const counts = new Map<string, { value: number; count: number }>();
  rates.forEach((rate) => {
    const normalized = normalizeTaxRateValue(rate);
    if (normalized === null) return;
    const key = formatNumberForField(normalized);
    const current = counts.get(key) ?? { value: normalized, count: 0 };
    current.count += 1;
    counts.set(key, current);
  });

  return [...counts.values()].sort((left, right) => right.count - left.count || right.value - left.value)[0]?.value ?? null;
}


function getLineItemTaxRate(item: CommercialLineItem) {
  const taxRate = parseTaxRateField(item.taxRate);
  if (taxRate !== null) return taxRate;

  const igstRate = parseTaxRateField(item.igstRate);
  if (igstRate !== null) return igstRate;

  const cgstRate = parseTaxRateField(item.cgstRate);
  const sgstRate = parseTaxRateField(item.sgstRate);
  if (cgstRate !== null && sgstRate !== null) return normalizeTaxRateValue(cgstRate + sgstRate);

  return cgstRate ?? sgstRate;
}


type TaxRateFieldKey = "taxRate" | "cgstRate" | "sgstRate" | "igstRate";

type GstTaxMode = "igst" | "split" | "unknown";


const HOME_GST_STATE_CODE = "27";

const DEFAULT_GST_RATE = 18;

const STANDARD_GST_RATES = [0, 0.25, 3, 5, 12, 18, 28];


function inferTaxRateFromAmounts(fields: Partial<Record<FieldKey, string>>) {
  let taxableBase = parseLooseNumber(fields.subtotal);
  let taxAmount = parseLooseNumber(fields.taxAmount);
  const totalAmount = parseLooseNumber(fields.totalAmount);

  if ((taxAmount === null || taxAmount <= 0) && taxableBase !== null && totalAmount !== null && totalAmount > taxableBase) {
    taxAmount = totalAmount - taxableBase;
  }

  if ((taxableBase === null || taxableBase <= 0) && taxAmount !== null && totalAmount !== null && totalAmount > taxAmount) {
    taxableBase = totalAmount - taxAmount;
  }

  if (taxableBase === null || taxableBase <= 0 || taxAmount === null || taxAmount <= 0) return null;
  return normalizeTaxRateValue((taxAmount / taxableBase) * 100);
}


function normalizeKnownGstRate(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  let closest: number | null = null;
  let closestDelta = Number.POSITIVE_INFINITY;
  for (const rate of STANDARD_GST_RATES) {
    const delta = Math.abs(rate - value);
    if (delta < closestDelta) {
      closest = rate;
      closestDelta = delta;
    }
  }
  return closestDelta <= 0.25 ? closest : null;
}


function getDominantLineItemSpecificTaxRate(
  lineItems: CommercialLineItem[] | undefined,
  field: TaxRateFieldKey
) {
  const rates = (lineItems ?? [])
    .map((item) => parseTaxRateField(item[field]))
    .filter((value): value is number => value !== null);
  return selectDominantTaxRate(rates);
}


function getGstinStateCode(value: string | undefined) {
  const normalized = value?.toUpperCase().replace(/[^0-9A-Z]/g, "") ?? "";
  const match = normalized.match(/\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]/);
  return match?.[0].slice(0, 2) ?? null;
}


function inferTaxModeFromGstins(fields: Partial<Record<FieldKey, string>>): GstTaxMode {
  const supplierState = getGstinStateCode(fields.supplierGstin);
  const buyerState = getGstinStateCode(fields.buyerGstin);

  if (supplierState && buyerState) {
    return supplierState === buyerState ? "split" : "igst";
  }

  return "unknown";
}


function getLineItemTaxRateForMode(item: CommercialLineItem, taxMode: GstTaxMode) {
  const taxRate = parseTaxRateField(item.taxRate);
  const igstRate = parseTaxRateField(item.igstRate);
  const cgstRate = parseTaxRateField(item.cgstRate);
  const sgstRate = parseTaxRateField(item.sgstRate);
  const singleSplitRate = cgstRate ?? sgstRate;
  const taxRateLooksLikeSingleSplitComponent =
    taxRate !== null &&
    singleSplitRate !== null &&
    Math.abs(taxRate - singleSplitRate) <= 0.25;

  if (taxMode === "igst") {
    if (igstRate !== null) return igstRate;
    if (cgstRate !== null && sgstRate !== null) return normalizeTaxRateValue(cgstRate + sgstRate);
    if (taxRate !== null && !taxRateLooksLikeSingleSplitComponent) return taxRate;
    return null;
  }

  if (taxMode === "split") {
    if (cgstRate !== null && sgstRate !== null) return normalizeTaxRateValue(cgstRate + sgstRate);
    if (igstRate !== null) return igstRate;
    if (taxRate !== null && !taxRateLooksLikeSingleSplitComponent) return taxRate;
    return null;
  }

  if (taxRate !== null) return taxRate;
  return getLineItemTaxRate(item);
}


function getDominantLineItemTaxRateForMode(
  lineItems: CommercialLineItem[] | undefined,
  taxMode: GstTaxMode
) {
  const rates = (lineItems ?? [])
    .map((item) => getLineItemTaxRateForMode(item, taxMode))
    .filter((value): value is number => value !== null);
  return selectDominantTaxRate(rates);
}


function setDocumentTaxRateField(
  fields: Partial<Record<FieldKey, string>>,
  key: TaxRateFieldKey,
  rate: number
) {
  const formatted = formatNumberForField(rate);
  if (fields[key] === formatted) return false;
  fields[key] = formatted;
  return true;
}


function enrichDocumentTaxRateFields(doc: CaseDoc) {
  const fields = { ...doc.fields };
  let changed = false;
  const taxMode = inferTaxModeFromGstins(fields);
  const lineRates = (doc.lineItems ?? [])
    .map((item) => getLineItemTaxRateForMode(item, taxMode))
    .filter((value): value is number => value !== null);
  const amountDerivedRate = inferTaxRateFromAmounts(fields);
  const totalRate =
    amountDerivedRate ??
    parseTaxRateField(fields.taxRate) ??
    getDominantLineItemTaxRateForMode(doc.lineItems, taxMode) ??
    selectDominantTaxRate(lineRates) ??
    null;

  if (taxMode !== "unknown") {
    const resolvedTotalRate =
      // Positive printed tax cannot establish a zero percent rate.
      (amountDerivedRate && normalizeKnownGstRate(amountDerivedRate) === 0 ? null : normalizeKnownGstRate(amountDerivedRate)) ??
      normalizeKnownGstRate(parseTaxRateField(fields.taxRate)) ??
      normalizeKnownGstRate(getDominantLineItemTaxRateForMode(doc.lineItems, taxMode)) ??
      normalizeKnownGstRate(selectDominantTaxRate(lineRates)) ??
      normalizeKnownGstRate(totalRate);
    if (resolvedTotalRate === null) {
      return doc;
    }
    changed = setDocumentTaxRateField(fields, "taxRate", resolvedTotalRate) || changed;

    if (taxMode === "split") {
      changed = setDocumentTaxRateField(fields, "cgstRate", resolvedTotalRate / 2) || changed;
      changed = setDocumentTaxRateField(fields, "sgstRate", resolvedTotalRate / 2) || changed;
      if (fields.igstRate) {
        delete fields.igstRate;
        changed = true;
      }
    } else {
      changed = setDocumentTaxRateField(fields, "igstRate", resolvedTotalRate) || changed;
      if (fields.cgstRate) {
        delete fields.cgstRate;
        changed = true;
      }
      if (fields.sgstRate) {
        delete fields.sgstRate;
        changed = true;
      }
    }

    return changed ? { ...doc, fields } : doc;
  }

  if (totalRate !== null && !fields.taxRate) {
    fields.taxRate = formatNumberForField(totalRate);
    changed = true;
  }

  const cgstRate = parseTaxRateField(fields.cgstRate) ?? getDominantLineItemSpecificTaxRate(doc.lineItems, "cgstRate");
  const sgstRate = parseTaxRateField(fields.sgstRate) ?? getDominantLineItemSpecificTaxRate(doc.lineItems, "sgstRate");
  const igstRate = parseTaxRateField(fields.igstRate) ?? getDominantLineItemSpecificTaxRate(doc.lineItems, "igstRate");

  if (cgstRate !== null && !fields.cgstRate) {
    fields.cgstRate = formatNumberForField(cgstRate);
    changed = true;
  }
  if (sgstRate !== null && !fields.sgstRate) {
    fields.sgstRate = formatNumberForField(sgstRate);
    changed = true;
  }
  if (igstRate !== null && !fields.igstRate) {
    fields.igstRate = formatNumberForField(igstRate);
    changed = true;
  }

  return changed ? { ...doc, fields } : doc;
}


function parseVisibleTaxRate(value: string) {
  const normalized = value.startsWith(".") ? `0${value}` : value;
  return normalizeTaxRateValue(Number(normalized));
}


function extractPurchaseOrderTaxRatesFromText(visibleText: string) {
  const rates: number[] = [];
  const ratePattern =
    /\b(?:I\s*\/\s*)?(?:CGST|SGST|IGST|GST)\b(?:[ \t]*(?:rate)?[ \t]*)?(?:[:/-][ \t]*)?(\d{1,2}(?:\.\d+)?|\.\d+)[ \t]*%?/gi;

  visibleText.split(/\r?\n/).forEach((line) => {
    for (const match of line.matchAll(ratePattern)) {
      const rate = parseVisibleTaxRate(match[1]);
      if (rate !== null) rates.push(rate);
    }
  });

  return rates;
}


function inferPurchaseOrderTaxRate(doc: CaseDoc, lineItems: CommercialLineItem[]) {
  if (!isPurchaseOrderDocType(doc.type)) return null;

  const lineRates = lineItems
    .map(getLineItemTaxRate)
    .filter((value): value is number => value !== null);
  const directRate = selectDominantTaxRate(lineRates);
  if (directRate !== null) return directRate;

  const visibleText = doc.md ?? "";
  const textRate = selectDominantTaxRate(extractPurchaseOrderTaxRatesFromText(visibleText));
  if (textRate === null || textRate === 0) return textRate;

  const hasCgst = /\bcgst\b/i.test(visibleText);
  const hasSgst = /\bsgst\b/i.test(visibleText);
  const hasIgst = /\bigst\b/i.test(visibleText);
  if (hasCgst && hasSgst && !hasIgst && textRate <= 14) {
    return normalizeTaxRateValue(textRate * 2);
  }

  return textRate;
}


function fillPurchaseOrderLineItemTaxRates(lineItems: CommercialLineItem[], taxRate: number | null) {
  if (taxRate === null) return lineItems;

  let changed = false;
  const formattedTaxRate = formatNumberForField(taxRate);
  const next = lineItems.map((item) => {
    const amount = parseLooseNumber(item.taxableAmount ?? item.lineTotal);
    if (amount === null || amount <= 0 || item.taxRate) return item;
    changed = true;
    return { ...item, taxRate: formattedTaxRate };
  });

  return changed ? next : lineItems;
}


function correctLineItemAmounts(
  lineItems: CommercialLineItem[] | undefined,
  fields: Partial<Record<FieldKey, string>>,
  markdown: string
) {
  if (!lineItems?.length) return lineItems;

  let changed = false;
  const documentTaxAmount = parseLooseNumber(fields.taxAmount);
  const documentTotalAmount = parseLooseNumber(fields.totalAmount);
  const subtotal = parseLooseNumber(fields.subtotal);
  const printedAmounts = lineItems.map(item => parseLooseNumber(item.taxableAmount));
  const printedSubtotalAgrees = subtotal !== null && printedAmounts.every(amount => amount !== null) &&
    Math.abs(printedAmounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0) - subtotal) <= 0.01 &&
    documentTotalAmount !== null && documentTaxAmount !== null &&
    Math.abs(subtotal + documentTaxAmount - documentTotalAmount) <= 0.01;
  const corrected = lineItems.map((item) => {
    const quantity = parseLooseNumber(item.quantity);
    const rate = parseLooseNumber(item.rate ?? item.netRate);
    if (quantity === null || rate === null || quantity <= 0 || rate < 0) return item;

    const expected = quantity * rate;
    const next = { ...item };
    const lineTotal = parseLooseNumber(item.lineTotal);
    const taxableAmount = parseLooseNumber(item.taxableAmount);

    const evidence = lineItems.length === 1 ? markdown : item.rawText || "";
    const perTonne = /(?:\bp\s*\/\s*|\bper\s+|\/\s*)(?:m\.?t\.?|t|tonnes?|tons?)\b/i.test(evidence);
    if (/^(?:kg|kgs|kilograms?)\.?$/i.test((item.unit || "").trim()) && perTonne &&
        taxableAmount !== null && taxableAmount > 0 && Math.abs(expected / 1000 - taxableAmount) <= 0.01 &&
        (!item.netRate || parseLooseNumber(item.netRate) === rate)) {
      const perKg = String(Number((rate / 1000).toFixed(8)));
      changed = true;
      return { ...item, rate: perKg, ...(item.netRate ? { netRate: perKg } : {}) };
    }
    if (printedSubtotalAgrees) return item;

    if (lineTotal !== null && isClearMagnitudeError(lineTotal, expected)) {
      next.lineTotal = formatNumberForField(expected);
      changed = true;
    }
    if (taxableAmount !== null && isClearMagnitudeError(taxableAmount, expected)) {
      next.taxableAmount = formatNumberForField(expected);
      changed = true;
    }

    const correctedTaxableAmount = parseLooseNumber(next.taxableAmount);
    if (
      lineItems.length === 1 &&
      lineTotal !== null &&
      correctedTaxableAmount !== null &&
      documentTaxAmount !== null &&
      documentTotalAmount !== null &&
      numbersClose(lineTotal, documentTotalAmount, 0.5) &&
      numbersClose(correctedTaxableAmount + documentTaxAmount, documentTotalAmount, 0.5)
    ) {
      next.lineTotal = formatNumberForField(correctedTaxableAmount);
      changed = true;
    }

    return next;
  });

  return changed ? corrected : lineItems;
}


function getDocumentTaxRateFromFields(fields: Partial<Record<FieldKey, string>>) {
  const explicitRate =
    parseTaxRateField(fields.taxRate) ??
    parseTaxRateField(fields.igstRate) ??
    (() => {
      const cgstRate = parseTaxRateField(fields.cgstRate);
      const sgstRate = parseTaxRateField(fields.sgstRate);
      return cgstRate !== null && sgstRate !== null ? normalizeTaxRateValue(cgstRate + sgstRate) : null;
    })();

  return normalizeKnownGstRate(explicitRate);
}


function correctInvoiceTotalMisreadAsTaxableValue(doc: CaseDoc) {
  if (!isInvoiceDocType(doc.type)) return doc;

  const fields = { ...doc.fields };
  const subtotal = parseLooseNumber(fields.subtotal);
  const totalAmount = parseLooseNumber(fields.totalAmount);
  const taxAmount = parseLooseNumber(fields.taxAmount);
  if (subtotal !== null || totalAmount === null || totalAmount <= 0 || taxAmount === null || taxAmount <= 0) {
    return doc;
  }

  const fieldRate = getDocumentTaxRateFromFields(fields);
  const amountDerivedRate = normalizeKnownGstRate((taxAmount / totalAmount) * 100);
  const taxRate = fieldRate ?? amountDerivedRate;
  if (taxRate === null) return doc;

  const expectedTax = totalAmount * (taxRate / 100);
  if (!numbersClose(taxAmount, expectedTax, Math.max(1, taxAmount * 0.002))) {
    return doc;
  }

  fields.subtotal = formatNumberForField(totalAmount);
  fields.totalAmount = formatNumberForField(totalAmount + taxAmount);
  return { ...doc, fields };
}


function correctCommercialTotals(doc: CaseDoc) {
  doc = correctInvoiceTotalMisreadAsTaxableValue(doc);
  if (!COMMERCIAL_TOTAL_DOC_TYPES.has(doc.type) || !doc.lineItems?.length) return doc;

  const originalItems = doc.lineItems;
  const recovered = doc.type === "Tax Invoice" ? recoverPrintedTonneLine(originalItems, doc.fields, doc.md ?? "") : null;
  if (recovered) {
    doc = { ...doc, fields: { ...doc.fields, subtotal: recovered.taxableAmount,
      ...(doc.fields.totalTaxableAmount ? { totalTaxableAmount: recovered.taxableAmount } : {}) } };
  }
  const sourceItems = recovered ? [recovered] : originalItems;
  let lineItems = correctLineItemAmounts(sourceItems, doc.fields, doc.md ?? "") ?? sourceItems;
  const lineSum = lineItems
    ?.map((item) => parseLooseNumber(item.taxableAmount ?? item.lineTotal))
    .filter((value): value is number => value !== null && value >= 0)
    .reduce((total, value) => total + value, 0);
  if (!lineSum || lineSum <= 0) {
    return lineItems === doc.lineItems ? doc : { ...doc, lineItems };
  }

  const fields = { ...doc.fields };
  let subtotal = parseLooseNumber(fields.subtotal);
  let totalAmount = parseLooseNumber(fields.totalAmount);
  let taxAmount = parseLooseNumber(fields.taxAmount);
  let changed = lineItems !== doc.lineItems;

  if (isPurchaseOrderDocType(doc.type)) {
    const purchaseOrderTaxRate = inferPurchaseOrderTaxRate(doc, lineItems);
    const lineItemsWithTaxRates = fillPurchaseOrderLineItemTaxRates(lineItems, purchaseOrderTaxRate);
    if (lineItemsWithTaxRates !== lineItems) {
      lineItems = lineItemsWithTaxRates;
      changed = true;
    }

    if (subtotal === null) {
      subtotal = lineSum;
      fields.subtotal = formatNumberForField(lineSum);
      changed = true;
    }

    if (taxAmount === null && subtotal !== null && totalAmount !== null && totalAmount >= subtotal) {
      taxAmount = Math.max(0, totalAmount - subtotal);
      fields.taxAmount = formatNumberForField(taxAmount);
      changed = true;
    }

    if (taxAmount === null && subtotal !== null && purchaseOrderTaxRate !== null) {
      taxAmount = subtotal * (purchaseOrderTaxRate / 100);
      fields.taxAmount = formatNumberForField(taxAmount);
      changed = true;
    }

    if (totalAmount === null && subtotal !== null && taxAmount !== null) {
      totalAmount = subtotal + taxAmount;
      fields.totalAmount = formatNumberForField(totalAmount);
      changed = true;
    }
  }

  if (subtotal !== null && isClearMagnitudeError(subtotal, lineSum)) {
    fields.subtotal = formatNumberForField(lineSum);
    changed = true;
  }

  const expectedTotal = taxAmount !== null ? lineSum + taxAmount : lineSum;
  if (totalAmount !== null && isClearMagnitudeError(totalAmount, expectedTotal)) {
    fields.totalAmount = formatNumberForField(expectedTotal);
    changed = true;
  }

  return changed ? { ...doc, fields, lineItems } : doc;
}


export function enrichCommercialAmounts(documents: CaseDoc[]) {
  return enrichDocumentsWithPacketGstTaxContext(
    documents.map((doc) => enrichDocumentTaxRateFields(correctCommercialTotals(doc)))
  );
}


export function applyConsigneeBuyerGuardToDocuments(documents: CaseDoc[]) {
  return documents.map((doc) => {
    const fields = applyConsigneeBuyerGuard(doc.fields, doc.md ?? "");
    return areFieldRecordsEqual(doc.fields, fields) ? doc : { ...doc, fields };
  });
}
