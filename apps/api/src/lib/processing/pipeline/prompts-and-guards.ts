import { getFieldKeysForDocType } from "@/lib/document-schema";
import { isCommercialDocType } from "@/lib/line-items";
import type { DocType, FieldKey } from "@/types/pipeline";
import { ALL_ALLOWED_FIELD_KEYS, CONSIGNEE_CONTEXT_PATTERN, CONSIGNEE_GSTIN_ALIASES, CONSIGNEE_NAME_ALIASES, DIRECT_BUYER_CONTEXT_PATTERN, INDENT_LABEL_PATTERN, INTERNAL_CONSIGNEE_GSTINS, INTERNAL_PO_REFERENCE_PATTERN, PHOTO_VEHICLE_NUMBER_NOT_VISIBLE_COPY, PO_NUMBER_FIELD_KEYS, PURCHASE_ORDER_LABEL_PATTERN, STORE_EVIDENCE_DOC_TYPES } from "./constants";


export function formatDocType(docType: DocType) {
  return docType === "Unknown" ? "Document" : docType;
}


export function getAllowedFieldKeysForDocType(docType: DocType) {
  const docTypeFieldKeys = getFieldKeysForDocType(docType);
  return docTypeFieldKeys.length > 0 ? docTypeFieldKeys : ALL_ALLOWED_FIELD_KEYS;
}


export function getLineItemExtractionInstruction(docType: DocType) {
  if (!isCommercialDocType(docType)) {
    return "";
  }

  return (
    "Also extract every commercial table row into a top-level lineItems array. " +
    "Each line item may contain lineNumber, itemCode, description, hsnSac, quantity, unit, rate, discountPercent, netRate, taxableAmount, cgstRate, cgstAmount, sgstRate, sgstAmount, igstRate, igstAmount, taxRate, taxAmount, lineTotal, referencePoLineNumber, rawText, and sourcePage. " +
    "When the prompt text or rendered images contain multiple pages, set sourcePage to the visible page number where the row appears. " +
    "When the item description cell contains a generic item name plus a product/model/specification code, split it: put the generic item name in description and put the remaining product/model/specification text in itemCode. For example, extract \"Guide Roller 5374 ERG150\" as description \"Guide Roller\" and itemCode \"5374 ERG150\". " +
    "Preserve one entry per visible PO, invoice, delivery challan/note, or e-way bill goods row; do not merge different rows or sum unlike units. Use rawText for the original row text when OCR is uncertain. " +
    "Do not extract HSN/SAC-wise tax summary rows as lineItems. Rows that only contain HSN/SAC, taxable value, and tax amount are summary rows, not product/service lines. " +
    "When invoice GST rates appear only in an HSN/SAC tax summary, map the visible CGST, SGST, IGST, or GST rates from that summary onto the matching product/service lineItems by HSN/SAC and taxable amount. " +
    "For invoice rows, taxableAmount is the row amount before GST; when the row shows only quantity, rate, and amount, use that amount as taxableAmount and lineTotal. Do not treat packing, freight, P&F, or other charge percentages as GST rates unless the row or tax summary explicitly labels CGST, SGST, IGST, GST, or tax. " +
    "Only set taxableAmount or lineTotal when a monetary amount/value column is visible. Do not use quantity totals such as TOTAL 1.000 as monetary amounts, and omit amount fields instead of writing 0 when the document does not show an amount. " +
    "For product/service rows, keep item name only in description, keep product/model/specification identifiers in itemCode, and keep HSN/SAC only in hsnSac. Never copy HSN/SAC codes, GST labels, quantities, units, rates, tax rates, taxable amounts, tax amounts, or totals into description or itemCode. "
  );
}


export function getDocumentSpecificExtractionInstruction(docType: DocType) {
  switch (docType) {
    case "Purchase Order":
    case "Amended Purchase Order":
      return (
        "For Purchase Order documents, poNumber must be the value explicitly labelled PO No, P.O. No, Purchase Order No, or Order No. " +
        "Never use Indent No, Indent Number, Indent Form, requisition number, or internal indent reference as poNumber; omit poNumber if only an indent number is visible. " +
        "Extract Order Date, PO Date, P.O. Date, or Purchase Order Date as documentDate. Prefer Order Date over Party Ref Date, delivery date, or validity date. " +
        "Capture PO commercial terms from header, footer, remarks, notes, special instructions, and Terms & Conditions sections. " +
        "Extract paymentTerms, deliveryTerms, freightTerms, packingForwardingTerms, priceBasis, taxTerms, inspectionTerms, and warrantyTerms when visible. " +
        "Also fill termsAndConditions with a compact semicolon-separated summary of all visible PO clauses, preserving the original commercial meaning. Do not invent missing terms. "
      );
    case "Tax Invoice":
    case "Invoice":
      return (
        "For invoice documents, extract the supplier invoice date as documentDate. It may be labelled Invoice Date, Date of Invoice, Date, or Dated beside the Invoice No.; return it as YYYY-MM-DD. Do not substitute Ack Date, dispatch date, LR date, e-Way Bill generated date, digitally signed timestamp, or a footer/print date. " +
        "For invoice documents, referencePoNumber must be a value explicitly labelled PO No, P.O. No, Purchase Order No, Buyer PO, or Order No. " +
        "If the same order block contains an internal PO number shaped like IF/25-26/PF25Y-04165 or RM/25-26/PR25Y-00001 and another buyer/document reference, use the internal PO-shaped value as referencePoNumber. " +
        "For invoice documents, eWayBillNumber must be the 12-digit E-Way Bill number only. Do not use transporter document numbers, online order tracking numbers, LR numbers, acknowledgement numbers, or receipt numbers as eWayBillNumber. Do not put a 12-digit E-Way Bill number into irnNumber; IRN is the long invoice reference hash. " +
        "Never use Indent No, Indent Number, Indent Form, requisition number, or internal indent reference as referencePoNumber. "
      );
    case "Delivery Challan":
    case "Delivery Note":
      return (
        "For Delivery Challan or Delivery Note documents, itemQuantity must be the actual goods/item quantity from a goods row. " +
        "Never set itemQuantity from Total Packages, No. of packages, boxes, cartons, bundles, bags, coils packed, packing count, or shipment count. " +
        "If only package count is visible and no actual goods quantity is shown, omit itemQuantity. "
      );
    case "E-Way Bill":
      return (
        "For E-Way Bill documents, vendorName is the From party name in Address Details after the first GSTIN, and buyerName is the To party name after the second GSTIN. " +
        "Do not use Dispatch From or Ship To address text as party names; those belong in dispatchFrom and shipTo. " +
        "Extract Generated Date as documentDate, Valid Upto/Valid Until as validityDate, Tot. Tax'ble Amt or Taxable Amount as totalTaxableAmount and subtotal, Total Inv. Amt as totalAmount, CGST+SGST+IGST+Cess amounts or total minus taxable amount as taxAmount, and derive taxRate from taxAmount/subtotal when the percentage is not printed. " +
        "Extract Transporter ID & Name into transporterName, Transporter Doc. No into lorryReceiptNumber, and the Part-B Vehicle/Trans number into vehicleNumber. " +
        "If Part-A shows Doc No, Document No, Invoice No, Tax Invoice No, or Delivery Challan No, extract that value as referenceInvoiceNumber unless it is the E-Way Bill No itself. "
      );
    case "Lorry Receipt":
      return (
        "For Lorry Receipt documents, prioritize lorryReceiptNumber, vehicleNumber, routeFrom, routeTo, transporterName, netWeight, and authorized signature presence. " +
        "Extract the receipt/consignment date as documentDate. Preserve the printed weight unit (for example KG, MT, or MTS) in netWeight; a declared weight in MTS must not be returned as a unitless number. " +
        "Lorry No is the vehicleNumber. G.C. Note, LR No, Consignment No, or Transporter Doc No is lorryReceiptNumber. " +
        "Do not return package, freight, weight, amount, total, to-pay, or to-be-billed rows as lineItems; keep logistics quantities and weights in fields only. " +
        "Read Indian vehicle numbers carefully from the image; distinguish letters from similar-looking digits, especially G/9, J/S, O/0, S/5, T/7, D/G, and C/G. "
      );
    case "PAN Card":
      return (
        "For PAN Card documents, prioritize panNumber, holderName, fatherName, and dateOfBirth. " +
        "PAN number is a 10-character Indian PAN like ABCDE1234F; do not leave it blank if visible. "
      );
    case "Driving Licence":
      return (
        "For Driving Licence documents, prioritize licenseNumber, driverName, dateOfBirth, validityDate, and mapLocation/address. " +
        "The licence number may be labelled DL No, Licence No, License No, or DL Number. "
      );
    case "Vehicle Registration Certificate":
      return (
        "For Vehicle Registration Certificate documents, prioritize registrationNumber, vehicleNumber, ownerName, chassisNumber, engineNumber, vehicleClass, fuelType, validityDate, and address. "
      );
    case "Weighment Slip":
      return (
        "For Weighment Slip documents, prioritize vehicleNumber/lorry number, grossWeight, tareWeight, netWeight, weighmentNumber, weighbridgeName, and authorized signature presence. " +
        "Extract the weighment date or date-time as documentDate. Preserve the printed unit (for example KG, MT, or MTS) in grossWeight, tareWeight, and netWeight. " +
        "Lorry No or Vehicle No on a weighment slip is the vehicleNumber, not lorryReceiptNumber. Do not use RST No, receipt number, ticket number, tare/gross/net weight, date, or charges as vehicleNumber. " +
        "Do not return weighment rows or weight tables as lineItems; keep gross, tare, and net weights in fields only. " +
        "Read Indian vehicle numbers carefully from the image; distinguish letters from similar-looking digits, especially G/9, L/1, O/0, S/5, T/7, D/G, and C/G. "
      );
    case "Photo Evidence":
      return (
        "For Photo Evidence documents, only return vehicleNumber when the full registration plate characters are clearly readable in the image itself. " +
        `Do not infer a vehicle number from the file name, surrounding documents, or a partial/blurred/cropped plate. If the plate is not clearly visible, omit vehicleNumber and set evidenceDescription to "${PHOTO_VEHICLE_NUMBER_NOT_VISIBLE_COPY}" `
      );
    default:
      return "";
  }
}


function isNonVisibleVehicleNumberValue(value?: string) {
  const compact = value?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? "";
  if (!compact) return true;

  return (
    compact === "na" ||
    compact === "notavailable" ||
    compact === "unknown" ||
    compact === "unclear" ||
    compact === "illegible" ||
    compact === "unreadable" ||
    compact.includes("notvisible") ||
    compact.includes("notclearlyvisible") ||
    compact.includes("notreadable") ||
    compact.includes("numbernotvisible") ||
    compact.includes("platenotvisible") ||
    compact.includes("blurred") ||
    compact.includes("obscured") ||
    compact.includes("cropped") ||
    compact.includes("partial")
  );
}


function isLikelyVisibleVehicleNumber(value?: string) {
  if (!value || isNonVisibleVehicleNumberValue(value)) return false;
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return compact.length >= 7 && compact.length <= 12 && /[A-Z]/.test(compact) && /\d/.test(compact);
}


export function applyPhotoEvidenceVehicleVisibilityCopy(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType
) {
  if (docType !== "Photo Evidence") return fields;

  const next = { ...fields };
  if (isLikelyVisibleVehicleNumber(next.vehicleNumber)) return next;

  delete next.vehicleNumber;
  const description = next.evidenceDescription?.trim();
  if (!description) {
    next.evidenceDescription = PHOTO_VEHICLE_NUMBER_NOT_VISIBLE_COPY;
    return next;
  }

  const compactDescription = description.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!compactDescription.includes("vehiclenumber") || !compactDescription.includes("visible")) {
    next.evidenceDescription = `${description} ${PHOTO_VEHICLE_NUMBER_NOT_VISIBLE_COPY}`;
  }

  return next;
}


function normalizeIdentifierForContext(value?: string) {
  return value?.toUpperCase().replace(/[^A-Z0-9]/g, "") ?? "";
}


function getValueContexts(visibleText: string, value: string) {
  const candidate = normalizeIdentifierForContext(value);
  if (!candidate) return [];

  const lines = visibleText
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const contexts = new Set<string>();

  lines.forEach((line, index) => {
    if (normalizeIdentifierForContext(line).includes(candidate)) {
      contexts.add(line);
      if (index > 0) contexts.add(`${lines[index - 1]} ${line}`);
      if (index < lines.length - 1) contexts.add(`${line} ${lines[index + 1]}`);
    }
  });

  return [...contexts];
}


function normalizeCompanySignal(value: string) {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      if (["kaliko", "xarika", "xarixa"].includes(token)) return "kalika";
      return token;
    })
    .join(" ");
}


function isInternalConsigneeName(value?: string) {
  return Boolean(value && normalizeCompanySignal(value).split(/\s+/).includes("kalika"));
}


function normalizeGstinSignal(value?: string) {
  return value?.toUpperCase().replace(/[^A-Z0-9]/g, "") ?? "";
}


function isInternalConsigneeGstin(value?: string) {
  const normalized = normalizeGstinSignal(value);
  return Boolean(normalized && INTERNAL_CONSIGNEE_GSTINS.has(normalized));
}


export function shouldAcceptMappedAlias(fieldKey: FieldKey, alias: string, value: string) {
  if (fieldKey === "buyerName" && CONSIGNEE_NAME_ALIASES.has(alias)) {
    return isInternalConsigneeName(value);
  }

  if (fieldKey === "buyerGstin" && CONSIGNEE_GSTIN_ALIASES.has(alias)) {
    return isInternalConsigneeGstin(value);
  }

  return true;
}


function isConsigneeOnlyContext(visibleText: string, value: string) {
  const contexts = getValueContexts(visibleText, value);
  if (!contexts.length) return false;

  return contexts.some((context) => {
    if (!CONSIGNEE_CONTEXT_PATTERN.test(context)) return false;
    return !DIRECT_BUYER_CONTEXT_PATTERN.test(context);
  });
}


export function applyConsigneeBuyerGuard(
  fields: Partial<Record<FieldKey, string>>,
  visibleText: string
) {
  if (!visibleText.trim()) return fields;

  const next = { ...fields };
  let changed = false;
  let droppedConsigneeBuyerName = false;

  if (
    next.buyerName &&
    !isInternalConsigneeName(next.buyerName) &&
    isConsigneeOnlyContext(visibleText, next.buyerName)
  ) {
    delete next.buyerName;
    droppedConsigneeBuyerName = true;
    changed = true;
  }

  if (
    next.buyerGstin &&
    !isInternalConsigneeGstin(next.buyerGstin) &&
    (droppedConsigneeBuyerName || isConsigneeOnlyContext(visibleText, next.buyerGstin))
  ) {
    delete next.buyerGstin;
    changed = true;
  }

  return changed ? next : fields;
}


function isIndentNumberMasqueradingAsPo(value: string, visibleText: string) {
  const contexts = getValueContexts(visibleText, value);
  if (!contexts.length) return false;

  const hasIndentContext = contexts.some((context) => INDENT_LABEL_PATTERN.test(context));
  const hasExplicitPoContext = contexts.some(
    (context) => PURCHASE_ORDER_LABEL_PATTERN.test(context) && !INDENT_LABEL_PATTERN.test(context)
  );

  return hasIndentContext && !hasExplicitPoContext;
}


export function applyPoNumberLabelGuard(
  fields: Partial<Record<FieldKey, string>>,
  visibleText: string
) {
  if (!visibleText.trim()) return fields;

  const next = { ...fields };
  PO_NUMBER_FIELD_KEYS.forEach((fieldKey) => {
    const value = next[fieldKey];
    if (value && isIndentNumberMasqueradingAsPo(value, visibleText)) {
      delete next[fieldKey];
    }
  });

  return next;
}


export function isInvoiceDocType(docType: DocType) {
  return docType === "Invoice" || docType === "Tax Invoice";
}


function cleanPoReferenceCandidate(value: string) {
  return value.replace(/[.,;:)\]]+$/, "").trim();
}


function isInternalPoReference(value?: string) {
  if (!value) return false;
  const normalized = cleanPoReferenceCandidate(value.toUpperCase());
  return new RegExp(`^${INTERNAL_PO_REFERENCE_PATTERN.source}$`).test(normalized);
}


function findBestInternalPoReference(visibleText: string) {
  const labelledReference = visibleText.match(
    /\b(?:reference\s+po|p\.?\s*o\.?\s*(?:no|number)?|purchase\s+order\s*(?:no|number)?)\s*[:#-]?\s*([A-Z]{1,4}\/(?:[A-Z]{1,4}\/)?\d{2}-\d{2}\/[A-Z0-9][A-Z0-9/-]{2,})\b/i
  )?.[1];
  if (labelledReference) return cleanPoReferenceCandidate(labelledReference.toUpperCase());

  const matches = [...visibleText.toUpperCase().matchAll(INTERNAL_PO_REFERENCE_PATTERN)]
    .map((match) => ({
      value: cleanPoReferenceCandidate(match[0]),
      index: match.index ?? 0,
    }))
    .filter((match, index, all) => all.findIndex((candidate) => candidate.value === match.value) === index);

  if (!matches.length) return undefined;

  return matches
    .map((match) => {
      const contexts = getValueContexts(visibleText, match.value);
      const contextText = contexts.join(" ");
      const score =
        (PURCHASE_ORDER_LABEL_PATTERN.test(contextText) ? 5 : 0) +
        (/\bbuyer'?s?\s+order\b/i.test(contextText) ? 2 : 0) +
        (/\b(?:dated|dtd)\b/i.test(contextText) ? 1 : 0) +
        (/\/P[FR][A-Z0-9-]*/i.test(match.value) ? 2 : 0);
      return { ...match, score };
    })
    .sort((left, right) => right.score - left.score || left.index - right.index)[0]?.value;
}


export function applyInvoicePoReferenceFallback(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType,
  visibleText: string
) {
  if (!isInvoiceDocType(docType) || !visibleText.trim()) return fields;

  const candidate = findBestInternalPoReference(visibleText);
  if (!candidate) return fields;

  const current = fields.referencePoNumber;
  if (current && isInternalPoReference(current)) return fields;

  return { ...fields, referencePoNumber: candidate };
}


export const PO_TERMS_FIELD_KEYS: FieldKey[] = [
  "paymentTerms",
  "deliveryTerms",
  "freightTerms",
  "packingForwardingTerms",
  "priceBasis",
  "taxTerms",
  "inspectionTerms",
  "warrantyTerms",
];


const PO_TERM_LABELS: Array<{ field: FieldKey; label: string; pattern: RegExp }> = [
  { field: "paymentTerms", label: "Payment", pattern: /^(?:payment\s+terms?|terms?\s+of\s+payment|payment)$/i },
  { field: "deliveryTerms", label: "Delivery", pattern: /^(?:delivery\s+(?:terms?|period|schedule|date)|delivery)$/i },
  { field: "freightTerms", label: "Freight", pattern: /^(?:freight|transport(?:ation)?\s+terms?|transport|dispatch)$/i },
  { field: "packingForwardingTerms", label: "Packing / Forwarding", pattern: /^(?:packing(?:\s*&\s*forwarding)?|p\s*&\s*f|p\s+and\s+f|forwarding)$/i },
  { field: "priceBasis", label: "Price Basis", pattern: /^(?:price\s+basis|basis\s+of\s+price|rate\s+basis|basis)$/i },
  { field: "taxTerms", label: "Tax", pattern: /^(?:tax(?:es)?|gst|duties(?:\s*&\s*taxes)?|tax\s+terms?)$/i },
  { field: "inspectionTerms", label: "Inspection", pattern: /^(?:inspection|quality|testing|test\s+certificate|tc)$/i },
  { field: "warrantyTerms", label: "Warranty", pattern: /^(?:warranty|guarantee|warranty\s*\/\s*guarantee)$/i },
];


export function isPurchaseOrderDocType(docType: DocType) {
  return docType === "Purchase Order" || docType === "Amended Purchase Order";
}


const PURCHASE_ORDER_DOCUMENT_DATE_PATTERN =
  "(\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}|\\d{1,2}\\s*[-/.]\\s*[A-Za-z]{3,9}\\s*[-/.]\\s*\\d{2,4})";


function cleanPurchaseOrderDocumentDate(value?: string) {
  return value
    ?.replace(/\s*([-/])\s*/g, "$1")
    .replace(/\s*\.\s*/g, ".")
    .trim()
    .toUpperCase();
}


function extractPurchaseOrderDocumentDate(visibleText: string) {
  const text = visibleText.replace(/\s+/g, " ").trim();
  const dateLabel =
    "(?:(?:Purchase\\s+Order|P\\.?\\s*O\\.?|PO|Order)\\s+Date|Date\\s+of\\s+(?:Purchase\\s+Order|P\\.?\\s*O\\.?|PO|Order))";
  const direct = text.match(new RegExp(`\\b${dateLabel}\\s*:?\\s*${PURCHASE_ORDER_DOCUMENT_DATE_PATTERN}`, "i"))?.[1];
  const reversed = text.match(new RegExp(`${PURCHASE_ORDER_DOCUMENT_DATE_PATTERN}\\s*${dateLabel}\\b`, "i"))?.[1];
  return cleanPurchaseOrderDocumentDate(direct ?? reversed);
}


export function applyPurchaseOrderDateFallback(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType,
  visibleText: string
) {
  if (!isPurchaseOrderDocType(docType) || fields.documentDate || !visibleText.trim()) return fields;

  const documentDate = extractPurchaseOrderDocumentDate(visibleText);
  return documentDate ? { ...fields, documentDate } : fields;
}


export function removeNonRequiredPurchaseOrderPresenceFields(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType
) {
  if (!isPurchaseOrderDocType(docType) || !fields.hasVendorStamp) return fields;

  const next = { ...fields };
  delete next.hasVendorStamp;
  return next;
}


function normalizeEvidenceText(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}


function hasReceivingStoreStampEvidence(visibleText: string) {
  const normalized = normalizeEvidenceText(visibleText);
  const hasInternalReceiver =
    normalized.includes("kalika") &&
    (normalized.includes("sms division") ||
      normalized.includes("s m s division") ||
      normalized.includes("steels") ||
      normalized.includes("steel alloys"));
  const hasReceivingStampLanguage =
    /\b(?:store|stores|warehouse|receiv(?:ed|ing)|gate|security)\b[\s\S]{0,100}\b(?:stamp|seal|division)\b/i.test(
      visibleText
    ) ||
    /\b(?:stamp|seal)\b[\s\S]{0,100}\b(?:store|stores|warehouse|receiv(?:ed|ing)|gate|security)\b/i.test(
      visibleText
    );
  const hasNameSignBlock = /\b(?:name\s*&\s*sign|name\s+and\s+sign|name\s*\/\s*sign)\b/i.test(visibleText);

  return hasReceivingStampLanguage || (hasInternalReceiver && hasNameSignBlock);
}


function hasReceivingStoreSignatureEvidence(visibleText: string) {
  if (!hasReceivingStoreStampEvidence(visibleText)) return false;
  return /\b(?:name\s*&\s*sign|name\s+and\s+sign|name\s*\/\s*sign|signature|signed|signatory)\b/i.test(visibleText);
}


export function applyVisibleStoreEvidenceFallback(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType,
  visibleText: string
) {
  if (!STORE_EVIDENCE_DOC_TYPES.has(docType) || !visibleText.trim()) return fields;

  const hasStoreStamp = hasReceivingStoreStampEvidence(visibleText);
  const hasStoreSignature = hasReceivingStoreSignatureEvidence(visibleText);
  if (!hasStoreStamp && !hasStoreSignature) return fields;

  const next = { ...fields };
  if (hasStoreStamp && next.hasStoreStamp !== "Yes") {
    next.hasStoreStamp = "Yes";
  }
  if (hasStoreSignature && next.hasStoreSignature !== "Yes") {
    next.hasStoreSignature = "Yes";
  }
  return next;
}


function cleanPoTermText(value?: string) {
  const cleaned = value
    ?.replace(/\s+/g, " ")
    .replace(/^[\s:;,\-.•*#]+/, "")
    .replace(/[\s;,\-.]+$/, "")
    .trim();
  if (!cleaned || cleaned.length < 2) return undefined;
  return cleaned.slice(0, 1800);
}


function splitPoTermLine(line: string) {
  const colonIndex = line.search(/[:：]/);
  if (colonIndex >= 0) {
    return {
      label: line.slice(0, colonIndex).replace(/^\d+\s*[)./-]?\s*/, "").trim(),
      value: line.slice(colonIndex + 1).trim(),
    };
  }

  const spaced = line.match(/^(.{3,45}?)\s{2,}(.+)$/);
  if (spaced) {
    return {
      label: spaced[1].replace(/^\d+\s*[)./-]?\s*/, "").trim(),
      value: spaced[2].trim(),
    };
  }

  return { label: line.replace(/^\d+\s*[)./-]?\s*/, "").trim(), value: "" };
}


function isPoTermsSectionStart(line: string) {
  return /^(?:terms?\s*(?:&|and)?\s*conditions?|commercial\s+terms?|special\s+terms?|general\s+terms?|remarks?|notes?|other\s+terms?)\b/i.test(line.trim());
}


function isPoTermsStopLine(line: string) {
  return /^(?:for\s+[A-Z].*|authori[sz]ed\s+signatory|prepared\s+by|checked\s+by|approved\s+by|receiver'?s?\s+signature|page\s+\d+\s+of\s+\d+)\b/i.test(line.trim());
}


function collectPoContinuation(lines: string[], startIndex: number) {
  const collected: string[] = [];
  for (let index = startIndex; index < Math.min(lines.length, startIndex + 3); index += 1) {
    const line = lines[index];
    if (!line || isPoTermsStopLine(line) || isPoTermsSectionStart(line)) break;
    const { label, value } = splitPoTermLine(line);
    if (value && PO_TERM_LABELS.some((term) => term.pattern.test(label))) break;
    collected.push(line);
  }
  return collected.join(" ");
}


function extractPoTermsSection(lines: string[]) {
  const startIndex = lines.findIndex(isPoTermsSectionStart);
  if (startIndex < 0) return undefined;

  const sectionLines: string[] = [];
  for (let index = startIndex; index < Math.min(lines.length, startIndex + 45); index += 1) {
    const line = lines[index];
    if (!line) {
      if (sectionLines.length > 8) break;
      continue;
    }
    if (index > startIndex && isPoTermsStopLine(line)) break;
    sectionLines.push(line);
  }

  return cleanPoTermText(sectionLines.join("; "));
}


function extractPoTermsFromVisibleText(visibleText: string): Partial<Record<FieldKey, string>> {
  const lines = visibleText
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const terms: Partial<Record<FieldKey, string>> = {};

  lines.forEach((line, index) => {
    const { label, value } = splitPoTermLine(line);
    const matched = PO_TERM_LABELS.find((term) => term.pattern.test(label));
    if (!matched || terms[matched.field]) return;
    const candidate = cleanPoTermText(value || collectPoContinuation(lines, index + 1));
    if (candidate) terms[matched.field] = candidate;
  });

  const termsSection = extractPoTermsSection(lines);
  const structuredSummary = PO_TERMS_FIELD_KEYS
    .map((field) => {
      const value = terms[field];
      const label = PO_TERM_LABELS.find((term) => term.field === field)?.label;
      return value && label ? `${label}: ${value}` : null;
    })
    .filter(Boolean)
    .join("; ");
  const termsAndConditions = cleanPoTermText(termsSection ?? structuredSummary);
  if (termsAndConditions) {
    terms.termsAndConditions = termsAndConditions;
  }

  return terms;
}


export function applyPurchaseOrderTermsFallback(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType,
  visibleText: string
) {
  if (!isPurchaseOrderDocType(docType) || !visibleText.trim()) return fields;

  const terms = extractPoTermsFromVisibleText(visibleText);
  return Object.entries(terms).reduce(
    (acc, [key, value]) => {
      const fieldKey = key as FieldKey;
      if (value && !acc[fieldKey]) acc[fieldKey] = value;
      return acc;
    },
    { ...fields } as Partial<Record<FieldKey, string>>
  );
}
