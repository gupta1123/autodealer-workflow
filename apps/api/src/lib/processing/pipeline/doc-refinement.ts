import { FIELD_LABELS, omitIgnoredFields } from "@/lib/document-schema";
import type { CaseDoc, CommercialLineItem, DocType, FieldKey } from "@/types/pipeline";
import { formatDocType, getAllowedFieldKeysForDocType } from "./prompts-and-guards";
import { formatNumberForField, parseLooseNumber } from "./shared-helpers";


export function inferDocTypeFromFilename(fileName: string): DocType {
  const lower = fileName.toLowerCase();
  if (lower.includes("amended") && lower.includes("po")) return "Amended Purchase Order";
  if (lower.includes("test") || lower.includes("mtc") || lower.includes("mtr")) return "Material Test Certificate";
  if (lower.includes("licence") || lower.includes("license") || lower.includes("dl")) return "Driving Licence";
  if (lower.includes("permit") || lower.includes("authorisation") || lower.includes("authorization")) return "Transport Permit";
  if (lower.includes("photo") || lower.includes("camera")) return "Photo Evidence";
  if (lower.includes("tax") && lower.includes("invoice")) return "Tax Invoice";
  if (lower.includes("eway") || lower.includes("e-way")) return "E-Way Bill";
  if (lower.includes("weighment") || lower.includes("weight")) return "Weighment Slip";
  if ((lower.includes("transport") && lower.includes("challan")) || lower.includes("lorry") || lower.includes("consignment") || lower.includes("lr")) return "Lorry Receipt";
  if (lower.includes("rc") || lower.includes("registration")) return "Vehicle Registration Certificate";
  if (lower.includes("pan")) return "PAN Card";
  if (lower.includes("fastag") || lower.includes("toll")) return "FASTag Toll Proof";
  if (lower.includes("bank") && lower.includes("statement")) return "Bank Statement";
  if (lower.includes("map")) return "Map Printout";
  if (lower.includes("payment") || lower.includes("sms")) return "Payment Screenshot";
  if (lower.includes("purchase-order") || lower.includes("purchase_order") || lower.includes("po")) return "Purchase Order";
  if (lower.includes("invoice")) return "Tax Invoice";
  if (lower.includes("receipt")) return "Receipt";
  if (lower.includes("delivery-note") || lower.includes("delivery_note") || lower.includes("delivery note")) return "Delivery Note";
  if (lower.includes("challan")) return "Delivery Challan";
  if (lower.includes("delivery")) return "Delivery Note";
  return "Unknown";
}


export function normaliseDocType(raw?: string): DocType {
  if (!raw) return "Unknown";
  const value = raw.toLowerCase();
  if (value.includes("amended purchase order")) return "Amended Purchase Order";
  if (value.includes("material test") || value.includes("test certificate") || value.includes("quality certificate") || value.includes("mill test")) return "Material Test Certificate";
  if (value.includes("driving licence") || value.includes("driving license") || value.includes("licence")) return "Driving Licence";
  if (value.includes("transport permit") || value.includes("authorisation") || value.includes("authorization") || value.includes("permit")) return "Transport Permit";
  if (value.includes("photo") || value.includes("camera") || value.includes("loading") || value.includes("unloading")) return "Photo Evidence";
  if (value.includes("tax invoice")) return "Tax Invoice";
  if (value.includes("e-way") || value.includes("eway")) return "E-Way Bill";
  if (value.includes("weighment") || value.includes("weighbridge")) return "Weighment Slip";
  if (value.includes("lorry receipt") || value.includes("transport receipt") || value.includes("consignment")) return "Lorry Receipt";
  if (value.includes("vehicle registration") || value.includes("registration certificate") || value.includes("rc book")) return "Vehicle Registration Certificate";
  if (value.includes("pan card") || value === "pan") return "PAN Card";
  if (value.includes("fastag") || value.includes("toll")) return "FASTag Toll Proof";
  if (value.includes("bank statement")) return "Bank Statement";
  if (value.includes("map")) return "Map Printout";
  if (value.includes("payment screenshot") || value.includes("payment proof") || value.includes("sms")) return "Payment Screenshot";
  if (value.includes("delivery challan") || value.includes("challan")) return "Delivery Challan";
  if (value.includes("delivery")) return "Delivery Note";
  if (value.includes("purchase order") || value === "po") return "Purchase Order";
  if (value.includes("invoice")) return "Invoice";
  if (value.includes("receipt")) return "Receipt";
  return "Unknown";
}


function normalizeVisibleEvidenceText(textPages: string[]) {
  return textPages
    .join("\n")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}


export function refineDocTypeFromVisibleText(docType: DocType, textPages: string[]) {
  if (!textPages.some((page) => page.trim())) return docType;
  const text = normalizeVisibleEvidenceText(textPages);
  const hasDeliveryChallanSignal =
    text.includes("delivery challan") ||
    text.includes("challan no") ||
    text.includes("challan number") ||
    text.includes("challan date");
  const headingText = text.slice(0, 600);
  const hasTaxInvoiceSignal =
    headingText.includes("tax invoice") ||
    text.includes("invoice no") ||
    text.includes("invoice number");

  if (hasTaxInvoiceSignal && (docType === "Unknown" || docType === "Purchase Order" || docType === "Amended Purchase Order")) {
    return "Tax Invoice";
  }

  if (
    hasDeliveryChallanSignal &&
    !hasTaxInvoiceSignal &&
    (docType === "Purchase Order" || docType === "Amended Purchase Order" || docType === "Unknown")
  ) {
    return "Delivery Challan";
  }

  return docType;
}


function retitleDocumentForType(title: string, type: DocType) {
  const label = formatDocType(type);
  const separator = " — ";
  const separatorIndex = title.indexOf(separator);
  return separatorIndex >= 0 ? `${label}${title.slice(separatorIndex)}` : title;
}


function retitleMarkdownForType(markdown: string | undefined, type: DocType) {
  if (!markdown) return markdown;
  const label = formatDocType(type);
  return markdown.replace(/^# .+?(?=\n)/, (heading) => {
    const separator = " — ";
    const separatorIndex = heading.indexOf(separator);
    return separatorIndex >= 0 ? `# ${label}${heading.slice(separatorIndex)}` : `# ${label}`;
  });
}


function getMarkdownVisibleText(markdown: string | undefined) {
  if (!markdown) return "";
  const marker = "## Visible Text";
  const markerIndex = markdown.indexOf(marker);
  return markerIndex >= 0 ? markdown.slice(markerIndex + marker.length) : markdown;
}


function getRefinementTextPages(doc: CaseDoc, textPages: string[]) {
  const usableTextPages = textPages.filter((page) => page.trim().length > 0);
  if (usableTextPages.length) return usableTextPages;

  const visibleText = getMarkdownVisibleText(doc.md);
  return visibleText.trim() ? [visibleText] : [];
}


function isZeroAmount(value: string | number | null | undefined) {
  const parsed = parseLooseNumber(value);
  return parsed !== null && Math.abs(parsed) === 0;
}


function removePlaceholderZeroAmountsFromLine(line: CommercialLineItem) {
  const next = { ...line };
  const hasPositiveMonetarySignal = [
    next.rate,
    next.netRate,
    next.taxableAmount,
    next.taxAmount,
    next.cgstAmount,
    next.sgstAmount,
    next.igstAmount,
  ].some((value) => {
    const parsed = parseLooseNumber(value);
    return parsed !== null && Math.abs(parsed) > 0;
  });

  if (!hasPositiveMonetarySignal) {
    if (isZeroAmount(next.lineTotal)) delete next.lineTotal;
    if (isZeroAmount(next.taxableAmount)) delete next.taxableAmount;
  }

  return next;
}


function adaptFieldsForRefinedDocType(
  fields: CaseDoc["fields"],
  previousType: DocType,
  refinedType: DocType
) {
  const next = { ...fields };

  if (
    (refinedType === "Delivery Challan" || refinedType === "Delivery Note") &&
    (previousType === "Purchase Order" || previousType === "Amended Purchase Order" || previousType === "Unknown")
  ) {
    if (!next.referencePoNumber && next.poNumber) {
      next.referencePoNumber = next.poNumber;
    }
    delete next.poNumber;

    for (const key of ["subtotal", "taxAmount", "totalAmount"] as const) {
      if (isZeroAmount(next[key])) delete next[key];
    }
  }

  return next;
}


export function applyVisibleDocTypeRefinement(doc: CaseDoc, textPages: string[]) {
  const refinementTextPages = getRefinementTextPages(doc, textPages);
  const refinedType = refineDocTypeFromVisibleText(doc.type, refinementTextPages);
  if (refinedType === doc.type) return doc;

  const fields = adaptFieldsForRefinedDocType(doc.fields, doc.type, refinedType);
  return {
    ...doc,
    type: refinedType,
    title: retitleDocumentForType(doc.title, refinedType),
    fields,
    lineItems: doc.lineItems?.map(removePlaceholderZeroAmountsFromLine),
    md: retitleMarkdownForType(doc.md, refinedType) ?? doc.md ?? "",
  };
}


function formatLineItemRateLabel(label: string, value?: string) {
  const trimmed = value?.trim();
  if (!trimmed) return "";
  return `${label} ${trimmed.endsWith("%") ? trimmed : `${trimmed}%`}`;
}


function getLineItemTaxAmount(item: CommercialLineItem) {
  if (item.taxAmount) return item.taxAmount;
  if (item.igstAmount) return item.igstAmount;

  const cgstAmount = parseLooseNumber(item.cgstAmount);
  const sgstAmount = parseLooseNumber(item.sgstAmount);
  if (cgstAmount !== null && sgstAmount !== null) {
    return formatNumberForField(cgstAmount + sgstAmount);
  }

  return item.cgstAmount ?? item.sgstAmount ?? "";
}


export function buildMarkdown(doc: CaseDoc, visibleTextPages: string[] = []) {
  const lines = [`# ${doc.title}`, "", `Source: **${doc.sourceHint ?? "uploaded"}**`, ""];
  for (const key of getAllowedFieldKeysForDocType(doc.type)) {
    const value = doc.fields[key];
    if (value) {
      if (!lines.includes("## Extracted Fields")) {
        lines.push("## Extracted Fields", "");
      }
      lines.push(`- **${FIELD_LABELS[key]}**: ${value}`);
    }
  }

  if (doc.lineItems?.length) {
    lines.push("", "## Line Items", "");
    doc.lineItems.forEach((item, index) => {
      const label = item.lineNumber ? `Line ${item.lineNumber}` : `Line ${index + 1}`;
      const taxAmount = getLineItemTaxAmount(item);
      const parts = [
        item.itemCode,
        item.description,
        item.hsnSac ? `HSN ${item.hsnSac}` : "",
        item.quantity && item.unit ? `${item.quantity} ${item.unit}` : item.quantity,
        item.rate ? `rate ${item.rate}` : "",
        item.taxableAmount ? `taxable ${item.taxableAmount}` : "",
        formatLineItemRateLabel("GST", item.taxRate),
        formatLineItemRateLabel("CGST", item.cgstRate),
        formatLineItemRateLabel("SGST", item.sgstRate),
        formatLineItemRateLabel("IGST", item.igstRate),
        taxAmount ? `tax ${taxAmount}` : "",
        item.lineTotal ? `total ${item.lineTotal}` : "",
      ].filter(Boolean);
      lines.push(`- **${label}**: ${parts.join(" | ") || item.rawText || "Extracted row"}`);
    });
  }

  const visibleText = visibleTextPages.map((text) => text.trim()).filter(Boolean);
  if (visibleText.length) {
    lines.push("", "## Visible Text", "");
    visibleText.forEach((text, index) => {
      if (visibleText.length > 1) {
        lines.push(`### Page ${index + 1}`, "");
      }
      lines.push(text, "");
    });
  }

  return lines.join("\n").trim();
}


export function fallbackDoc(fileName: string, docType?: DocType, options?: { pages?: number; visibleTextPages?: string[] }) {
  const resolvedType = docType && docType !== "Unknown" ? docType : inferDocTypeFromFilename(fileName);
  const fallback: CaseDoc = {
    id: `${resolvedType.toLowerCase().replace(/[^a-z0-9]+/g, "_")}-${Date.now()}`,
    type: resolvedType,
    title: `${formatDocType(resolvedType)} — ${fileName}`,
    pages: options?.pages ?? 1,
    fields: omitIgnoredFields({}) as Partial<Record<FieldKey, string>>,
    md: "",
    sourceHint: fileName,
  };
  fallback.md = buildMarkdown(fallback, options?.visibleTextPages ?? []);
  return fallback;
}
