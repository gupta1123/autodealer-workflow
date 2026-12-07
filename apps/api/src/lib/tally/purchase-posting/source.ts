import { invoiceArtefactIndices, readStoredLineItems, recoverPrintedTonneLine } from "@/lib/line-items";
import { extractInvoiceCommercialFieldsFromText } from "@/lib/invoice-commercial-fields";
import type { CommercialLineItem } from "@/types/pipeline";
import {
  calculateLineTaxablePaise,
  GST_STATE_NAMES,
  normalizeGstin,
  normalizeHsn,
} from "@autodealer/shared/lib/purchase-voucher";
import { invoiceIdentity } from "./candidates";
import {
  fieldsOf,
  formatPaise,
  isValidIsoDate,
  materialFromHsn,
  MAX_ROUND_OFF_PAISE,
  moneyPaise,
  normalizeKey,
  parseDate,
  sum,
  text,
  TOTAL_TOLERANCE_PAISE,
  type PurchaseEwayBill,
  type PurchasePostingDocumentInput,
  type PurchasePostingSource,
  type PurchasePostingSourceLine,
} from "./types";

const STATE_NAMES = Object.values(GST_STATE_NAMES);
const FREIGHT_ROW_PATTERN = /\b(?:freight|cartage|carriage|lorry\s+hire|transport(?:ation)?|transpotation|transprot)\b/i;

const supportingRef = (doc: PurchasePostingDocumentInput) => {
  const f = fieldsOf(doc);
  return text(f.referenceInvoiceNumber || f.invoiceNumber);
};

function documentTaxablePaise(doc: PurchasePostingDocumentInput) {
  const f = fieldsOf(doc);
  const declared = moneyPaise(f.totalTaxableAmount || f.subtotal);
  if (declared !== null && declared > 0) return declared;
  const fromLines = sum(readStoredLineItems(doc.extracted_fields).map((l) => moneyPaise(l.taxableAmount)));
  return fromLines > 0 ? fromLines : null;
}

export function findLinkedLineSource(invoice: PurchasePostingDocumentInput, documents: PurchasePostingDocumentInput[]) {
  if (readStoredLineItems(invoice.extracted_fields).length > 0) return null;
  const inv = fieldsOf(invoice);
  const invNo = normalizeKey(inv.invoiceNumber || inv.referenceInvoiceNumber);
  const supGstin = normalizeGstin(inv.supplierGstin);
  const buyGstin = normalizeGstin(inv.buyerGstin);
  const invTaxable = documentTaxablePaise(invoice);
  if (!invNo || !supGstin || invTaxable === null) return null;

  const candidates = documents.filter((doc) => {
    if (doc.id === invoice.id || !/(e-?way\s*bill|delivery\s*(challan|note))/i.test(doc.document_type)) return false;
    if (readStoredLineItems(doc.extracted_fields).length === 0) return false;
    const f = fieldsOf(doc);
    const candBuyer = normalizeGstin(f.buyerGstin);
    const candTax = documentTaxablePaise(doc);
    return normalizeKey(supportingRef(doc)) === invNo &&
      normalizeGstin(f.supplierGstin) === supGstin &&
      (!buyGstin || !candBuyer || candBuyer === buyGstin) &&
      candTax !== null && Math.abs(candTax - invTaxable) <= TOTAL_TOLERANCE_PAISE;
  });
  return candidates.length === 1 ? candidates[0] : null;
}

export function linkedInvoiceDate(invoice: PurchasePostingDocumentInput, documents: PurchasePostingDocumentInput[]) {
  const f = fieldsOf(invoice);
  const invNo = normalizeKey(f.invoiceNumber || f.referenceInvoiceNumber);
  if (!invNo) return "";
  const linked = documents.filter((d) => d.id !== invoice.id && normalizeKey(supportingRef(d)) === invNo);
  const datesFrom = (pattern: RegExp) => Array.from(new Set(
    linked.filter((d) => pattern.test(d.document_type))
      .map((d) => { const df = fieldsOf(d); return parseDate(df.referenceInvoiceDate || df.invoiceDate || df.documentDate); })
      .filter(isValidIsoDate)
  ));
  const ewayDates = datesFrom(/e-?way\s*bill/i);
  if (ewayDates.length === 1) return ewayDates[0];
  const other = datesFrom(/delivery\s*(challan|note)|weighment\s*slip/i);
  return other.length === 1 ? other[0] : "";
}

function packetVehicleNumber(invoice: PurchasePostingDocumentInput, documents: PurchasePostingDocumentInput[]) {
  const unique = Array.from(new Set(documents.flatMap((doc) => {
    const f = fieldsOf(doc);
    const val = text(f.vehicleNumber || f.registrationNumber || extractInvoiceCommercialFieldsFromText(doc.markdown).vehicleNumber)
      .toUpperCase().replace(/[^A-Z0-9]/g, "");
    return /^[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{3,4}$/.test(val) ? [val] : [];
  })));
  if (unique.length === 1) return unique[0];
  const f = fieldsOf(invoice);
  return text(f.vehicleNumber || f.registrationNumber || extractInvoiceCommercialFieldsFromText(invoice.markdown).vehicleNumber)
    .toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function sourceLine(documentId: string, item: CommercialLineItem, index: number): PurchasePostingSourceLine {
  const hsn = normalizeHsn(item.hsnSac);
  const material = materialFromHsn(hsn);
  const quantity = text(item.quantity);
  const rate = text(item.netRate || item.rate);
  const taxableAmount = text(item.taxableAmount) || formatPaise(calculateLineTaxablePaise({ quantity, rate }));
  return {
    lineId: `${documentId}:${index + 1}`,
    description: text(item.description),
    hsn,
    quantity,
    unit: text(item.unit),
    rate,
    taxableAmount,
    taxRate: text(item.taxRate),
    stockItemName: material.suggestedStockItem,
    purchaseLedgerName: "",
    godownName: "",
    batchName: "",
    material: material.material,
    materialLabel: material.label,
    invoiceCgstAmount: text(item.cgstAmount),
    invoiceSgstAmount: text(item.sgstAmount),
    invoiceIgstAmount: text(item.igstAmount),
    invoiceTaxAmount: text(item.taxAmount),
    sourcePage: typeof item.sourcePage === "number" ? item.sourcePage : null,
  };
}

function packetInventoryText(invoice: PurchasePostingDocumentInput, documents: PurchasePostingDocumentInput[], kind: "godown" | "batch") {
  const usable = (v: unknown) => { const c = text(v); return /^(?:not\s+(?:stated|applicable|available)|none|n\/?a|nil|-+)$/i.test(c) ? "" : c; };
  const fieldNames = kind === "godown" ? ["godownName", "godown", "warehouseName", "warehouse", "storageLocation"] : ["batchName", "batchNumber", "batchNo", "lotNumber"];
  const label = kind === "godown" ? "(?:godown|warehouse|storage(?:\\s*\\/\\s*delivery)?\\s+location)" : "(?:batch(?:\\s+(?:name|number|no\\.?))?|lot(?:\\s+(?:number|no\\.?))?)";
  const identity = invoiceIdentity(invoice);
  const multi = documents.some((d) => /invoice/i.test(d.document_type) && invoiceIdentity(d) !== identity);
  const candidates = documents.flatMap((doc) => {
    if (multi && invoiceIdentity(doc) !== identity) return [];
    const f = fieldsOf(doc);
    for (const key of fieldNames) { const v = usable(f[key]); if (v) return [v]; }
    const hay = [text(f.termsAndConditions), String(doc.markdown ?? "")].filter(Boolean).join("\n");
    const m = hay.match(new RegExp(`\\b${label}\\s*(?:name\\s*)?(?:[:\\-]\\s*|\\s+)([a-z0-9][a-z0-9 ._()/&-]{1,79}?)(?=\\s*(?:;|\\n|\\||\\*\\*|supplier\\s+batch|commercial\\s+classification|delivery\\s+mode|inspection|document\\s+value|$))`, "i"));
    const v = usable(m?.[1]);
    return v ? [v] : [];
  });
  const unique = Array.from(new Set(candidates.map(normalizeKey)));
  return unique.length === 1 ? (candidates.find((v) => normalizeKey(v) === unique[0]) ?? "") : "";
}

function invoiceRoundOffAmount(
  fields: Record<string, unknown>,
  commercial: ReturnType<typeof extractInvoiceCommercialFieldsFromText>,
  lines: PurchasePostingSourceLine[]
) {
  const total = moneyPaise(fields.totalAmount);
  for (const cand of [fields.roundOffAmount, commercial.roundOffAmount]) {
    const amount = moneyPaise(cand);
    if (amount !== null && Math.abs(amount) <= MAX_ROUND_OFF_PAISE && (total === null || Math.abs(amount - total) > TOTAL_TOLERANCE_PAISE)) {
      return formatPaise(amount);
    }
  }
  const taxable = moneyPaise(fields.totalTaxableAmount ?? fields.subtotal) ?? sum(lines.map((l) => moneyPaise(l.taxableAmount)));
  const tax = moneyPaise(fields.taxAmount) ?? moneyPaise(commercial.taxAmount);
  if (total === null || taxable === null || tax === null) return "";
  const freight = moneyPaise(fields.freightAmount) ?? moneyPaise(commercial.freightAmount) ?? 0;
  const tcs = moneyPaise(fields.tcsAmount) ?? moneyPaise(commercial.tcsAmount) ?? 0;
  const typedWh = sum([
    moneyPaise(fields.tds194qAmount) ?? moneyPaise(commercial.tds194qAmount),
    moneyPaise(fields.transportTdsAmount) ?? moneyPaise(commercial.transportTdsAmount),
    moneyPaise(fields.cgstTdsAmount) ?? moneyPaise(commercial.cgstTdsAmount),
    moneyPaise(fields.sgstTdsAmount) ?? moneyPaise(commercial.sgstTdsAmount),
    moneyPaise(fields.igstTdsAmount) ?? moneyPaise(commercial.igstTdsAmount),
  ]);
  const genericWh = typedWh === 0 ? (moneyPaise(fields.tdsAmount) ?? moneyPaise(commercial.tdsAmount) ?? 0) : 0;
  const derived = total - taxable - freight - tax - tcs + typedWh + genericWh;
  return Math.abs(derived) <= MAX_ROUND_OFF_PAISE ? formatPaise(derived) : "";
}

function isFreightChargeRow(item: CommercialLineItem, line: PurchasePostingSourceLine) {
  if (!((moneyPaise(line.taxableAmount) ?? 0) > 0)) return false;
  const qty = Number(String(line.quantity).replace(/,/g, ""));
  const hasQty = Number.isFinite(qty) && qty > 0;
  const hasTransportSac = /^996[57]/.test(line.hsn);
  if (hasTransportSac && !hasQty) return true;
  if (!FREIGHT_ROW_PATTERN.test(`${text(item.description)} ${text(item.rawText)}`)) return false;
  return !hasQty || hasTransportSac;
}

const stateInText = (value: string) => {
  const compact = value.toLowerCase().replace(/[^a-z]/g, "");
  return STATE_NAMES.find((s) => compact.includes(s.toLowerCase().replace(/[^a-z]/g, ""))) ?? "";
};

function splitEwayAddress(address: string) {
  const pincode = address.match(/\b(\d{6})\b(?!.*\b\d{6}\b)/)?.[1] ?? "";
  const state = stateInText(address);
  const parts = address.split(",").map((p) => p.replace(/-?\s*\d{6}\s*$/, "").trim()).filter(Boolean);
  const place = [...parts].reverse().find((p) => !stateInText(p) && /^[A-Za-z .]{3,40}$/.test(p)) ?? "";
  return { pincode, state, place: place.replace(/\s+/g, " ") };
}

export function emptyEwayBill(): PurchaseEwayBill {
  return { record: false, number: "", date: "", fromAddress: "", fromPlace: "", fromPincode: "", fromState: "", toPlace: "", toPincode: "", toState: "", transportMode: "", vehicleNumber: "", distanceKm: "" };
}

export function printedEwayNumber(doc: PurchasePostingDocumentInput) {
  const f = fieldsOf(doc);
  const printed = text(doc.markdown).match(/\be[- ]?way(?:\s+bill)?\s*(?:no\.?|number)?[ *:.-]*(\d{4}[ ]?\d{4}[ ]?\d{4})(?!\d)/i)?.[1];
  const nums = [f.eWayBillNumber, f.ewayBillNumber, printed].map((v) => text(v).replace(/\s/g, ""));
  return nums.find((v) => /^\d{12}$/.test(v)) || nums.find(Boolean) || "";
}

function packetEwayBill(invoice: PurchasePostingDocumentInput, documents: PurchasePostingDocumentInput[]): PurchaseEwayBill | null {
  const inv = fieldsOf(invoice);
  const ref = normalizeKey(inv.invoiceNumber || inv.referenceInvoiceNumber);
  const invNum = printedEwayNumber(invoice);
  const matches = documents.filter((doc) => {
    if (!/e[- ]?way\s*bill/i.test(doc.document_type)) return false;
    const o = fieldsOf(doc);
    const otherRef = normalizeKey(o.referenceInvoiceNumber);
    if (otherRef && otherRef !== ref) return false;
    if (o.supplierGstin && inv.supplierGstin && normalizeGstin(o.supplierGstin) !== normalizeGstin(inv.supplierGstin)) return false;
    if (o.buyerGstin && inv.buyerGstin && normalizeGstin(o.buyerGstin) !== normalizeGstin(inv.buyerGstin)) return false;
    return Boolean((ref && otherRef === ref) || (invNum && printedEwayNumber(doc) === invNum));
  });
  const bill = matches.find((d) => invNum && printedEwayNumber(d) === invNum) ?? (matches.length === 1 ? matches[0] : undefined);
  const f = bill ? fieldsOf(bill) : {};
  const number = (bill && printedEwayNumber(bill)) || invNum;
  if (!number) return null;

  const invText = String(invoice.markdown ?? "").split("## Visible Text").pop() ?? "";
  const pageText = bill ? text(bill.markdown) : "";
  const vehicle = text(f.vehicleNumber || inv.vehicleNumber).replace(/[^a-z0-9]/gi, "").toUpperCase();
  const sameVehOther = documents.some((d) => /invoice/i.test(d.document_type) && invoiceIdentity(d) !== invoiceIdentity(invoice) && normalizeKey(fieldsOf(d).vehicleNumber) === normalizeKey(vehicle));
  const receipts = documents.filter((d) => {
    if (!/lorry receipt/i.test(d.document_type) || !vehicle) return false;
    const r = fieldsOf(d);
    return normalizeKey(r.vehicleNumber) === normalizeKey(vehicle) && (r.referenceInvoiceNumber ? normalizeKey(r.referenceInvoiceNumber) === ref : !sameVehOther);
  });
  const receipt = receipts.length === 1 ? fieldsOf(receipts[0]) : {};
  const fromAddress = text(f.dispatchFrom || inv.dispatchFrom);
  const shipBlock = invText.match(/(?:consignee\s*\(ship to\)|name & address of consignee\s*\(shipped to\))[^\S\n]*\n([^\n]+)\n([\s\S]{4,240}?)(?=\n(?:GSTIN|State Name|Maharashtra, Code|Buyer\s*\(|Place of Supply))/i);
  const printedAddr = shipBlock && !/invoice no|dispatch doc|delivery note|order no|dated|payment|GSTIN/i.test(shipBlock[1] + shipBlock[2]) ? shipBlock[2].trim() : "";
  const rawTo = String(f.shipTo || inv.shipTo || printedAddr);
  const from = splitEwayAddress(fromAddress);
  const to = splitEwayAddress(rawTo.replace(/\n+/g, ", "));
  const dateLabel = /\b(?:e[- ]?way\s*bill|ewb)\s*(?:generation\s*)?date\b[ *:.\t-]*(\d{1,4}[-/. ](?:[a-z]{3,9}|\d{1,2})[-/. ,]+\d{2,4})/i;
  const dates = [f.eWayBillDate, f.documentDate];
  if (!invNum || number === invNum) dates.push(inv.eWayBillDate, inv.ewayBillDate, invText.match(dateLabel)?.[1]);
  const modePat = /\b(?:mode(?: of transport)?\s*[:\s]+|by\s+)(road|rail|air|ship)\b/i;
  const mode = text(f.transportMode || pageText.match(modePat)?.[1] || inv.transportMode || invText.match(modePat)?.[1] || (receipts.length === 1 ? "road" : "")).toLowerCase();
  const modes: Record<string, string> = { road: "1 - Road", rail: "2 - Rail", air: "3 - Air", ship: "4 - Ship" };
  const fromGstin = normalizeGstin(f.supplierGstin || inv.supplierGstin);
  const printedConsGstin = printedAddr && shipBlock && invText.slice((shipBlock.index ?? 0) + shipBlock[0].length).match(/^\s*GSTIN(?:\/UIN)?\s*:\s*(\d{2}[A-Z0-9]{13})\b/i)?.[1];
  const toGstin = normalizeGstin(f.buyerGstin || inv.shipToGstin || printedConsGstin || inv.buyerGstin);
  const receiptDate = parseDate(f.transportDocumentDate || inv.transportDocumentDate || receipt.documentDate);
  const invDate = parseDate(inv.documentDate || inv.invoiceDate);

  return {
    record: true, number, date: dates.map(parseDate).find(isValidIsoDate) ?? "",
    fromAddress, toAddress: text(rawTo),
    fromName: text(f.vendorName || inv.vendorName), fromGstin,
    fromRegisteredState: GST_STATE_NAMES[fromGstin.slice(0, 2)] || "",
    toName: text(f.buyerName || inv.shipToName || (printedAddr && shipBlock?.[1]) || inv.buyerName),
    toGstin, toRegisteredState: GST_STATE_NAMES[toGstin.slice(0, 2)] || "",
    subType: text(f.subType || pageText.match(/\btype\s*:\s*(?:inward|outward)\s*-\s*(supply)\b/i)?.[1]),
    transporterId: text(f.transporterId || inv.transporterId || receipt.transporterId),
    transportDocumentDate: isValidIsoDate(receiptDate) && (!isValidIsoDate(invDate) || receiptDate >= invDate) ? receiptDate : "",
    fromPlace: from.place, fromPincode: from.pincode, fromState: from.state,
    toPlace: to.place, toPincode: to.pincode, toState: to.state,
    transportMode: modes[mode] ?? "", vehicleNumber: vehicle,
    distanceKm: pageText.match(/approx\.?\s*distance\s*:?\s*(\d{1,4})\s*km/i)?.[1] ?? "",
    transporterName: text(f.transporterName || inv.transporterName || receipt.transporterName),
    transportDocumentNumber: text(f.transportDocumentNumber || inv.lorryReceiptNumber || receipt.lorryReceiptNumber),
  };
}

export function buildSource(
  document: PurchasePostingDocumentInput,
  lineSource: PurchasePostingDocumentInput = document,
  documents: PurchasePostingDocumentInput[] = [document]
): PurchasePostingSource {
  const fields = fieldsOf(document);
  const commercial = extractInvoiceCommercialFieldsFromText(document.markdown);
  const stored = readStoredLineItems(lineSource.extracted_fields);
  const recovered = lineSource.id === document.id ? recoverPrintedTonneLine(stored, fields, document.markdown ?? "") : null;
  const itemRows = (recovered ? [recovered] : stored).map((item, i) => ({
    item,
    line: { ...sourceLine(lineSource.id, item, i), ...(recovered ? { printedTonneRateConfirmed: true } : {}) },
  }));
  const pages: string[] = [];
  for (const sec of (lineSource.markdown ?? "").matchAll(/^### Page (\d+)[^\S\n]*\n([\s\S]*?)(?=^### Page \d+|(?![\s\S]))/gm)) {
    const p = Number(sec[1]);
    if (p >= 1 && p <= 1000) pages[p - 1] = sec[2];
  }
  const artefacts = invoiceArtefactIndices(itemRows.map((r) => r.item), fields.totalTaxableAmount || fields.subtotal, Array.from(pages, (p) => p ?? ""));
  const validRows = itemRows.filter((_, i) => !artefacts.has(i));
  const freightRows = validRows.filter(({ item, line }) => isFreightChargeRow(item, line));
  const lines = validRows.filter((r) => !freightRows.includes(r)).map(({ line }) => line);
  const freightFromRows = sum(freightRows.map(({ line }) => moneyPaise(line.taxableAmount)));
  const printedTax = moneyPaise(fields.taxAmount);
  const printedRoundOff = moneyPaise(fields.roundOffAmount);
  const splitTaxes = lines.map((l) => [moneyPaise(l.invoiceCgstAmount), moneyPaise(l.invoiceSgstAmount)]);
  const itemTax = sum(splitTaxes.flat());
  const basic = sum(lines.map((l) => moneyPaise(l.taxableAmount)));
  const taxIncludesRoundOff = printedTax !== null && printedRoundOff && Math.abs(printedRoundOff) <= 100 &&
    splitTaxes.length && splitTaxes.every((pair) => pair.every((v) => v !== null && v > 0)) &&
    itemTax + printedRoundOff === printedTax && basic + printedTax === moneyPaise(fields.totalAmount);

  const matchingBill = documents.filter((d) =>
    d.document_type === "E-Way Bill" && /^\d{12}$/.test(text(fields.eWayBillNumber)) &&
    fieldsOf(d).eWayBillNumber === fields.eWayBillNumber && fieldsOf(d).referenceInvoiceNumber === fields.invoiceNumber &&
    fieldsOf(d).buyerGstin === fields.buyerGstin && fieldsOf(d).supplierGstin === fields.supplierGstin
  );
  const bill = matchingBill.length === 1 ? fieldsOf(matchingBill[0]) : {};
  const billTotal = moneyPaise(bill.totalAmount);
  const invTotal = moneyPaise(fields.totalAmount);
  const billTax = moneyPaise(bill.taxAmount);
  const corroboratedRoundOff = !text(fields.roundOffAmount) && !text(commercial.roundOffAmount) &&
    billTotal !== null && invTotal !== null && billTax !== null && printedTax !== null &&
    moneyPaise(fields.subtotal) !== null && (moneyPaise(fields.subtotal) ?? 0) + printedTax !== invTotal && billTax !== printedTax &&
    moneyPaise(bill.subtotal) === moneyPaise(fields.subtotal) && (moneyPaise(bill.subtotal) ?? 0) + billTax === billTotal &&
    Math.abs(invTotal - billTotal) <= 50 ? formatPaise(invTotal - billTotal) : null;
  const printedFreight = text(fields.freightAmount) || commercial.freightAmount;

  return {
    documentId: document.id, documentType: document.document_type,
    lineSourceDocumentId: lineSource.id, lineSourceDocumentType: lineSource.document_type,
    lineRecovery: lineSource.id === document.id ? "invoice" : "linked_document",
    sourceFileName: document.source_file_name, sourceHint: document.source_hint,
    invoiceNumber: text(fields.invoiceNumber || fields.referenceInvoiceNumber),
    invoiceDate: parseDate(fields.documentDate || fields.invoiceDate) || parseDate(commercial.documentDate),
    supplierName: text(fields.vendorName), supplierGstin: normalizeGstin(fields.supplierGstin),
    buyerName: text(fields.buyerName), buyerGstin: normalizeGstin(fields.buyerGstin),
    vehicleNumber: packetVehicleNumber(document, documents),
    invoiceTaxableAmount: text(recovered?.taxableAmount || fields.totalTaxableAmount || fields.subtotal),
    invoiceTaxRate: text(recovered?.taxRate || fields.taxRate),
    invoiceTaxAmount: taxIncludesRoundOff ? formatPaise(itemTax) : text(fields.taxAmount) || commercial.taxAmount,
    invoiceTotal: text(fields.totalAmount),
    invoiceTdsAmount: text(fields.tdsAmount) || commercial.tdsAmount,
    invoiceTdsRate: text(fields.tdsRate) || commercial.tdsRate,
    invoiceFreightAmount: printedFreight || (freightFromRows > 0 ? formatPaise(freightFromRows) : ""),
    invoiceFreightGstRate: text(fields.freightGstRate) || commercial.freightGstRate || (printedFreight ? "" : freightRows.map(({ line }) => line.taxRate).find(Boolean) || ""),
    invoiceTds194qAmount: text(fields.tds194qAmount) || commercial.tds194qAmount,
    invoiceTds194qRate: text(fields.tds194qRate) || commercial.tds194qRate,
    invoiceTransportTdsAmount: text(fields.transportTdsAmount) || commercial.transportTdsAmount,
    invoiceTransportTdsRate: text(fields.transportTdsRate) || commercial.transportTdsRate,
    invoiceCgstTdsAmount: text(fields.cgstTdsAmount) || commercial.cgstTdsAmount,
    invoiceSgstTdsAmount: text(fields.sgstTdsAmount) || commercial.sgstTdsAmount,
    invoiceIgstTdsAmount: text(fields.igstTdsAmount) || commercial.igstTdsAmount,
    invoiceGstTdsRate: text(fields.gstTdsRate) || commercial.gstTdsRate,
    invoiceTcsAmount: text(fields.tcsAmount) || commercial.tcsAmount,
    supersededInferredRoundOff: corroboratedRoundOff !== null ? invoiceRoundOffAmount(fields, commercial, lines) : undefined,
    invoiceRoundOffAmount: corroboratedRoundOff ?? invoiceRoundOffAmount(fields, commercial, lines),
    godownName: packetInventoryText(document, documents, "godown"),
    batchName: packetInventoryText(document, documents, "batch"),
    ewayBill: packetEwayBill(document, documents),
    lines,
  };
}
