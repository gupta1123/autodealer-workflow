import { DEFAULT_COMPARISON_OPTIONS, normalizeComparableValue } from "@/lib/comparison";
import type { CaseDoc, DocType, FieldKey } from "@/types/pipeline";
import { EWAY_DATE_PATTERN } from "./constants";
import { escapeRegExp } from "./shared-helpers";


export function normalizeFieldValue(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const text = String(value).trim();
    return text || undefined;
  }
  if (Array.isArray(value)) {
    const text = value
      .map((entry) => {
        if (entry && typeof entry === "object") {
          const record = entry as Record<string, unknown>;
          const parts = [
            normalizeFieldValue(record.date ?? record.dateTime ?? record.transactionDate),
            normalizeFieldValue(record.plaza ?? record.tollPlaza ?? record.location),
            normalizeFieldValue(record.amount ?? record.debitAmount ?? record.paidAmount),
          ].filter(Boolean);
          return parts.length ? parts.join(" - ") : normalizeFieldValue(record.description ?? record.summary);
        }
        return normalizeFieldValue(entry);
      })
      .filter(Boolean)
      .join("\n");
    return text || undefined;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const text = normalizeFieldValue(record.value ?? record.text ?? record.summary ?? record.description);
    if (text) return text;
    const fallback = Object.entries(record)
      .map(([key, entry]) => `${key}: ${normalizeFieldValue(entry) ?? ""}`.trim())
      .filter((entry) => !entry.endsWith(":"))
      .join(", ");
    return fallback || undefined;
  }
  const text = String(value).trim();
  return text || undefined;
}


function cleanEWayAddress(value?: string) {
  const cleaned = value
    ?.replace(/\s+/g, " ")
    .replace(/\b(Address\s+Details|Dispatch\s+From|Ship\s+To|GSTIN|State|Pin\s*Code)\b\s*:*/gi, " ")
    .replace(/^[\s:;,\-.]+/, "")
    .replace(/[\s,.;:-]+$/, "")
    .trim();
  return cleaned || undefined;
}


const EWAY_PARTY_STOP_PATTERN =
  /\b(?:::?\s*)?(?:Dispatch\s+From|Dispatched\s+From|Ship\s+To|Ship-to|Goods\s+Details|Vehicle\s+Details|Part\s+B|Transporter\s+Details|Total\s+Invoice|Taxable\s+Amount|Recipient)\b/i;

const EWAY_PARTY_NAME_END_PATTERN =
  /\b(?:PRIVATE\s+LIMITED|PVT\.?\s*LTD\.?|LTD\.?|LIMITED|LLP|ENTERPRISES|INDUSTRIES|IMPEX|LOGISTICS|MARKETING|FABRICATORS|SYSTEMS|SOLUTIONS|TRADE\s+LINK|WIRES\s*&\s*INFRA\s+LIMITED)\b/i;

const INDIAN_STATE_SUFFIX_PATTERN =
  /\b(?:ANDHRA\s+PRADESH|ARUNACHAL\s+PRADESH|ASSAM|BIHAR|CHHATTISGARH|CHATTISGARH|GOA|GUJARAT|HARYANA|HIMACHAL\s+PRADESH|JHARKHAND|KARNATAKA|KERALA|MADHYA\s+PRADESH|MAHARASHTRA|MANIPUR|MEGHALAYA|MIZORAM|NAGALAND|ODISHA|ORISSA|PUNJAB|RAJASTHAN|SIKKIM|TAMIL\s+NADU|TELANGANA|TRIPURA|UTTAR\s+PRADESH|UTTARAKHAND|WEST\s+BENGAL|DELHI|CHANDIGARH|PUDUCHERRY|JAMMU\s+AND\s+KASHMIR|LADAKH|INDIA|MAH)\b\.?$/i;


function stripLeadingGstinToken(value: string, knownGstin?: string) {
  const compactKnownGstin = knownGstin?.replace(/[^a-z0-9]/gi, "");
  if (compactKnownGstin && compactKnownGstin.length >= 10) {
    const knownPattern = new RegExp(`^\\s*${compactKnownGstin.split("").map(escapeRegExp).join("\\s*")}\\s*`, "i");
    const stripped = value.replace(knownPattern, "");
    if (stripped !== value) return stripped;
  }

  if (!/^\s*\d{2}/.test(value)) return value;

  let alnumCount = 0;
  let endIndex = -1;

  for (let index = 0; index < value.length; index += 1) {
    if (/[a-z0-9]/i.test(value[index])) {
      alnumCount += 1;
      if (alnumCount >= 15) {
        endIndex = index + 1;
        break;
      }
    }
  }

  return endIndex > 0 ? value.slice(endIndex) : value;
}


function cleanEWayPartyName(value?: string, knownGstin?: string) {
  if (!value) return undefined;
  const beforeStop = value.split(EWAY_PARTY_STOP_PATTERN)[0] ?? value;
  let cleaned = stripLeadingGstinToken(beforeStop, knownGstin)
    .replace(/\s+/g, " ")
    .replace(/\b(?:Address\s+Details|From|To|GSTIN|State|Portal)\b\s*:*/gi, " ")
    .replace(/^\W*\d+\s+/, "")
    .replace(/^[\s:;,\-.]+/, "")
    .replace(/[\s,.;:-]+$/, "")
    .trim();

  while (INDIAN_STATE_SUFFIX_PATTERN.test(cleaned)) {
    cleaned = cleaned.replace(INDIAN_STATE_SUFFIX_PATTERN, "").replace(/[\s,.;:-]+$/, "").trim();
  }

  if (/\b(?:ltd|limited|private|pvt|llp|industries|enterprises|logistics|alloys|steel|link|wires|solutions)\b/i.test(cleaned)) {
    cleaned = cleaned.replace(/,\s*[^,]+$/i, "").trim();
  }

  const legalPrefix = extractEWayLegalNamePrefix(cleaned);
  if (legalPrefix && (cleaned.length > 90 || /@|\b(?:building\s+no|flat\s+no|name\s+of\s+building|phone|plot\s+no|survey\s+no)\b/i.test(cleaned))) {
    cleaned = legalPrefix;
  }

  if (!/[a-z]/i.test(cleaned)) return undefined;
  if (cleaned.length > 90) return undefined;
  if (/\*/.test(cleaned)) return undefined;
  if (/\b(?:recipient|consignor|building\s+no|flat\s+no|name\s+of\s+building|phone|survey\s+no|plot\s+no|moudha|phase\s+\d|@)\b/i.test(cleaned)) {
    return undefined;
  }
  if (/\bkalika\b/i.test(cleaned) && !/^kalika\b/i.test(cleaned)) return undefined;

  return cleaned;
}


function extractEWayLegalNamePrefix(value: string) {
  const match = value.match(EWAY_PARTY_NAME_END_PATTERN);
  if (!match || match.index === undefined) return undefined;
  return value.slice(0, match.index + match[0].length).trim();
}


function splitEWayPartyPair(value?: string): Partial<Record<"vendorName" | "buyerName", string>> {
  const candidate = value
    ?.split(EWAY_PARTY_STOP_PATTERN)[0]
    ?.replace(/\s+/g, " ")
    .replace(/\b(?:Address\s+Details|From|To|GSTIN|State|Portal)\b\s*:*/gi, " ")
    .trim();
  if (!candidate) return {};

  const kalikaMatch = candidate.match(/\bKALIKA\b/i);
  if (kalikaMatch?.index && kalikaMatch.index > 0) {
    return {
      vendorName: cleanEWayPartyName(candidate.slice(0, kalikaMatch.index)),
      buyerName: cleanEWayPartyName(candidate.slice(kalikaMatch.index)),
    };
  }

  const firstParty = extractEWayLegalNamePrefix(candidate);
  if (!firstParty) return {};
  const secondCandidate = candidate.slice(firstParty.length).trim();
  const secondParty = extractEWayLegalNamePrefix(secondCandidate) ?? secondCandidate;

  return {
    vendorName: cleanEWayPartyName(firstParty),
    buyerName: cleanEWayPartyName(secondParty),
  };
}


function extractEWayBillPartyNames(
  visibleText: string,
  fields: Partial<Record<FieldKey, string>>
): Partial<Record<FieldKey, string>> {
  const text = visibleText.replace(/\s+/g, " ").trim();
  const section = text.match(/\bAddress\s+Details\b\s*(.+?)(?=\b(?:Vehicle\s+Details|Part\s+B|Transporter\s+Details|Total\s+Invoice|Taxable\s+Amount)\b|$)/i)?.[1] ?? text;
  const namesBeforeGstin = section.match(/\bFrom\s+To\s+(.+?)\bGSTIN\s*:?\s*/i)?.[1];
  const preGstinPair = splitEWayPartyPair(namesBeforeGstin);
  const gstinBlocks = section.split(/\bGSTIN\s*:?\s*/i).slice(1);
  const postGstinText = stripLeadingGstinToken(gstinBlocks[1] ?? "", fields.buyerGstin);
  const postGstinPair = splitEWayPartyPair(postGstinText);

  return {
    vendorName:
      cleanEWayPartyName(gstinBlocks[0], fields.supplierGstin) ??
      preGstinPair.vendorName ??
      (postGstinPair.buyerName ? postGstinPair.vendorName : undefined),
    buyerName:
      preGstinPair.buyerName ??
      postGstinPair.buyerName ??
      cleanEWayPartyName(gstinBlocks[1], fields.buyerGstin) ??
      postGstinPair.vendorName ??
      cleanEWayPartyName(postGstinText),
  };
}


function extractEWayBillAddresses(visibleText: string): Partial<Record<FieldKey, string>> {
  const text = visibleText.replace(/\s+/g, " ").trim();
  const match = text.match(/(?:Address\s+Details\s*)?(?:[:：]\s*)?(?:Dispatch\s+From|Dispatched\s+From)\s*[:：]?\s*(.+?)\s*(?:Ship\s+To|Ship-to)\s*[:：]?\s*(.+?)(?=\s*(?:Vehicle\s+Details|Part\s+B|Item\s+Details|Total|$))/i);
  if (!match) return {};
  return {
    dispatchFrom: cleanEWayAddress(match[1]),
    shipTo: cleanEWayAddress(match[2]),
  };
}


function normalizeEWayReferenceText(value: string) {
  const withoutDocumentType = value
    .replace(/^\s*(?:tax\s*invoice|invoice|delivery\s*challan|document|doc(?:ument)?\s*no\.?)\s*[-:/]?\s*/i, "")
    .replace(/^\s*(?:taxinvoice|deliverychallan|invoice|document|docno)\s*[-:/]?\s*/i, "");
  const normalized = withoutDocumentType
    .replace(/[ΚK]\s*[ΑA]/g, "KA")
    .replace(/[ΟO]/g, "O")
    .replace(/\s+/g, "")
    .replace(/[^A-Z0-9/-]/gi, "")
    .toUpperCase();
  const withoutTrailingDate = normalized.replace(/-\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/, "");
  return /[A-Z]/.test(withoutTrailingDate) && withoutTrailingDate.length >= 5
    ? withoutTrailingDate
    : normalized;
}


function extractEWayBillReferenceInvoiceNumber(visibleText: string) {
  const text = visibleText.replace(/\s+/g, " ").trim();
  const documentDetails = text.match(/\bDocument\s+Details\s*:?\s*([\s\S]{0,220}?)(?=\s+\b(?:IRN|RN|Address\s+Details|GSTIN|Goods\s+Details)\b|$)/i)?.[1];
  if (!documentDetails) return undefined;

  const seriesPrefix = normalizeEWayReferenceText(
    documentDetails.match(/\b(?:Tax\s+Invoice|Invoice|Delivery\s+Challan)\s*[-:'"]+\s*([A-ZΑ-Ω]{1,8})(?=\s+(?:Transaction\s*type|Portal|Regular|\d)|\s*[-/]?\s*\d)/i)?.[1] ?? ""
  );
  const cleanedDetails = documentDetails
    .replace(/\bTransaction\s*type\s*[:;]?\s*[A-Z]+\b/gi, " ")
    .replace(/\bPortal\s*:?\s*\d+\b/gi, " ")
    .replace(/\b(?:Tax\s+Invoice|Invoice|Delivery\s+Challan)\b/gi, " ");
  const candidates = [...cleanedDetails.matchAll(/\b(?:[A-ZΑ-Ω]{1,8}\s*[-/]?\s*)?\d{2,}[A-ZΑ-Ω0-9]*(?:[/-]\d{1,4}){0,5}\b/gi)]
    .map((match) => normalizeEWayReferenceText(match[0]))
    .filter((candidate) => isEWayReferenceCandidate(candidate));
  const withSeries = candidates.find((candidate) => /[A-ZΑ-Ω]/.test(candidate));
  const numericOnly = candidates.find((candidate) => !/[A-ZΑ-Ω]/.test(candidate));

  if (seriesPrefix && numericOnly) return `${seriesPrefix}-${numericOnly}`;
  return withSeries ? formatEWaySeriesReference(withSeries) : numericOnly;
}


function cleanExistingEWayReferenceInvoiceNumber(value?: string) {
  if (!value) return undefined;
  const normalized = normalizeEWayReferenceText(value);
  return normalized.length >= 2 && /\d/.test(normalized) ? normalized : undefined;
}


function formatEWaySeriesReference(value: string) {
  return value.replace(/^([A-ZΑ-Ω]{1,12})[-/]?(\d)/, "$1-$2");
}


function isEWayReferenceCandidate(value: string) {
  const compact = value.replace(/[^A-Z0-9Α-Ω]/gi, "");
  if (compact.length < 4 || !/\d/.test(compact)) return false;
  return !/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/i.test(value);
}


function compactEWayReference(value?: string) {
  return value?.replace(/[^A-Z0-9Α-Ω]/gi, "").toUpperCase() ?? "";
}


function stripEWayReferenceSeries(value: string) {
  return value.replace(/^[A-ZΑ-Ω]{1,12}(?=\d)/, "");
}


function chooseEWayReferenceInvoiceNumber(existing?: string, extracted?: string) {
  const cleanedExisting = cleanExistingEWayReferenceInvoiceNumber(existing);
  const cleanedExtracted = cleanExistingEWayReferenceInvoiceNumber(extracted);
  if (!cleanedExisting) return cleanedExtracted;
  if (!cleanedExtracted) return cleanedExisting;

  const existingCompact = compactEWayReference(cleanedExisting);
  const extractedCompact = compactEWayReference(cleanedExtracted);
  if (existingCompact === extractedCompact) return cleanedExisting;

  const existingHasSeries = /^[A-ZΑ-Ω]{1,12}\d{6,}$/.test(existingCompact);
  const extractedHasSeries = /^[A-ZΑ-Ω]{1,12}\d{6,}$/.test(extractedCompact);
  const existingBody = stripEWayReferenceSeries(existingCompact);
  const extractedBody = stripEWayReferenceSeries(extractedCompact);

  if (extractedHasSeries && !existingHasSeries && extractedBody === existingCompact) {
    return cleanedExtracted;
  }
  if (existingHasSeries && !extractedHasSeries && existingBody === extractedCompact) {
    return cleanedExisting;
  }

  return cleanedExisting;
}

const EWAY_VEHICLE_PATTERN = /\b[A-Z]{2}\s*\d{1,2}\s*[A-Z]{1,3}\s*\d{3,4}\b/gi;

const EWAY_GSTIN_PATTERN = /\b\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]\b/gi;


function cleanEWayDateValue(value?: string) {
  const raw = value?.match(new RegExp(EWAY_DATE_PATTERN, "i"))?.[0];
  return raw
    ?.replace(/\s*([/-])\s*/g, "$1")
    .replace(/\s*\.\s*/g, ".")
    .replace(/\s+/g, " ")
    .trim();
}


function extractEWayDate(text: string, labelPattern: string) {
  const direct = text.match(new RegExp(`\\b${labelPattern}\\s*:?\\s*(${EWAY_DATE_PATTERN})`, "i"))?.[1];
  if (direct) return cleanEWayDateValue(direct);

  const context = text.match(new RegExp(`\\b${labelPattern}\\b([\\s\\S]{0,140})`, "i"))?.[1];
  return cleanEWayDateValue(context);
}


function normalizeEWayAmount(value?: string) {
  if (!value) return null;
  let compact = value.replace(/[₹$€£\s]/g, "");
  if (/^-?\d+,\d{2}$/.test(compact) && !compact.includes(".")) {
    compact = compact.replace(/,(\d{2})$/, ".$1");
  }
  compact = compact.replace(/,/g, "");
  const parsed = Number(compact);
  return Number.isFinite(parsed) ? parsed : null;
}


function formatEWayNumberForField(value: number) {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, "");
}


function extractEWayAmounts(value: string) {
  return [...value.matchAll(/-?\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|-?\d+,\d{2}\b|-?\d+\.\d{1,2}\b/g)]
    .map((match) => normalizeEWayAmount(match[0]))
    .filter((amount): amount is number => amount !== null);
}


function extractEWayCommercialAmounts(text: string, fields: Partial<Record<FieldKey, string>>) {
  const summaryBlock =
    text.match(/\b(?:Tot\.?\s*Tax'?ble\s*Amt|Total\s+Taxable\s+Amt)\b[\s\S]{0,700}?(?=\b(?:Transportation\s+Details|Transporter\s+ID|Vehicle\s+Details|Part\s*-?\s*B)\b|$)/i)?.[0] ??
    text.match(/\b(?:Taxable\s+Amount|Taxable\s+Value)\b[\s\S]{0,700}?(?=\b(?:Transportation\s+Details|Transporter\s+ID|Vehicle\s+Details|Part\s*-?\s*B)\b|$)/i)?.[0];
  const amounts = summaryBlock ? extractEWayAmounts(summaryBlock) : [];
  const existingSubtotal = normalizeEWayAmount(fields.subtotal);
  const existingTax = normalizeEWayAmount(fields.taxAmount);
  const existingTotal = normalizeEWayAmount(fields.totalAmount);
  const subtotal = existingSubtotal ?? amounts[0] ?? null;
  const blockTotal = amounts.length >= 2 ? amounts[amounts.length - 1] : null;
  const total = existingTotal ?? (blockTotal !== null && subtotal !== null && blockTotal >= subtotal ? blockTotal : null);
  const taxAmount =
    existingTax ??
    (subtotal !== null && total !== null && total >= subtotal
      ? Math.round((total - subtotal) * 100) / 100
      : null);
  const derivedSubtotal =
    subtotal ??
    (total !== null && taxAmount !== null && total >= taxAmount
      ? Math.round((total - taxAmount) * 100) / 100
      : null);
  const taxRate =
    derivedSubtotal !== null && derivedSubtotal > 0 && taxAmount !== null
      ? Math.round((taxAmount / derivedSubtotal) * 10000) / 100
      : null;

  return {
    subtotal: derivedSubtotal === null ? undefined : formatEWayNumberForField(derivedSubtotal),
    totalTaxableAmount: derivedSubtotal === null ? undefined : formatEWayNumberForField(derivedSubtotal),
    taxAmount: taxAmount === null ? undefined : formatEWayNumberForField(taxAmount),
    taxRate: taxRate === null || taxRate < 0 || taxRate > 40 ? undefined : formatEWayNumberForField(taxRate),
    totalAmount: total === null ? undefined : formatEWayNumberForField(total),
  } satisfies Partial<Record<FieldKey, string>>;
}


function cleanEWayTransporterName(value?: string) {
  const cleaned = value
    ?.replace(/^\s*(?:\d{2}\s*[A-Z]{5}\s*\d{4}\s*[A-Z]\s*[0-9A-Z]\s*Z\s*[0-9A-Z]|[0-9A-Z\s]{10,20})\s*&\s*/i, "")
    .replace(EWAY_GSTIN_PATTERN, "")
    .replace(/^[\s&:;,\-.]+/, "")
    .replace(/\b(?:Transporter\s+Doc|Vehicle\s+Details|Part\s*-?\s*B|Vehicle\s*\/\s*Trans|Mode\s+From|Entered\s+Date)\b[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .replace(/[\s,.;:-]+$/, "")
    .trim();
  if (!cleaned || !/[a-z]/i.test(cleaned) || cleaned.length > 90) return undefined;
  return cleaned;
}


function formatEWayVehicleNumber(value?: string) {
  const compact = value?.replace(/\s+/g, "").toUpperCase();
  return compact && /^[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{3,4}$/.test(compact) ? compact : undefined;
}


function extractEWayVehicleNumber(text: string) {
  const vehicleBlock = text.match(/\b(?:Vehicle\s+Details|Part\s*-?\s*B)\b([\s\S]{0,900})/i)?.[1] ?? text;
  const roadVehicle = formatEWayVehicleNumber(
    vehicleBlock.match(new RegExp(`\\bRoad\\s+(${EWAY_VEHICLE_PATTERN.source})`, "i"))?.[1]
  );
  if (roadVehicle) return roadVehicle;

  return [...vehicleBlock.matchAll(EWAY_VEHICLE_PATTERN)]
    .map((match) => formatEWayVehicleNumber(match[0]))
    .find((value): value is string => Boolean(value));
}


function extractEWayTransporterDocFromVehicleRow(text: string, vehicleNumber?: string) {
  if (!vehicleNumber) return undefined;
  const vehicleWithSpaces = vehicleNumber.replace(/([A-Z]{2})(\d{1,2})([A-Z]{1,3})(\d{3,4})/, "$1\\s*$2\\s*$3\\s*$4");
  const rowDoc = text.match(new RegExp(`\\bRoad\\s+${vehicleWithSpaces}\\s*&\\s*([A-Z0-9/-]{2,})\\s*&\\s*${EWAY_DATE_PATTERN}`, "i"))?.[1];
  return rowDoc && rowDoc !== "0" ? rowDoc.trim() : undefined;
}


function extractEWayTransportDetails(text: string) {
  const transporterName = cleanEWayTransporterName(
    text.match(/\bTransporter\s+ID\s*&\s*Name\s*:?\s*(?:[0-9A-Z\s]{10,20}\s*&\s*)?(.+?)(?=\s*(?:Transporter\s+Doc|Vehicle\s+Details|Part\s*-?\s*B|$))/i)?.[1]
  );
  const vehicleNumber = extractEWayVehicleNumber(text);
  const transporterDoc = text
    .match(/\bTransporter\s+Doc\.?\s*(?:No\.?|Number)?\s*&\s*Date\s*:?\s*([A-Z0-9/-]+)(?=\s*&|\s+\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\s|$)/i)?.[1]
    ?.trim() ?? extractEWayTransporterDocFromVehicleRow(text, vehicleNumber);

  return {
    transporterName,
    lorryReceiptNumber: transporterDoc && transporterDoc !== "0" ? transporterDoc : undefined,
    vehicleNumber,
  } satisfies Partial<Record<FieldKey, string>>;
}


export function applyEWayBillAddressFallback(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType,
  visibleText: string
) {
  if (docType !== "E-Way Bill" || !visibleText.trim()) return fields;
  const text = visibleText.replace(/\s+/g, " ").trim();
  const addresses = extractEWayBillAddresses(visibleText);
  const parties = extractEWayBillPartyNames(visibleText, fields);
  const referenceInvoiceNumber = chooseEWayReferenceInvoiceNumber(
    fields.referenceInvoiceNumber,
    extractEWayBillReferenceInvoiceNumber(visibleText)
  );
  const amounts = extractEWayCommercialAmounts(text, fields);
  const transport = extractEWayTransportDetails(text);
  const transporterName = transport.transporterName ?? cleanEWayTransporterName(fields.transporterName);
  const vehicleNumber = formatEWayVehicleNumber(fields.vehicleNumber) ?? transport.vehicleNumber;
  const documentDate = extractEWayDate(text, "(?:Generated\\s+Date|E-?Way\\s+Bill\\s+Date|Way\\s+Bill\\s+Date)");
  const validityDate =
    cleanEWayDateValue(fields.validityDate) ??
    extractEWayDate(text, "(?:Valid\\s*(?:Upto|Up\\s*To|Until|Till))");
  return {
    ...fields,
    ...(fields.vendorName || !parties.vendorName ? {} : { vendorName: parties.vendorName }),
    ...(fields.buyerName || !parties.buyerName ? {} : { buyerName: parties.buyerName }),
    ...(!referenceInvoiceNumber || referenceInvoiceNumber === fields.referenceInvoiceNumber ? {} : { referenceInvoiceNumber }),
    ...(fields.documentDate || !documentDate ? {} : { documentDate }),
    ...(!validityDate || validityDate === fields.validityDate ? {} : { validityDate }),
    ...(fields.subtotal || !amounts.subtotal ? {} : { subtotal: amounts.subtotal }),
    ...(fields.totalTaxableAmount || !(amounts.totalTaxableAmount ?? amounts.subtotal)
      ? {}
      : { totalTaxableAmount: amounts.totalTaxableAmount ?? amounts.subtotal }),
    ...(fields.taxAmount || !amounts.taxAmount ? {} : { taxAmount: amounts.taxAmount }),
    ...(fields.taxRate || !amounts.taxRate ? {} : { taxRate: amounts.taxRate }),
    ...(fields.totalAmount || !amounts.totalAmount ? {} : { totalAmount: amounts.totalAmount }),
    ...(!transporterName ? {} : { transporterName }),
    ...(fields.lorryReceiptNumber || !transport.lorryReceiptNumber ? {} : { lorryReceiptNumber: transport.lorryReceiptNumber }),
    ...(!vehicleNumber || vehicleNumber === fields.vehicleNumber ? {} : { vehicleNumber }),
    ...(fields.dispatchFrom || !addresses.dispatchFrom ? {} : { dispatchFrom: addresses.dispatchFrom }),
    ...(fields.shipTo || !addresses.shipTo ? {} : { shipTo: addresses.shipTo }),
  };
}


function extractFirstMatch(text: string, pattern: RegExp) {
  const match = text.match(pattern);
  return match?.[1]?.replace(/\s+/g, " ").trim();
}


function extractFastagTransactions(visibleText: string) {
  const lines = visibleText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const entries: Array<{ dateTime: string; plaza: string; lane?: string; amount: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const dateTime = lines[index].match(/\d{2}[-/]\d{2}[-/]\d{4}\s+\d{2}:\d{2}:\d{2}/)?.[0];
    if (!dateTime) continue;

    const block: string[] = [lines[index]];
    for (let next = index + 1; next < lines.length; next += 1) {
      if (/\d{2}[-/]\d{2}[-/]\d{4}\s+\d{2}:\d{2}:\d{2}/.test(lines[next])) break;
      block.push(lines[next]);
    }

    const blockText = block.join(" ");
    if (!/Plaza\s+Name/i.test(blockText)) continue;

    const plaza = blockText
      .match(/Plaza\s+Name\s*:?\s*([A-Za-z][A-Za-z0-9 ()]+?)(?=\s*-\s*Lane|\s+Lane\s+ID|\s+0\.00|\s+\/?\d{8,}|$)/i)?.[1]
      ?.replace(/\s+/g, " ")
      .trim();
    if (!plaza) continue;

    const lane = blockText.match(/Lane\s+ID\s*:?\s*([A-Z0-9 ]+?)(?=\s+0\.00|\s+\d{1,3}(?:,\d{3})*(?:\.\d{2})|$)/i)?.[1]?.replace(/\s+/g, " ").trim();
    const amounts = [...blockText.matchAll(/\b\d{1,3}(?:,\d{3})*(?:\.\d{2})\b/g)].map((match) => match[0]);
    const amount = amounts.at(-1);
    if (!amount) continue;

    entries.push({ dateTime, plaza, lane, amount });
  }

  return entries;
}


function extractFastagDetails(visibleText: string): Partial<Record<FieldKey, string>> {
  const compact = visibleText.replace(/\s+/g, " ").trim();
  if (!compact) return {};

  const summaryMatch = compact.match(
    /(\d{6,})\s+([A-Z]{2}\d{2}[A-Z]{1,3}\d{4})\s+\S+\s+(\d+)\s+([\d,.]+)\s+([\d,.]+)\s+-?\s*([\d,.]+)\s+([\d,.]+)/i
  );
  const tagVehicleBlock = compact.match(/Tag\s+Account\s+No\.\s+Licence\s+Plate\s+No\..*?(\d{6,})\s+([A-Z]{2}\d{2}[A-Z]{1,3}\d{4})/i);
  const vehicleTagMatch = compact.match(/\b([A-Z]{2}\d{2}[A-Z0-9]{1,4}\d{3,4})\s*[-–]\s*(\d{6,})\b/i);
  const paymentMatch = compact.match(/\bPayment\b.*?([\d,]+\.\d{2})\s+0\.00/i);
  const transactionRows = extractFastagTransactions(visibleText);
  const transactionSummary = transactionRows
    .slice(0, 12)
    .map((entry) => {
      const lane = entry.lane ? ` Lane ID:${entry.lane}` : "";
      return `${entry.dateTime} Plaza Name: ${entry.plaza}${lane} Amount (DR) ${entry.amount}`;
    })
    .join("\n");
  const statementDate = extractFirstMatch(compact, /Statement\s+Date\s*:?\s*(\d{2}[-/]\d{2}[-/]\d{4})/i);
  const statementReference = (
    extractFirstMatch(compact, /Statement\s+Reference\s+Number\s+([A-Z0-9/.-]+)/i) ??
    extractFirstMatch(compact, /Statement\s+Reference\s+(?:Number\s+)?([A-Z0-9/.-]+)/i)
  )?.replace(/t/gi, "/");
  const customerId = extractFirstMatch(compact, /Customer\s+[Il1]?D\s*:?\s*(?:[A-Z0-9/.-]+\s+)?(\d{7,})/i);
  const customerName = [...compact.matchAll(/Name\s*:\s*([A-Z][A-Z .'-]+?)(?=\s+(?:Branch|Statement\s+Period|Bill\s+From|GSTIN|Address:|supply:))/gi)]
    .map((match) => match[1].replace(/\s+/g, " ").trim())
    .find((name) => !/ICICI|BANK|BRANCH/i.test(name)) ??
    extractFirstMatch(compact, /Address\s*:\s*([A-Z][A-Z .'-]+?)\s+\d{1,5}[,\s]/i);

  return {
    fastagStatementReference: statementReference,
    fastagCustomerId: customerId,
    fastagCustomerName: customerName,
    statementPeriod: extractFirstMatch(compact, /Statement\s+Period\s*:?\s*(\d{2}[-/]\d{2}[-/]\d{4}\s+to\s+\d{2}[-/]\d{2}[-/]\d{4})/i),
    statementDate,
    transactionDate: statementDate,
    ...(summaryMatch
      ? {
          fastagReference: summaryMatch[1],
          vehicleNumber: summaryMatch[2],
          tripCount: summaryMatch[3],
          openingBalance: summaryMatch[4],
          creditAmount: summaryMatch[5],
          debitAmount: summaryMatch[6].replace(/^-/, ""),
          closingBalance: summaryMatch[7],
          statementAmount: summaryMatch[7],
        }
      : {}),
    ...(!summaryMatch && tagVehicleBlock ? { fastagReference: tagVehicleBlock[1], vehicleNumber: tagVehicleBlock[2] } : {}),
    ...(!summaryMatch && !tagVehicleBlock && vehicleTagMatch ? { vehicleNumber: vehicleTagMatch[1], fastagReference: vehicleTagMatch[2] } : {}),
    ...(paymentMatch?.[1] ? { paidAmount: paymentMatch[1] } : {}),
    ...(transactionRows[0]?.plaza ? { tollPlaza: transactionRows[0].plaza } : {}),
    ...(transactionSummary ? { tollTransactionSummary: transactionSummary } : {}),
  };
}


export function applyFastagDetailsFallback(
  fields: Partial<Record<FieldKey, string>>,
  docType: DocType,
  visibleText: string
) {
  if (docType !== "FASTag Toll Proof" || !visibleText.trim()) return fields;
  const details = extractFastagDetails(visibleText);
  return Object.entries(details).reduce(
    (acc, [key, value]) => {
      if (value) acc[key as FieldKey] = value;
      return acc;
    },
    { ...fields } as Partial<Record<FieldKey, string>>
  );
}


const FASTAG_CONTEXT_FIELDS: FieldKey[] = [
  "vehicleNumber",
  "fastagReference",
  "fastagStatementReference",
  "fastagCustomerId",
  "fastagCustomerName",
  "statementPeriod",
  "statementDate",
];


export function normalizePacketValue(value: string | number | null | undefined, field?: FieldKey) {
  return normalizeComparableValue(value, DEFAULT_COMPARISON_OPTIONS, field) || null;
}


function getSinglePacketValue(documents: CaseDoc[], field: FieldKey) {
  const values = [
    ...new Set(
      documents
        .map((doc) => normalizePacketValue(doc.fields[field], field))
        .filter((value): value is string => Boolean(value))
    ),
  ];
  return values.length === 1 ? documents.find((doc) => normalizePacketValue(doc.fields[field], field) === values[0])?.fields[field] : undefined;
}


function hasOnlyTransactionSummary(fields: Partial<Record<FieldKey, string>>) {
  const identityFields: FieldKey[] = [
    "vehicleNumber",
    "fastagReference",
    "fastagStatementReference",
    "fastagCustomerId",
    "fastagCustomerName",
    "statementPeriod",
    "statementDate",
  ];

  return Boolean(fields.tollTransactionSummary && identityFields.every((field) => !fields[field]));
}


function findBestFastagContext(documents: CaseDoc[]) {
  const fastagDocs = documents.filter((doc) => doc.type === "FASTag Toll Proof");
  return fastagDocs
    .filter((doc) => FASTAG_CONTEXT_FIELDS.some((field) => doc.fields[field]))
    .sort((left, right) => {
      const leftScore = FASTAG_CONTEXT_FIELDS.filter((field) => left.fields[field]).length;
      const rightScore = FASTAG_CONTEXT_FIELDS.filter((field) => right.fields[field]).length;
      return rightScore - leftScore;
    })[0];
}


export function enrichFastagContinuationDocs(documents: CaseDoc[]) {
  const bestFastag = findBestFastagContext(documents);
  const packetVehicleNumber = bestFastag?.fields.vehicleNumber ?? getSinglePacketValue(documents, "vehicleNumber");

  return documents.map((doc) => {
    if (doc.type !== "FASTag Toll Proof") return doc;
    if (!hasOnlyTransactionSummary(doc.fields) && !FASTAG_CONTEXT_FIELDS.some((field) => !doc.fields[field] && bestFastag?.fields[field])) {
      return doc;
    }

    const fields = { ...doc.fields };
    for (const field of FASTAG_CONTEXT_FIELDS) {
      const sourceValue = bestFastag?.id !== doc.id ? bestFastag?.fields[field] : undefined;
      if (!fields[field] && sourceValue) {
        fields[field] = sourceValue;
      }
    }
    if (!fields.vehicleNumber && packetVehicleNumber) {
      fields.vehicleNumber = packetVehicleNumber;
    }

    return { ...doc, fields };
  });
}
