import { readStoredLineItems } from "@/lib/line-items";
import { normalizeGstin, weightToKilograms } from "@autodealer/shared/lib/purchase-voucher";
import {
  fieldsOf,
  issue,
  isValidIsoDate,
  moneyPaise,
  normalizeKey,
  parseDate,
  text,
  type PurchaseInvoiceCandidate,
  type PurchasePostingDocumentInput,
  type PurchasePostingIssue,
  type PurchasePostingReview,
} from "./types";

const PACKET_WEIGHT_TOLERANCE = 0.01;
const PACKET_EWAY_DATE_TOLERANCE_DAYS = 3;

const formatRupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const vehicleKey = (value: unknown) => text(value).toUpperCase().replace(/[^A-Z0-9]/g, "");

export function invoiceIdentity(document: PurchasePostingDocumentInput) {
  const f = fieldsOf(document);
  const invNo = normalizeKey(f.invoiceNumber || f.referenceInvoiceNumber);
  const supplier = normalizeGstin(f.supplierGstin) || normalizeKey(f.vendorName);
  const buyer = normalizeGstin(f.buyerGstin) || normalizeKey(f.buyerName);
  return invNo && (supplier || buyer)
    ? `${invNo}:${supplier}:${buyer}:${parseDate(f.invoiceDate || f.documentDate)}:${moneyPaise(f.totalAmount)}`
    : `document:${document.id}`;
}

function invoiceCompleteness(document: PurchasePostingDocumentInput) {
  return Object.values(fieldsOf(document)).filter((v) => text(v)).length +
    readStoredLineItems(document.extracted_fields).length * 10 +
    Math.min(10, Math.floor(text(document.markdown).length / 500));
}

export function getCanonicalInvoiceDocuments(documents: PurchasePostingDocumentInput[]) {
  const byIdentity = new Map<string, PurchasePostingDocumentInput>();
  for (const doc of documents.filter((d) => /invoice/i.test(d.document_type))) {
    const key = invoiceIdentity(doc);
    const cur = byIdentity.get(key);
    if (!cur || invoiceCompleteness(doc) > invoiceCompleteness(cur)) byIdentity.set(key, doc);
  }
  return Array.from(byIdentity.values());
}

function partyKeys(gstin: unknown, name: unknown) {
  const keys: string[] = [];
  const g = normalizeGstin(gstin);
  if (g.length === 15) keys.push(`gstin:${g}`);
  const n = text(name).toLowerCase().replace(/^m\s*\/\s*s\.?\s*/, "").replace(/\b(private|pvt|limited|ltd)\b\.?/g, "").replace(/[^a-z0-9]+/g, "");
  if (n.length >= 4) keys.push(`name:${n}`);
  return keys;
}

function findUpstreamChainBills(invoices: PurchasePostingDocumentInput[], activeCompanyGstin: string) {
  const links = new Map<string, "party" | "vehicle">();
  if (!activeCompanyGstin) return links;
  const companyFacing = invoices.filter((d) => normalizeGstin(fieldsOf(d).buyerGstin) === activeCompanyGstin);
  if (!companyFacing.length) return links;

  const chainSellers = new Set(companyFacing.flatMap((d) => partyKeys(fieldsOf(d).supplierGstin, fieldsOf(d).vendorName)));
  let added = true;
  while (added) {
    added = false;
    for (const doc of invoices) {
      if (links.has(doc.id) || companyFacing.includes(doc)) continue;
      const f = fieldsOf(doc);
      if (!partyKeys(f.buyerGstin, f.buyerName).some((k) => chainSellers.has(k))) continue;
      links.set(doc.id, "party");
      for (const k of partyKeys(f.supplierGstin, f.vendorName)) chainSellers.add(k);
      added = true;
    }
  }
  const companyVehicles = new Set(companyFacing.map((d) => vehicleKey(fieldsOf(d).vehicleNumber)).filter(Boolean));
  for (const doc of invoices) {
    if (links.has(doc.id) || companyFacing.includes(doc)) continue;
    const f = fieldsOf(doc);
    const veh = vehicleKey(f.vehicleNumber);
    if (partyKeys(f.buyerGstin, f.buyerName).length === 0 && veh && companyVehicles.has(veh)) links.set(doc.id, "vehicle");
  }
  return links;
}

export function getPurchaseInvoiceCandidates(
  documents: PurchasePostingDocumentInput[],
  companyGstin?: string | null
): PurchaseInvoiceCandidate[] {
  const canonical = getCanonicalInvoiceDocuments(documents);
  const activeGstin = normalizeGstin(companyGstin);
  const upstream = findUpstreamChainBills(canonical, activeGstin);

  return canonical.map((doc) => {
    const f = fieldsOf(doc);
    const supplierGstin = normalizeGstin(f.supplierGstin);
    const buyerGstin = normalizeGstin(f.buyerGstin);
    const isKalikaFacing = Boolean(activeGstin && buyerGstin === activeGstin);
    const upstreamLink = isKalikaFacing ? undefined : upstream.get(doc.id);
    const isMotherBill = Boolean(upstreamLink);
    return {
      documentId: doc.id,
      invoiceNumber: text(f.invoiceNumber || f.referenceInvoiceNumber),
      invoiceDate: parseDate(f.invoiceDate || f.documentDate),
      supplierName: text(f.vendorName || f.supplierName),
      supplierGstin,
      buyerName: text(f.buyerName),
      buyerGstin,
      sourceFileName: doc.source_file_name,
      role: isKalikaFacing ? "kalika_facing" : isMotherBill ? "mother_bill" : "other",
      recommended: isKalikaFacing,
      reason: isKalikaFacing
        ? "Billed to the active Tally company"
        : upstreamLink === "vehicle"
          ? "Earlier bill in the same consignment (same vehicle); its buyer could not be read"
          : isMotherBill
            ? "Upstream mother bill; its buyer becomes the seller on another invoice"
            : "Buyer does not match the active Tally company",
    };
  });
}

export function selectPurchaseInvoice(
  canonicalInvoices: PurchasePostingDocumentInput[],
  invoiceCandidates: PurchaseInvoiceCandidate[],
  companyGstin?: string | null,
  requestedDocumentId?: string
) {
  const recommended = invoiceCandidates.filter((c) => c.recommended);
  const identifiedCompany = normalizeGstin(companyGstin);
  const missingCompanyInvoice = identifiedCompany && !recommended.length &&
    invoiceCandidates.every((c) => c.buyerGstin && c.buyerGstin !== identifiedCompany);
  const requested = invoiceCandidates.find((c) => c.documentId === requestedDocumentId);

  const refs = new Set<string>();
  const conflictingCopies = canonicalInvoices.some((doc) => {
    const f = fieldsOf(doc);
    const num = normalizeKey(f.invoiceNumber || f.referenceInvoiceNumber);
    const date = parseDate(f.invoiceDate || f.documentDate);
    const sup = normalizeGstin(f.supplierGstin) || normalizeKey(f.vendorName);
    if (!num || !sup) return false;
    const year = date ? Number(date.slice(0, 4)) - Number(Number(date.slice(5, 7)) < 4) : "";
    const key = JSON.stringify([sup, num, year]);
    if (refs.has(key)) return true;
    refs.add(key);
    return false;
  });

  let selectedCandidate: PurchaseInvoiceCandidate | null = null;
  if (!missingCompanyInvoice) {
    if (requested) {
      if (!identifiedCompany || !requested.buyerGstin || requested.recommended) selectedCandidate = requested;
    } else if (!conflictingCopies && recommended.length === 1) {
      selectedCandidate = recommended[0];
    } else if (canonicalInvoices.length === 1) {
      selectedCandidate = invoiceCandidates[0];
    }
  }
  return { selectedCandidate, missingCompanyInvoice, conflictingCopies };
}

export function packetConsistencyWarnings(
  review: PurchasePostingReview,
  documents: PurchasePostingDocumentInput[]
): PurchasePostingIssue[] {
  const warnings: PurchasePostingIssue[] = [];
  const invoiceNumber = normalizeKey(review.invoiceNumber);
  const ewayBills = documents.filter((d) => /e-?way\s*bill/i.test(d.document_type));
  const matchingEway = ewayBills.filter((d) => invoiceNumber && normalizeKey(fieldsOf(d).referenceInvoiceNumber) === invoiceNumber);

  if (ewayBills.length > 0 && matchingEway.length === 0) {
    warnings.push(issue(
      "PACKET_EWAY_REFERENCE_MISSING",
      "No e-way bill quotes this invoice",
      `The packet has ${ewayBills.length} e-way bill${ewayBills.length === 1 ? "" : "s"}, but none quotes invoice ${review.invoiceNumber}. Check the invoice number.`,
      "invoice"
    ));
  }

  const invoiceTotal = moneyPaise(review.invoiceTotal);
  const eway = matchingEway.find((d) => {
    const total = moneyPaise(fieldsOf(d).totalAmount);
    return total !== null && invoiceTotal !== null && Math.abs(total - invoiceTotal) <= 100;
  }) ?? matchingEway[0];

  if (eway) {
    const ef = fieldsOf(eway);
    const ewayTotal = moneyPaise(ef.totalAmount);
    if (ewayTotal !== null && invoiceTotal !== null && Math.abs(ewayTotal - invoiceTotal) > 100) {
      warnings.push({
        ...issue("PACKET_EWAY_TOTAL_MISMATCH", "Invoice total differs from the e-way bill",
          `The invoice total is ${formatRupees(invoiceTotal)}, but the e-way bill for this invoice says ${formatRupees(ewayTotal)}.`, "invoice"),
        requiresAcknowledgement: true,
      });
    }
    const ewayDate = parseDate(ef.documentDate);
    if (isValidIsoDate(ewayDate) && isValidIsoDate(review.invoiceDate)) {
      const days = Math.abs(Date.parse(`${ewayDate}T00:00:00Z`) - Date.parse(`${review.invoiceDate}T00:00:00Z`)) / 86_400_000;
      if (days > PACKET_EWAY_DATE_TOLERANCE_DAYS) {
        warnings.push({
          ...issue("PACKET_EWAY_DATE_MISMATCH", "Invoice date differs from the e-way bill",
            `The invoice is dated ${review.invoiceDate}, but its e-way bill was generated on ${ewayDate}.`, "invoice"),
          requiresAcknowledgement: true,
        });
      }
    }
    const ewayVeh = vehicleKey(ef.vehicleNumber);
    const invVeh = vehicleKey(review.vehicleNumber);
    if (ewayVeh && invVeh && ewayVeh !== invVeh) {
      warnings.push(issue("PACKET_EWAY_VEHICLE_MISMATCH", "Vehicle differs from the e-way bill",
        `The invoice vehicle is ${review.vehicleNumber}, but the e-way bill shows ${text(ef.vehicleNumber)}.`, "invoice"));
    }
  }

  const lineWeights = review.lines.map((l) => weightToKilograms(l.quantity, l.unit));
  const invoiceKg = lineWeights.length > 0 && lineWeights.every((v) => v !== null)
    ? lineWeights.reduce<number>((t, v) => t + (v ?? 0), 0)
    : null;
  const packetWeights = documents
    .filter((d) => /weigh|lorry/i.test(d.document_type))
    .map((d) => weightToKilograms(fieldsOf(d).netWeight, ""))
    .filter((v): v is number => v !== null);
  if (invoiceKg && packetWeights.length > 0 && !packetWeights.some((w) => Math.abs(w - invoiceKg) <= invoiceKg * PACKET_WEIGHT_TOLERANCE)) {
    const shown = Array.from(new Set(packetWeights.map((w) => `${w.toLocaleString("en-IN")} kg`))).slice(0, 3);
    warnings.push({
      ...issue("PACKET_WEIGHT_MISMATCH", "Invoice quantity differs from the weighbridge and LR",
        `The invoice lines add up to ${invoiceKg.toLocaleString("en-IN")} kg, but the weighbridge slips and lorry receipts show ${shown.join(", ")}. Check for a missing or repeated item line.`, "line"),
      requiresAcknowledgement: true,
    });
  }
  return warnings;
}
