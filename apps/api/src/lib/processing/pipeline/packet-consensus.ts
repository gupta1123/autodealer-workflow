import { DEFAULT_COMPARISON_OPTIONS, normalizeComparableValue } from "@/lib/comparison";
import type { CaseDoc, CommercialLineItem, DocType, ExtractionQualityIssue, FieldKey } from "@/types/pipeline";
import { EWAY_DATE_PATTERN, PARTY_CONTEXT_DOC_TYPES, PO_NUMBER_FIELD_KEYS, VEHICLE_CONSENSUS_DOC_TYPE_WEIGHT, VEHICLE_OCR_CORRECTABLE_DOC_TYPES } from "./constants";
import { applyEWayBillAddressFallback, normalizePacketValue } from "./eway-and-fastag";
import { applyInvoicePoReferenceFallback, applyPurchaseOrderDateFallback, isInvoiceDocType, isPurchaseOrderDocType, removeNonRequiredPurchaseOrderPresenceFields } from "./prompts-and-guards";
import { getVisibleTextFromMarkdown, numbersClose, parseLooseNumber } from "./shared-helpers";


function getBestPartyNameByGstin(
  documents: CaseDoc[],
  gstinField: "supplierGstin" | "buyerGstin",
  nameField: "vendorName" | "buyerName",
  gstin: string | undefined
) {
  const normalizedGstin = normalizePacketValue(gstin, gstinField);
  if (!normalizedGstin) return undefined;

  const candidates = documents
    .filter((doc) => PARTY_CONTEXT_DOC_TYPES.has(doc.type))
    .filter((doc) => normalizePacketValue(doc.fields[gstinField], gstinField) === normalizedGstin)
    .map((doc) => doc.fields[nameField])
    .filter((name): name is string => Boolean(name && /[a-z]/i.test(name)))
    .filter((name) => !/\b(?:pcr|portal|address|dispatch|ship|recipient)\b/i.test(name));

  return candidates.sort((left, right) => right.length - left.length)[0];
}


export function enrichEWayBillParties(documents: CaseDoc[]) {
  return documents.map((doc) => {
    if (doc.type !== "E-Way Bill") return doc;

    const vendorName = getBestPartyNameByGstin(documents, "supplierGstin", "vendorName", doc.fields.supplierGstin);
    const buyerName = getBestPartyNameByGstin(documents, "buyerGstin", "buyerName", doc.fields.buyerGstin);
    const fields = { ...doc.fields };

    if (vendorName && vendorName !== fields.vendorName) {
      fields.vendorName = vendorName;
    }
    if (buyerName && buyerName !== fields.buyerName) {
      fields.buyerName = buyerName;
    }

    return fields.vendorName === doc.fields.vendorName && fields.buyerName === doc.fields.buyerName
      ? doc
      : { ...doc, fields };
  });
}


export function areFieldRecordsEqual(
  left: Partial<Record<FieldKey, string>>,
  right: Partial<Record<FieldKey, string>>
) {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => left[key as FieldKey] === right[key as FieldKey]);
}


export function enrichEWayBillCoreFields(documents: CaseDoc[]) {
  return documents.map((doc) => {
    if (doc.type !== "E-Way Bill" || !doc.md?.trim()) return doc;

    const fields = applyEWayBillAddressFallback(doc.fields, doc.type, doc.md);
    return areFieldRecordsEqual(doc.fields, fields) ? doc : { ...doc, fields };
  });
}


export function enrichPurchaseOrderCoreFields(documents: CaseDoc[]) {
  return documents.map((doc) => {
    if (!isPurchaseOrderDocType(doc.type)) return doc;

    const fields = removeNonRequiredPurchaseOrderPresenceFields(
      applyPurchaseOrderDateFallback(doc.fields, doc.type, doc.md ?? ""),
      doc.type
    );
    return areFieldRecordsEqual(doc.fields, fields) ? doc : { ...doc, fields };
  });
}


function normalizeVehicleNumberForDisplay(value: string | undefined) {
  const normalized = normalizePacketValue(value, "vehicleNumber");
  return normalized && /^[a-z]{2}\d{1,2}[a-z]{1,3}\d{3,4}$/i.test(normalized)
    ? normalized.toUpperCase()
    : value;
}


function isValidIndianVehicleNumber(value: string | undefined) {
  const normalized = normalizePacketValue(value, "vehicleNumber");
  return Boolean(normalized && /^[a-z]{2}\d{1,2}[a-z]{1,3}\d{3,4}$/i.test(normalized));
}


function isNumericOnlyIdentifier(value: string | undefined) {
  return Boolean(value && /^\d{5,14}$/.test(value.replace(/\D/g, "")) && !/[a-z]/i.test(value));
}


function vehicleCore(value: string | undefined) {
  const normalized = normalizeVehicleNumberForDisplay(value);
  if (!normalized) return null;
  const compact = normalized.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return compact.match(/^([A-Z]{2})(\d{1,2})([A-Z]{1,3})(\d{3,4})$/);
}


function editDistanceValue(left: string, right: string) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = Array.from({ length: right.length + 1 }, () => 0);

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    current[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        previous[rightIndex] + 1,
        current[rightIndex - 1] + 1,
        previous[rightIndex - 1] + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      );
    }
    previous.splice(0, previous.length, ...current);
  }

  return previous[right.length];
}


function normalizeWeighmentVehicleOcrText(value: string) {
  return value
    .toUpperCase()
    .replace(/[ΑА]/g, "A")
    .replace(/[ΒВ]/g, "B")
    .replace(/[СϹ]/g, "C")
    .replace(/[ΕЕ]/g, "E")
    .replace(/[ΗН]/g, "H")
    .replace(/[ΙІ]/g, "I")
    .replace(/[ΚК]/g, "K")
    .replace(/[ΜМ]/g, "M")
    .replace(/[ΝИ]/g, "N")
    .replace(/[ΟО]/g, "O")
    .replace(/[ΡР]/g, "P")
    .replace(/[ΤТ]/g, "T")
    .replace(/[ΥУ]/g, "Y")
    .replace(/[ΧХ]/g, "X");
}


function extractLooseVehicleCandidates(value: string) {
  const normalized = normalizeWeighmentVehicleOcrText(value);
  const candidates = [
    ...normalized.matchAll(/\b([A-Z]{1,2})\s*[-.]?\s*(\d{1,2})\s*[-.]?\s*([A-Z]{1,3})\s*[-.]?\s*(\d{3,4})\b/g),
  ]
    .map((match) => `${match[1]}${match[2]}${match[3]}${match[4]}`.toUpperCase())
    .filter((candidate) => /[A-Z]{1,2}\d{1,2}[A-Z]{1,3}\d{3,4}/.test(candidate));
  return [...new Set(candidates)];
}


function looseVehicleSupportsCanonical(candidate: string, canonicalVehicle: string) {
  const canonical = vehicleCore(canonicalVehicle);
  const loose = candidate.match(/^([A-Z]{1,2})(\d{1,2})([A-Z]{1,3})(\d{3,4})$/);
  if (!canonical || !loose) return false;

  const [, canonicalState, canonicalDistrict, canonicalSeries, canonicalNumber] = canonical;
  const [, looseState, looseDistrict, looseSeries, looseNumber] = loose;
  if (canonicalDistrict !== looseDistrict) return false;

  const stateClose =
    canonicalState === looseState ||
    canonicalState.endsWith(looseState) ||
    looseState.endsWith(canonicalState) ||
    editDistanceValue(canonicalState, looseState) <= 1;
  if (!stateClose) return false;

  if (canonicalNumber === looseNumber) {
    return editDistanceValue(canonicalSeries, looseSeries) <= Math.max(1, canonicalSeries.length - 1);
  }

  return canonicalSeries === looseSeries && editDistanceValue(canonicalNumber, looseNumber) <= 1;
}


function weighmentTextSupportsVehicle(doc: CaseDoc, vehicleNumber: string) {
  const normalizedVehicle = normalizeVehicleNumberForDisplay(vehicleNumber);
  if (!normalizedVehicle) return false;
  const compactVisibleText = normalizeWeighmentVehicleOcrText(doc.md ?? "").replace(/[^A-Z0-9]/g, "");
  if (compactVisibleText.includes(normalizedVehicle)) return true;
  return extractLooseVehicleCandidates(doc.md ?? "").some((candidate) =>
    looseVehicleSupportsCanonical(candidate, normalizedVehicle)
  );
}


function getVehicleConsensus(documents: CaseDoc[]) {
  const scores = new Map<string, { value: string; score: number; docIds: Set<string>; docTypes: Set<DocType> }>();

  for (const doc of documents) {
    if (doc.type === "Weighment Slip") continue;
    const weight = VEHICLE_CONSENSUS_DOC_TYPE_WEIGHT[doc.type] ?? 0;
    if (!weight) continue;
    const displayValue = normalizeVehicleNumberForDisplay(doc.fields.vehicleNumber ?? doc.fields.registrationNumber);
    const normalizedValue = normalizePacketValue(displayValue, "vehicleNumber");
    if (!displayValue || !normalizedValue) continue;
    const current = scores.get(normalizedValue) ?? {
      value: displayValue,
      score: 0,
      docIds: new Set<string>(),
      docTypes: new Set<DocType>(),
    };
    current.score += weight;
    current.docIds.add(doc.id);
    current.docTypes.add(doc.type);
    scores.set(normalizedValue, current);
  }

  return [...scores.values()]
    .filter(
      (entry) =>
        entry.docIds.size >= 2 ||
        (entry.docTypes.has("E-Way Bill") && entry.score >= 4) ||
        ((entry.docTypes.has("Invoice") || entry.docTypes.has("Tax Invoice")) && entry.score >= 3)
    )
    .sort((left, right) => right.score - left.score || right.docIds.size - left.docIds.size)[0];
}


export function enrichWeighmentVehicleNumbers(documents: CaseDoc[]) {
  const consensus = getVehicleConsensus(documents);
  if (!consensus) return documents;

  return documents.map((doc) => {
    if (doc.type !== "Weighment Slip") return doc;
    const consensusVehicle = normalizeVehicleNumberForDisplay(consensus.value);
    if (!consensusVehicle || !weighmentTextSupportsVehicle(doc, consensusVehicle)) return doc;

    const currentVehicle = normalizeVehicleNumberForDisplay(doc.fields.vehicleNumber);
    if (currentVehicle === consensusVehicle) return doc;

    return {
      ...doc,
      fields: {
        ...doc.fields,
        vehicleNumber: consensusVehicle,
      },
    };
  });
}


function isCorrectableVehicleOcrValue(current: string | undefined, consensus: string) {
  if (!current) return false;

  const currentCompact = normalizeWeighmentVehicleOcrText(current).replace(/[^A-Z0-9]/g, "");
  const consensusCompact = normalizeVehicleNumberForDisplay(consensus)?.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!currentCompact || !consensusCompact || currentCompact === consensusCompact) return false;
  if (!currentCompact.startsWith(consensusCompact.slice(0, 2))) return false;
  if (currentCompact.slice(-4) !== consensusCompact.slice(-4)) return false;

  return editDistanceValue(currentCompact, consensusCompact) <= 3;
}


export function enrichCorroboratedVehicleNumbers(documents: CaseDoc[]) {
  const consensus = getVehicleConsensus(documents);
  const consensusVehicle = normalizeVehicleNumberForDisplay(consensus?.value);
  if (!consensusVehicle) return documents;

  return documents.map((doc) => {
    if (!VEHICLE_OCR_CORRECTABLE_DOC_TYPES.has(doc.type)) return doc;

    const currentVehicle = normalizeVehicleNumberForDisplay(doc.fields.vehicleNumber);
    if (currentVehicle === consensusVehicle) return doc;

    const supportedByText = weighmentTextSupportsVehicle(doc, consensusVehicle);
    const supportedByOcrShape = isCorrectableVehicleOcrValue(doc.fields.vehicleNumber, consensusVehicle);
    if (!supportedByText && !supportedByOcrShape) return doc;

    return {
      ...doc,
      fields: {
        ...doc.fields,
        vehicleNumber: consensusVehicle,
      },
    };
  });
}


function normalizeGstinForDisplay(value: string | undefined, field: "supplierGstin" | "buyerGstin") {
  const normalized = normalizeComparableValue(value, DEFAULT_COMPARISON_OPTIONS, field);
  return normalized && /^[0-9A-Z]{15}$/.test(normalized) ? normalized : value;
}


const GSTIN_CONSENSUS_FIELDS = ["supplierGstin", "buyerGstin"] as const;


function getGstinConsensus(documents: CaseDoc[], field: (typeof GSTIN_CONSENSUS_FIELDS)[number]) {
  const counts = new Map<string, { value: string; docIds: Set<string> }>();
  for (const doc of documents) {
    const value = normalizeGstinForDisplay(doc.fields[field], field);
    if (!value) continue;
    const current = counts.get(value) ?? { value, docIds: new Set<string>() };
    current.docIds.add(doc.id);
    counts.set(value, current);
  }

  return [...counts.values()]
    .filter((entry) => entry.docIds.size >= 2)
    .sort((left, right) => right.docIds.size - left.docIds.size)[0]?.value;
}


function visibleTextSupportsGstin(doc: CaseDoc, gstin: string) {
  return (doc.md ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").includes(gstin);
}


function isCorrectableGstinOcrValue(current: string | undefined, consensus: string) {
  if (!current || current.length !== 15 || consensus.length !== 15) return false;
  return current.slice(0, 2) === consensus.slice(0, 2) && editDistanceValue(current, consensus) <= 2;
}


const GSTIN_PARTY_NAME_FIELD = { supplierGstin: "vendorName", buyerGstin: "buyerName" } as const;


function partyNameKey(value: string | undefined) {
  return (value ?? "")
    .toLowerCase()
    .replace(/^m\s*\/\s*s\.?\s*/, "")
    .replace(/\b(private|pvt|limited|ltd|and)\b\.?/g, "")
    .replace(/[^a-z0-9]+/g, "");
}


function partyNameMatches(ownName: string, knownNames: Set<string>) {
  return [...knownNames].some((name) => name.includes(ownName) || ownName.includes(name));
}


// The packet's most common supplier/buyer GSTIN is used only to repair that same party's
// GSTIN on other documents: a near-miss OCR read, or a blank where the page shows it. A
// packet can hold several bills between different parties (a trading chain), and a page
// that merely mentions the common GSTIN (Kalika as ship-to, the middleman as buyer) is not
// evidence that its own seller or buyer is that party.
export function enrichGstinConsensusValues(documents: CaseDoc[]) {
  const consensusByField = Object.fromEntries(
    GSTIN_CONSENSUS_FIELDS.map((field) => [field, getGstinConsensus(documents, field)])
  ) as Partial<Record<(typeof GSTIN_CONSENSUS_FIELDS)[number], string>>;

  if (!Object.values(consensusByField).some(Boolean)) return documents;

  const consensusNames = Object.fromEntries(
    GSTIN_CONSENSUS_FIELDS.map((field) => {
      const consensus = consensusByField[field];
      const names = new Set(
        documents
          .filter((doc) => consensus && normalizeGstinForDisplay(doc.fields[field], field) === consensus)
          .map((doc) => partyNameKey(doc.fields[GSTIN_PARTY_NAME_FIELD[field]]))
          .filter((key) => key.length >= 4)
      );
      return [field, names];
    })
  ) as Record<(typeof GSTIN_CONSENSUS_FIELDS)[number], Set<string>>;

  return documents.map((doc) => {
    const fields = { ...doc.fields };
    let changed = false;

    for (const field of GSTIN_CONSENSUS_FIELDS) {
      const consensus = consensusByField[field];
      if (!consensus) continue;
      const current = normalizeGstinForDisplay(fields[field], field);
      if (current === consensus) continue;

      const ownName = partyNameKey(fields[GSTIN_PARTY_NAME_FIELD[field]]);
      const sameParty = ownName.length >= 4 && partyNameMatches(ownName, consensusNames[field]);
      const hasValidOwnGstin = Boolean(current && /^[0-9A-Z]{15}$/.test(current));
      if (hasValidOwnGstin) {
        // Another valid GSTIN is kept unless it is a near-miss of the common one or the
        // document names the same party (a misread of that party's GSTIN).
        if (!isCorrectableGstinOcrValue(current, consensus) && !sameParty) continue;
      } else {
        if ((ownName && !sameParty) || !visibleTextSupportsGstin(doc, consensus)) continue;
      }

      fields[field] = consensus;
      changed = true;
    }

    return changed ? { ...doc, fields } : doc;
  });
}


function normalizeEWayBillNumberForDisplay(value: string | undefined) {
  if (!value) return value;
  const digits = value.replace(/\D/g, "");
  return digits.length === 12 ? digits : value;
}


function getValidEWayBillNumber(value: string | undefined) {
  const digits = value?.replace(/\D/g, "");
  return digits && digits.length === 12 ? digits : undefined;
}


function normalizeInvoiceLikeReference(value: string | undefined) {
  const compact = value?.toUpperCase().replace(/[^A-Z0-9/-]/g, "") ?? "";
  return compact && /[A-Z]/.test(compact) && /\d/.test(compact) && compact.length >= 5 ? compact : undefined;
}


function addQualityIssue(
  issues: ExtractionQualityIssue[],
  field: FieldKey,
  originalValue: string,
  action: ExtractionQualityIssue["action"],
  reason: string,
  targetField?: FieldKey
) {
  issues.push({
    field,
    originalValue,
    action,
    ...(targetField ? { targetField } : {}),
    reason,
  });
}


function applyIdentifierQualityGuard(doc: CaseDoc): CaseDoc {
  const fields = { ...doc.fields };
  const qualityIssues = [...(doc.qualityIssues ?? [])];
  let changed = false;

  if (fields.vehicleNumber && !isValidIndianVehicleNumber(fields.vehicleNumber)) {
    const originalValue = fields.vehicleNumber;
    if (doc.type === "Weighment Slip" && isNumericOnlyIdentifier(originalValue) && !fields.weighmentNumber) {
      fields.weighmentNumber = originalValue.replace(/\D/g, "");
      addQualityIssue(
        qualityIssues,
        "vehicleNumber",
        originalValue,
        "moved",
        "Numeric-only lorry/weighment value is not a valid Indian vehicle registration.",
        "weighmentNumber"
      );
    } else {
      addQualityIssue(
        qualityIssues,
        "vehicleNumber",
        originalValue,
        "quarantined",
        "Value is not a valid Indian vehicle registration and was excluded from packet comparison."
      );
    }
    delete fields.vehicleNumber;
    changed = true;
  }

  if (fields.registrationNumber && !isValidIndianVehicleNumber(fields.registrationNumber)) {
    const originalValue = fields.registrationNumber;
    addQualityIssue(
      qualityIssues,
      "registrationNumber",
      originalValue,
      "quarantined",
      "Registration value is not a valid Indian vehicle registration and was excluded from packet comparison."
    );
    delete fields.registrationNumber;
    changed = true;
  }

  if (fields.eWayBillNumber && !getValidEWayBillNumber(fields.eWayBillNumber)) {
    const originalValue = fields.eWayBillNumber;
    const invoiceLikeReference = normalizeInvoiceLikeReference(originalValue);
    if (doc.type === "E-Way Bill" && invoiceLikeReference && !fields.referenceInvoiceNumber) {
      fields.referenceInvoiceNumber = invoiceLikeReference;
      addQualityIssue(
        qualityIssues,
        "eWayBillNumber",
        originalValue,
        "moved",
        "E-Way Bill number must be 12 digits; this value looks like a document or invoice reference.",
        "referenceInvoiceNumber"
      );
    } else {
      addQualityIssue(
        qualityIssues,
        "eWayBillNumber",
        originalValue,
        "quarantined",
        "E-Way Bill number must be 12 digits and was excluded from packet comparison."
      );
    }
    delete fields.eWayBillNumber;
    changed = true;
  }

  return changed ? { ...doc, fields, qualityIssues } : doc;
}


export function applyIdentifierQualityGuards(documents: CaseDoc[]) {
  return documents.map(applyIdentifierQualityGuard);
}


function visibleTextSupportsEWayBillNumber(doc: CaseDoc, eWayBillNumber: string) {
  return (doc.md ?? "").replace(/\D/g, "").includes(eWayBillNumber);
}


function getEWayBillNumberConsensus(documents: CaseDoc[]) {
  const counts = new Map<string, { value: string; score: number }>();

  for (const doc of documents) {
    const value = getValidEWayBillNumber(doc.fields.eWayBillNumber);
    if (!value) continue;
    const current = counts.get(value) ?? { value, score: 0 };
    current.score += doc.type === "E-Way Bill" ? 5 : 1;
    counts.set(value, current);
  }

  return [...counts.values()].sort((left, right) => right.score - left.score)[0]?.value;
}


export function enrichInvoiceEWayBillNumbers(documents: CaseDoc[]) {
  const consensus = getEWayBillNumberConsensus(documents);
  if (!consensus) return documents;

  return documents.map((doc) => {
    if (!isInvoiceDocType(doc.type)) return doc;
    const current = getValidEWayBillNumber(doc.fields.eWayBillNumber);
    if (current === consensus) return doc;
    if (current && current !== consensus) return doc;

    const irnFieldHasConsensus = getValidEWayBillNumber(doc.fields.irnNumber) === consensus;
    if (!irnFieldHasConsensus && !visibleTextSupportsEWayBillNumber(doc, consensus)) return doc;

    return {
      ...doc,
      fields: {
        ...doc.fields,
        eWayBillNumber: consensus,
      },
    };
  });
}


function normalizeCompactReferenceForDisplay(value: string | undefined) {
  if (!value) return value;
  const compact = value.toUpperCase().replace(/\s+/g, "");
  return /[A-Z]/.test(compact) && /\d/.test(compact) ? compact : value;
}


function normalizeLineItemUnitForDisplay(value: string | undefined) {
  if (!value) return value;
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (["ea", "each", "nos", "no", "nr", "number", "numbers", "pcs", "piece", "pieces", "pc"].includes(compact)) return "Nos";
  if (["kg", "kgs", "kilogram", "kilograms"].includes(compact)) return "KG";
  if (["mt", "mts", "mton", "mtons", "metricton", "metrictons", "metrictonne", "metrictonnes", "tonne", "tonnes"].includes(compact)) return "MT";
  if (["ltr", "liter", "litre", "liters", "litres"].includes(compact)) return "LTR";
  return value;
}


function cleanVisibleItemCodeCandidate(value: string, hsnSac?: string) {
  const cleaned = value
    .replace(/^[•*\-\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 80) return null;
  if (/^\*{0,2}\s*(?:item\s*)?(?:quantity|qty|unit|hsn(?:\/sac)?|sac|rate|taxable|amount|total|gst|cgst|sgst|igst|description)\s*\*{0,2}\s*:/i.test(cleaned)) return null;

  const compact = cleaned.replace(/[^A-Z0-9]/gi, "").toUpperCase();
  const hsnCompact = hsnSac?.replace(/[^A-Z0-9]/gi, "").toUpperCase();
  if (!compact || compact === hsnCompact) return null;
  if (!/\d/.test(compact)) return null;
  if (/^\d{1,2}$/.test(compact)) return null;
  if (/^\d{1,2}%$/.test(cleaned)) return null;
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(cleaned) || /^\d+\.\d{2}$/.test(cleaned)) return null;
  if (/^(?:hsn|sac|gst|qty|unit|nos|inr|rate|total|value)$/i.test(cleaned)) return null;

  return cleaned;
}


function extractVisibleItemCodesBeforeHsn(visibleText: string, hsnSac?: string) {
  const hsnCompact = hsnSac?.replace(/\D/g, "");
  if (!visibleText.trim() || !hsnCompact || hsnCompact.length < 4) return [];

  const lines = visibleText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const codes: string[] = [];

  for (const [index, line] of lines.entries()) {
    if (!line.replace(/\D/g, "").startsWith(hsnCompact)) continue;

    for (let cursor = index - 1; cursor >= Math.max(0, index - 5); cursor -= 1) {
      const candidate = cleanVisibleItemCodeCandidate(lines[cursor], hsnSac);
      if (!candidate) continue;
      codes.push(candidate);
      break;
    }
  }

  return codes;
}


function isWeakExtractedItemCode(value?: string, description?: string) {
  if (!value) return true;
  const compact = value.replace(/[^A-Z0-9]/gi, "").toUpperCase();
  if (compact.length <= 2) return true;
  if (description && compact === description.replace(/[^A-Z0-9]/gi, "").toUpperCase()) return true;
  if (/^\*{0,2}\s*(?:item\s*)?(?:quantity|qty|unit|hsn(?:\/sac)?|sac|rate|taxable|amount|total|gst|cgst|sgst|igst|description)\b/i.test(value)) return true;
  return /\b(?:guide|roller|cylinder|gas|spares?|parts?)\b/i.test(value);
}


function fillVisibleItemCodes(lineItems: CommercialLineItem[] | undefined, visibleText: string) {
  if (!lineItems?.length || !visibleText.trim()) return lineItems;

  const codesByHsn = new Map<string, string[]>();
  let changed = false;

  const next = lineItems.map((item) => {
    const hsnKey = item.hsnSac?.replace(/\D/g, "");
    if (!hsnKey) return item;

    const codes = codesByHsn.get(hsnKey) ?? extractVisibleItemCodesBeforeHsn(visibleText, item.hsnSac);
    codesByHsn.set(hsnKey, codes);
    const candidate = codes.shift();
    if (!isWeakExtractedItemCode(item.itemCode, item.description)) return item;
    if (!candidate) {
      if (!item.itemCode) return item;
      changed = true;
      const withoutItemCode = { ...item };
      delete withoutItemCode.itemCode;
      return withoutItemCode;
    }
    if (candidate === item.itemCode) return item;

    changed = true;
    return { ...item, itemCode: candidate };
  });

  return changed ? next : lineItems;
}


const WEIGHT_FIELD_KEYS: FieldKey[] = ["grossWeight", "tareWeight", "netWeight"];


function restoreVisibleDocumentDate(
  docType: DocType,
  current: string | undefined,
  visibleText: string
) {
  if (current || !visibleText.trim()) return current;
  const label =
    docType === "E-Way Bill"
      ? "(?:generated(?:\\s+date|\\s+on)|e-?way\\s+bill\\s+date)"
      : docType === "Lorry Receipt"
        ? "(?:receipt|consignment|lr)\\s+date"
        : docType === "Weighment Slip"
          ? "(?:weighment\\s+)?date(?:\\s*\\/\\s*time)?"
          : null;
  if (!label) return current;
  return visibleText.match(new RegExp(`\\b${label}\\s*[:#-]?\\s*(${EWAY_DATE_PATTERN})`, "i"))?.[1]?.trim();
}


function restoreVisibleWeightUnit(
  field: FieldKey,
  value: string | undefined,
  visibleText: string
) {
  if (!value || /\b(?:kg|kgs?|m\.?t\.?s?\.?|metric\s*ton(?:ne)?s?|tonnes?|tons?)\b/i.test(value)) return value;
  const numeric = parseLooseNumber(value);
  if (numeric === null) return value;

  const label = field === "grossWeight" ? "gross" : field === "tareWeight" ? "tare" : "(?:net|declared)";
  const labelled = new RegExp(`${label}\\s*(?:weight)?[^\\d]{0,30}([\\d,.]+)\\s*(kg|kgs?|m\\.?t\\.?s?\\.?|metric\\s*ton(?:ne)?s?|tonnes?|tons?)`, "i");
  const labelledMatch = visibleText.match(labelled);
  if (labelledMatch && numbersClose(parseLooseNumber(labelledMatch[1]) ?? Number.NaN, numeric)) {
    return `${value.trim()} ${labelledMatch[2].toUpperCase().replace(/\.$/, "")}`;
  }

  const candidates = [...visibleText.matchAll(/([\d,.]+)\s*(kg|kgs?|m\.?t\.?s?\.?|metric\s*ton(?:ne)?s?|tonnes?|tons?)\b/gi)];
  const match = candidates.find((candidate) => numbersClose(parseLooseNumber(candidate[1]) ?? Number.NaN, numeric));
  return match ? `${value.trim()} ${match[2].toUpperCase().replace(/\.$/, "")}` : value;
}


function normalizeLineItemDisplayFields(lineItems: CommercialLineItem[] | undefined, visibleText = "") {
  if (!lineItems?.length) return lineItems;

  const withVisibleCodes = fillVisibleItemCodes(lineItems, visibleText) ?? lineItems;
  let changed = false;
  const normalized = withVisibleCodes.map((item) => {
    const unit = normalizeLineItemUnitForDisplay(item.unit);
    if (!unit || unit === item.unit) return item;
    changed = true;
    return { ...item, unit };
  });

  return changed || withVisibleCodes !== lineItems ? normalized : lineItems;
}


export function normalizeIdentifierDisplayFields(documents: CaseDoc[]) {
  return documents.map((doc) => {
    const fields = { ...doc.fields };
    const visibleText = getVisibleTextFromMarkdown(doc.md);
    let changed = false;

    const supplierGstin = normalizeGstinForDisplay(fields.supplierGstin, "supplierGstin");
    if (supplierGstin && supplierGstin !== fields.supplierGstin) {
      fields.supplierGstin = supplierGstin;
      changed = true;
    }

    const buyerGstin = normalizeGstinForDisplay(fields.buyerGstin, "buyerGstin");
    if (buyerGstin && buyerGstin !== fields.buyerGstin) {
      fields.buyerGstin = buyerGstin;
      changed = true;
    }

    if (
      isPurchaseOrderDocType(doc.type) &&
      fields.supplierGstin &&
      fields.buyerGstin &&
      normalizePacketValue(fields.supplierGstin, "supplierGstin") === normalizePacketValue(fields.buyerGstin, "buyerGstin")
    ) {
      delete fields.supplierGstin;
      changed = true;
    }

    if (isInvoiceDocType(doc.type) && fields.invoiceNumber) {
      for (const field of PO_NUMBER_FIELD_KEYS) {
        if (
          fields[field] &&
          normalizePacketValue(fields[field], field) === normalizePacketValue(fields.invoiceNumber, "invoiceNumber")
        ) {
          delete fields[field];
          changed = true;
        }
      }
    }

    const eWayBillNumber = normalizeEWayBillNumberForDisplay(fields.eWayBillNumber);
    if (eWayBillNumber && eWayBillNumber !== fields.eWayBillNumber) {
      fields.eWayBillNumber = eWayBillNumber;
      changed = true;
    }

    for (const field of PO_NUMBER_FIELD_KEYS) {
      const reference = normalizeCompactReferenceForDisplay(fields[field]);
      if (reference && reference !== fields[field]) {
        fields[field] = reference;
        changed = true;
      }
    }

    const vehicleNumber = normalizeVehicleNumberForDisplay(fields.vehicleNumber);
    if (vehicleNumber && vehicleNumber !== fields.vehicleNumber) {
      fields.vehicleNumber = vehicleNumber;
      changed = true;
    }

    const registrationNumber = normalizeVehicleNumberForDisplay(fields.registrationNumber);
    if (registrationNumber && registrationNumber !== fields.registrationNumber) {
      fields.registrationNumber = registrationNumber;
      changed = true;
    }

    for (const field of WEIGHT_FIELD_KEYS) {
      const restored = restoreVisibleWeightUnit(field, fields[field], visibleText);
      if (restored && restored !== fields[field]) {
        fields[field] = restored;
        changed = true;
      }
    }

    const fieldsWithPoReference = applyInvoicePoReferenceFallback(fields, doc.type, visibleText);
    if (fieldsWithPoReference !== fields) {
      Object.assign(fields, fieldsWithPoReference);
      changed = true;
    }

    const documentDate = restoreVisibleDocumentDate(doc.type, fields.documentDate, visibleText);
    if (documentDate && documentDate !== fields.documentDate) {
      fields.documentDate = documentDate;
      changed = true;
    }

    const lineItems = normalizeLineItemDisplayFields(doc.lineItems, visibleText);
    if (lineItems !== doc.lineItems) {
      changed = true;
    }

    return changed ? { ...doc, fields, lineItems } : doc;
  });
}
