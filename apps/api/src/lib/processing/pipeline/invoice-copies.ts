import { omitIgnoredFields } from "@/lib/document-schema";
import { mergeRowsAcrossCopies, sanitizeLineItems } from "@/lib/line-items";
import type { CaseDoc, CommercialLineItem, DocType, FieldKey } from "@/types/pipeline";
import { ALL_ALLOWED_FIELD_KEYS, FIELD_MAPPINGS } from "./constants";
import { normalizeFieldValue, normalizePacketValue } from "./eway-and-fastag";
import { getAllowedFieldKeysForDocType, isInvoiceDocType, shouldAcceptMappedAlias } from "./prompts-and-guards";
import { formatNumberForField, numbersClose, parseLooseNumber } from "./shared-helpers";


export function mapFields(fields: Record<string, unknown>, docType?: DocType): Partial<Record<FieldKey, string>> {
  const result: Partial<Record<FieldKey, string>> = {};
  const allowedFieldKeys = docType ? getAllowedFieldKeysForDocType(docType) : ALL_ALLOWED_FIELD_KEYS;

  allowedFieldKeys.forEach((fieldKey) => {
    const aliases = FIELD_MAPPINGS[fieldKey] ?? [];
    for (const alias of aliases) {
      const value = fields[alias];
      const normalizedValue = normalizeFieldValue(value);
      if (normalizedValue && shouldAcceptMappedAlias(fieldKey, alias, normalizedValue)) {
        result[fieldKey] = normalizedValue;
        break;
      }
    }
  });

  if (!result.subtotal && result.totalTaxableAmount) {
    result.subtotal = result.totalTaxableAmount;
  }
  if (docType === "E-Way Bill" && !result.totalTaxableAmount && result.subtotal) {
    result.totalTaxableAmount = result.subtotal;
  }

  return omitIgnoredFields(result) as Partial<Record<FieldKey, string>>;
}


function mergeFieldRecords(
  primary: Partial<Record<FieldKey, string>>,
  fallback: Partial<Record<FieldKey, string>>
) {
  return {
    ...fallback,
    ...Object.fromEntries(
      Object.entries(primary).filter(([, value]) => value !== undefined && value !== null && String(value).trim())
    ),
  } as Partial<Record<FieldKey, string>>;
}


export function mergeExtractedDocs(primary: CaseDoc, fallback: CaseDoc): CaseDoc {
  return {
    ...primary,
    fields: mergeFieldRecords(primary.fields, fallback.fields),
    lineItems: primary.lineItems?.length ? primary.lineItems : fallback.lineItems,
    md: primary.md?.trim() ? primary.md : fallback.md,
  };
}


const INVOICE_COPY_LABEL_PATTERN =
  /\b(?:(?:original|duplicate|triplicate|quadruplicate)(?:\s+(?:for|to))?(?:\s+(?:recipient|buyer|customer|transporter|supplier|seller))?|(?:buyer|seller|supplier|recipient|customer|transporter|office|extra)\s+copy|copy\s+(?:for|to)?\s*(?:buyer|seller|supplier|recipient|customer|transporter))\b/i;

const INVOICE_COPY_TOKEN_PATTERN =
  /\b(?:original|duplicate|triplicate|quadruplicate|copy|customer|buyer|seller|supplier|recipient|transporter|office|extra|for|to)\b/g;

const INVOICE_COPY_MIN_COMMON_TOKENS = 25;

const INVOICE_COPY_SIMILARITY_THRESHOLD = 0.82;

const INVOICE_COPY_LINE_OVERLAP_THRESHOLD = 0.6;

const INVOICE_AMOUNT_IDENTITY_FIELDS: FieldKey[] = ["totalAmount", "subtotal", "taxAmount"];

const INVOICE_LINE_ITEM_KEYS: Array<keyof CommercialLineItem> = [
  "lineNumber",
  "itemCode",
  "description",
  "hsnSac",
  "quantity",
  "unit",
  "rate",
  "discountPercent",
  "netRate",
  "taxableAmount",
  "cgstRate",
  "cgstAmount",
  "sgstRate",
  "sgstAmount",
  "igstRate",
  "igstAmount",
  "taxRate",
  "taxAmount",
  "lineTotal",
  "referencePoLineNumber",
  "rawText",
  "sourcePage",
];


function getInvoiceCopyText(doc: CaseDoc) {
  return [doc.title, doc.sourceFileName, doc.sourceHint, doc.md].filter(Boolean).join("\n");
}


function hasInvoiceCopyLabel(doc: CaseDoc) {
  return INVOICE_COPY_LABEL_PATTERN.test(getInvoiceCopyText(doc));
}


function getInvoiceCopyRank(doc: CaseDoc) {
  const text = getInvoiceCopyText(doc);
  if (/\b(?:original(?:\s+(?:for|to))?\s*(?:recipient|buyer|customer)?|recipient\s+copy|buyer\s+copy|customer\s+copy)\b/i.test(text)) {
    return 0;
  }
  if (/\b(?:duplicate(?:\s+(?:for|to))?\s*(?:transporter|buyer|customer)?|transporter\s+copy)\b/i.test(text)) {
    return 1;
  }
  if (/\b(?:triplicate(?:\s+(?:for|to))?\s*(?:supplier|seller)?|supplier\s+copy|seller\s+copy)\b/i.test(text)) {
    return 2;
  }
  if (/\b(?:quadruplicate|office\s+copy|extra\s+copy)\b/i.test(text)) {
    return 3;
  }
  return 4;
}


function normalizeInvoiceCopyTokens(value: string) {
  return new Set(
    value
      .toLowerCase()
      .replace(INVOICE_COPY_TOKEN_PATTERN, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((token) => token.length > 1)
  );
}


function compareTokenSets(left: Set<string>, right: Set<string>) {
  if (!left.size || !right.size) return { score: 0, common: 0 };

  let common = 0;
  for (const token of left) {
    if (right.has(token)) common += 1;
  }

  const union = left.size + right.size - common;
  return { score: union > 0 ? common / union : 0, common };
}


function compareInvoiceCopyText(left: CaseDoc, right: CaseDoc) {
  return compareTokenSets(
    normalizeInvoiceCopyTokens(getInvoiceCopyText(left)),
    normalizeInvoiceCopyTokens(getInvoiceCopyText(right))
  );
}


function normalizeInvoiceIdentity(value?: string) {
  const normalized = normalizePacketValue(value, "invoiceNumber")?.toLowerCase().replace(/\s+/g, "");
  if (!normalized) return null;

  const compact = normalized.replace(/[^a-z0-9]/g, "");
  if (compact.length < 3 || !/\d/.test(compact)) return null;
  return compact;
}


function normalizeGstinIdentity(value?: string) {
  const normalized = normalizePacketValue(value)?.replace(/[^A-Z0-9]/gi, "").toUpperCase();
  return normalized && normalized.length >= 10 ? normalized : null;
}


function hasMatchingInvoiceGstin(left: CaseDoc, right: CaseDoc) {
  const leftSupplier = normalizeGstinIdentity(left.fields.supplierGstin);
  const rightSupplier = normalizeGstinIdentity(right.fields.supplierGstin);
  const leftBuyer = normalizeGstinIdentity(left.fields.buyerGstin);
  const rightBuyer = normalizeGstinIdentity(right.fields.buyerGstin);

  return Boolean(
    (leftSupplier && rightSupplier && leftSupplier === rightSupplier) ||
      (leftBuyer && rightBuyer && leftBuyer === rightBuyer)
  );
}


function hasMatchingInvoiceAmount(left: CaseDoc, right: CaseDoc) {
  return INVOICE_AMOUNT_IDENTITY_FIELDS.some((field) => {
    const leftAmount = parseLooseNumber(left.fields[field]);
    const rightAmount = parseLooseNumber(right.fields[field]);
    if (leftAmount === null || rightAmount === null || leftAmount <= 0 || rightAmount <= 0) return false;
    return numbersClose(leftAmount, rightAmount, Math.max(1, Math.abs(leftAmount) * 0.002));
  });
}


function normalizeInvoiceLineText(value: unknown) {
  if (value === undefined || value === null) return null;
  const text = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return text || null;
}


function normalizeInvoiceLineAmount(value: unknown) {
  const parsed = parseLooseNumber(typeof value === "string" || typeof value === "number" ? value : undefined);
  return parsed === null ? normalizeInvoiceLineText(value) : formatNumberForField(parsed);
}


function buildInvoiceLineCopySignature(item: CommercialLineItem) {
  const productParts = [
    normalizeInvoiceLineText(item.itemCode),
    normalizeInvoiceLineText(item.hsnSac),
    normalizeInvoiceLineText(item.description),
  ].filter(Boolean);
  const commercialParts = [
    normalizeInvoiceLineAmount(item.quantity),
    normalizeInvoiceLineText(item.unit),
    normalizeInvoiceLineAmount(item.rate),
    normalizeInvoiceLineAmount(item.taxableAmount ?? item.lineTotal),
  ].filter(Boolean);

  if (!productParts.length || !commercialParts.length) return null;
  return [...productParts, ...commercialParts].join("|");
}


function compareInvoiceLineItems(left: CaseDoc, right: CaseDoc) {
  const leftSignatures = new Set(
    sanitizeLineItems(left.lineItems ?? [])
      .map(buildInvoiceLineCopySignature)
      .filter((signature): signature is string => Boolean(signature))
  );
  const rightSignatures = new Set(
    sanitizeLineItems(right.lineItems ?? [])
      .map(buildInvoiceLineCopySignature)
      .filter((signature): signature is string => Boolean(signature))
  );

  return compareTokenSets(leftSignatures, rightSignatures);
}


function mergeInvoiceLineItem(primary: CommercialLineItem, fallback: CommercialLineItem) {
  const next = { ...primary };

  for (const key of INVOICE_LINE_ITEM_KEYS) {
    if ((next[key] === undefined || next[key] === null || String(next[key]).trim() === "") && fallback[key] !== undefined) {
      next[key] = fallback[key] as never;
    }
  }

  return next;
}


// The numbers of a line (quantity and amount, plus rate when both copies show one).
// Two copies of the same invoice can word an item differently ("MS Scrap" vs
// "M.S. Scrap & Sponge Iron") but they print the same numbers.
function buildInvoiceLineNumbersKey(item: CommercialLineItem) {
  const quantity = parseLooseNumber(typeof item.quantity === "string" || typeof item.quantity === "number" ? item.quantity : undefined);
  const amount = parseLooseNumber(
    typeof (item.taxableAmount ?? item.lineTotal) === "string" || typeof (item.taxableAmount ?? item.lineTotal) === "number"
      ? (item.taxableAmount ?? item.lineTotal) as string | number
      : undefined
  );
  if (quantity === null || amount === null || quantity <= 0 || amount <= 0) return null;
  const rate = parseLooseNumber(typeof item.rate === "string" || typeof item.rate === "number" ? item.rate : undefined);
  return { quantity, amount, rate };
}


function haveSameInvoiceLineNumbers(left: CommercialLineItem, right: CommercialLineItem) {
  const a = buildInvoiceLineNumbersKey(left);
  const b = buildInvoiceLineNumbersKey(right);
  if (!a || !b) return false;
  if (!numbersClose(a.quantity, b.quantity, Math.max(0.001, a.quantity * 0.0005))) return false;
  if (!numbersClose(a.amount, b.amount, Math.max(1, a.amount * 0.002))) return false;
  if (a.rate !== null && b.rate !== null && !numbersClose(a.rate, b.rate, Math.max(0.01, a.rate * 0.002))) return false;
  return true;
}


function mergeInvoiceCopyLineItems(primary: CommercialLineItem[] | undefined, fallback: CommercialLineItem[] | undefined) {
  return mergeRowsAcrossCopies(sanitizeLineItems(primary ?? []), sanitizeLineItems(fallback ?? []), [
    (left, right) => {
      const signature = buildInvoiceLineCopySignature(left);
      return Boolean(signature && signature === buildInvoiceLineCopySignature(right));
    },
    haveSameInvoiceLineNumbers,
  ], mergeInvoiceLineItem);
}


function getInvoiceDocCompletenessScore(doc: CaseDoc) {
  const fields = countMeaningfulFields(doc.fields);
  const lineItems = sanitizeLineItems(doc.lineItems ?? []).length;
  const amountFields = INVOICE_AMOUNT_IDENTITY_FIELDS.filter((field) => doc.fields[field]).length;
  const textScore = Math.min(6, Math.floor((doc.md?.trim().length ?? 0) / 500));
  return fields * 4 + lineItems * 10 + amountFields * 3 + textScore;
}


function shouldPreferInvoiceCopyCandidate(candidate: CaseDoc, current: CaseDoc) {
  const candidateScore = getInvoiceDocCompletenessScore(candidate);
  const currentScore = getInvoiceDocCompletenessScore(current);
  if (Math.abs(candidateScore - currentScore) >= 12) return candidateScore > currentScore;

  const candidateRank = getInvoiceCopyRank(candidate);
  const currentRank = getInvoiceCopyRank(current);
  if (candidateRank !== currentRank) return candidateRank < currentRank;

  return candidateScore > currentScore;
}


function areDuplicateInvoiceCopies(left: CaseDoc, right: CaseDoc) {
  const leftInvoice = normalizeInvoiceIdentity(left.fields.invoiceNumber);
  const rightInvoice = normalizeInvoiceIdentity(right.fields.invoiceNumber);
  if (leftInvoice && rightInvoice && leftInvoice !== rightInvoice) {
    return false;
  }
  const invoiceMatches = Boolean(leftInvoice && rightInvoice && leftInvoice === rightInvoice);
  const amountMatches = hasMatchingInvoiceAmount(left, right);
  const gstinMatches = hasMatchingInvoiceGstin(left, right);
  const textMatch = compareInvoiceCopyText(left, right);
  const lineMatch = compareInvoiceLineItems(left, right);
  const strongTextMatch =
    textMatch.common >= INVOICE_COPY_MIN_COMMON_TOKENS && textMatch.score >= INVOICE_COPY_SIMILARITY_THRESHOLD;
  const lineItemsOverlap =
    lineMatch.common > 0 && lineMatch.score >= INVOICE_COPY_LINE_OVERLAP_THRESHOLD;
  const copyEvidence = hasInvoiceCopyLabel(left) || hasInvoiceCopyLabel(right) || strongTextMatch || lineItemsOverlap;

  if (invoiceMatches) {
    return copyEvidence && (amountMatches || gstinMatches || strongTextMatch || lineItemsOverlap);
  }

  return copyEvidence && amountMatches && gstinMatches && (strongTextMatch || lineItemsOverlap);
}


function mergeInvoiceCopyDocuments(primary: CaseDoc, fallback: CaseDoc) {
  const merged = mergeExtractedDocs(primary, fallback);
  return {
    ...merged,
    fields: mergeFieldRecords(primary.fields, fallback.fields),
    lineItems: mergeInvoiceCopyLineItems(primary.lineItems, fallback.lineItems),
    md: primary.md?.trim() ? primary.md : fallback.md,
  };
}


export function collapseDuplicateInvoiceCopies(documents: CaseDoc[]) {
  const result: CaseDoc[] = [];

  for (const document of documents) {
    if (!isInvoiceDocType(document.type)) {
      result.push(document);
      continue;
    }

    const existingIndex = result.findIndex(
      (candidate) => isInvoiceDocType(candidate.type) && areDuplicateInvoiceCopies(candidate, document)
    );

    if (existingIndex === -1) {
      result.push(document);
      continue;
    }

    const existing = result[existingIndex];
    result[existingIndex] = shouldPreferInvoiceCopyCandidate(document, existing)
      ? mergeInvoiceCopyDocuments(document, existing)
      : mergeInvoiceCopyDocuments(existing, document);
  }

  return result;
}


function countMeaningfulFields(fields: Partial<Record<FieldKey, string>>) {
  return Object.values(fields).filter((value) => value !== undefined && value !== null && String(value).trim()).length;
}


function hasVisibleCommercialItemTable(doc: CaseDoc) {
  const visibleText = String(doc.md ?? "").toLowerCase();
  if (!visibleText) return false;
  const hasItemHeading = /\b(description|particulars?|item\s+description|invoice\s+items?)\b/.test(visibleText);
  const hasQuantityHeading = /\b(qty|quantity)\b/.test(visibleText);
  const hasCommercialHeading = /\b(hsn|sac|rate|taxable|amount|value)\b/.test(visibleText);
  return hasItemHeading && hasQuantityHeading && hasCommercialHeading;
}


function hasPositiveInvoiceValue(doc: CaseDoc) {
  return ["totalTaxableAmount", "subtotal", "totalAmount"].some((key) => {
    const value = parseLooseNumber(doc.fields?.[key as FieldKey]);
    return value !== null && value > 0;
  });
}


export function hasIncompleteVisibleInvoiceLines(doc: CaseDoc) {
  return (
    (doc.type === "Tax Invoice" || doc.type === "Invoice") &&
    !doc.lineItems?.length &&
    hasPositiveInvoiceValue(doc) &&
    hasVisibleCommercialItemTable(doc)
  );
}


export function isWeakExtraction(doc: CaseDoc) {
  const fields = doc.fields ?? {};
  const meaningfulFieldCount = countMeaningfulFields(fields);
  const hasLineItems = Boolean(doc.lineItems?.length);
  const hasAnyField = (...keys: FieldKey[]) =>
    keys.some((key) => Boolean(fields[key]?.trim()));

  switch (doc.type) {
    case "Purchase Order":
    case "Amended Purchase Order":
      return !hasAnyField("poNumber", "totalAmount", "itemDescription", "itemQuantity") && !hasLineItems;
    case "PAN Card":
      return !fields.panNumber && !fields.holderName;
    case "Driving Licence":
      return !fields.licenseNumber && !fields.driverName;
    case "Vehicle Registration Certificate":
      return !fields.registrationNumber && !fields.vehicleNumber && !fields.ownerName;
    case "FASTag Toll Proof":
      return !fields.vehicleNumber && !fields.fastagReference && !fields.tollTransactionSummary;
    case "E-Way Bill":
      return !fields.eWayBillNumber && !fields.vehicleNumber;
    case "Tax Invoice":
    case "Invoice":
      return (
        hasIncompleteVisibleInvoiceLines(doc) ||
        (!hasAnyField("invoiceNumber", "totalAmount", "itemDescription", "itemQuantity") && !hasLineItems)
      );
    case "Receipt":
      return !hasAnyField("receiptNumber", "referenceInvoiceNumber", "paidAmount", "transactionDate");
    case "Delivery Challan":
    case "Delivery Note":
      return !hasAnyField("deliveryNoteNumber", "referencePoNumber", "itemDescription", "itemQuantity", "vehicleNumber") && !hasLineItems;
    case "Weighment Slip":
      return !fields.netWeight && !fields.grossWeight && !fields.vehicleNumber;
    case "Lorry Receipt":
      return !hasAnyField("lorryReceiptNumber", "vehicleNumber", "netWeight", "routeFrom", "routeTo");
    case "Material Test Certificate":
      return !hasAnyField("certificateNumber", "batchNumber", "heatNumber", "itemQuantity", "grossWeight", "netWeight");
    case "Transport Permit":
      return !hasAnyField("permitNumber", "permitType", "vehicleNumber", "validityDate");
    case "Bank Statement":
      return !hasAnyField("bankName", "accountNumber", "transactionDate", "transactionReference", "statementAmount");
    case "Map Printout":
      return !hasAnyField("routeFrom", "routeTo", "mapLocation");
    case "Payment Screenshot":
      return !hasAnyField("transactionDate", "transactionReference", "paidAmount", "statementAmount");
    default:
      return doc.type !== "Unknown" && meaningfulFieldCount === 0;
  }
}


export function needsImageFallbackForTextExtraction(doc: CaseDoc) {
  if (isWeakExtraction(doc)) return true;

  const fields = doc.fields ?? {};
  const hasLineItems = Boolean(doc.lineItems?.length);
  const hasAnyField = (...keys: FieldKey[]) =>
    keys.some((key) => Boolean(fields[key]?.trim()));

  switch (doc.type) {
    case "Purchase Order":
    case "Amended Purchase Order":
      return !fields.poNumber || (!hasLineItems && !fields.itemDescription);
    case "Tax Invoice":
    case "Invoice":
      return !fields.invoiceNumber || (!hasLineItems && !fields.itemDescription);
    case "Receipt":
      return !hasAnyField("receiptNumber", "paidAmount");
    case "Delivery Challan":
    case "Delivery Note":
      return !fields.deliveryNoteNumber || (!hasLineItems && !fields.itemQuantity);
    case "E-Way Bill":
      return !fields.eWayBillNumber || !fields.vehicleNumber;
    case "Weighment Slip":
      return !fields.vehicleNumber || !hasAnyField("grossWeight", "tareWeight", "netWeight");
    case "Lorry Receipt":
      return !fields.lorryReceiptNumber || !fields.vehicleNumber;
    case "Material Test Certificate":
      return !fields.certificateNumber || !hasAnyField("batchNumber", "heatNumber");
    case "Transport Permit":
      return !fields.permitNumber || !fields.vehicleNumber;
    case "Bank Statement":
      return !hasAnyField("accountNumber", "transactionDate", "transactionReference", "statementAmount");
    case "Payment Screenshot":
      return !hasAnyField("transactionDate", "transactionReference", "paidAmount", "statementAmount");
    default:
      return false;
  }
}
