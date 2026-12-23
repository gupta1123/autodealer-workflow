import path from "node:path";
import {
  assertBalancedPurchaseAllocations,
  assertNoSupplierRoleCollision,
  normalizePurchaseAllocations,
  toPurchaseMoney,
} from "./allocations.mjs";

export const PURCHASE_DOCUMENT_UDFS = {
  path: { name: "KalikaSourceDocumentPath", index: 30001 },
  name: { name: "KalikaSourceDocumentName", index: 30002 },
  sha256: { name: "KalikaSourceDocumentSha256", index: 30003 },
  id: { name: "KalikaSourceDocumentId", index: 30004 },
  vehicle: { name: "KalikaVehicleNumber", index: 30005 },
};

// Client's "Attach Documents" add-on UDFs: UdfForSaveDocAttachSave (2200) + DocAttachDetail (21000).
export const ATTACH_DOCUMENTS_ADDON = {
  detail: { name: "DocAttachDetail", index: 21000 },
  filePath: { name: "UDFForLinkDocumentFile", index: 2697 },
  fileName: { name: "DocAttachName", index: 21001 },
  folder: { name: "UDFVCHTypeLocation", index: 26552 },
  folderSetPath: { name: "UDFVCHLoctionSetPath", index: 26554 },
  attach: { name: "UdfForSaveDocAttachSave", index: 2200 },
};

const normText = (v) => String(v ?? "").trim();
const rawMasterText = (v) => {
  const raw = String(v ?? "");
  return raw.trim() ? raw : "";
};
const makeXmlHelpers = (escapeXml) => ({
  tag: (name, value) => `<${name}>${escapeXml(normText(value))}</${name}>`,
  rawTag: (name, value) => `<${name}>${escapeXml(rawMasterText(value))}</${name}>`,
  opt: (name, value) => (normText(value) ? `<${name}>${escapeXml(normText(value))}</${name}>` : ""),
  udf: (def, type, value, quote = "`") => {
    const t = def.name.toUpperCase();
    return `<UDF:${t}.LIST DESC="${quote}${def.name}${quote}" ISLIST="YES" TYPE="${type}" INDEX="${def.index}">` +
      `<UDF:${t} DESC="${quote}${def.name}${quote}">${escapeXml(normText(value))}</UDF:${t}></UDF:${t}.LIST>`;
  },
});

export function buildPurchaseInventoryEntryXml(item, { escapeXml }) {
  const { tag, rawTag, opt } = makeXmlHelpers(escapeXml);
  const stockItemName = rawMasterText(item?.stockItemName);
  const purchaseLedgerName = rawMasterText(item?.purchaseLedgerName);
  const description = normText(item?.description);
  const hsn = String(item?.hsn || "").replace(/\D/g, "").slice(0, 8);
  const unit = normText(item?.unit);
  toPurchaseMoney(item?.quantity, "a positive item quantity");
  toPurchaseMoney(item?.rate, "a positive item rate");
  const amount = toPurchaseMoney(item?.taxableAmount, "a positive item taxable amount");
  if (!stockItemName || !purchaseLedgerName || !unit || !hsn) {
    throw new Error("Purchase voucher items require stock item, purchase ledger, unit, and full HSN values.");
  }

  // Keep the approved decimal representation so high-precision rates (e.g. 23100.1250) stay exact.
  const qtyText = `${String(item?.quantity ?? "").replace(/,/g, "").trim()} ${unit}`;
  const rateText = `${String(item?.rate ?? "").replace(/,/g, "").trim()}/${unit}`;
  const amtText = amount.toFixed(2);
  const godownName = rawMasterText(item?.godownName);
  const batchAllocation = godownName
    ? `<BATCHALLOCATIONS.LIST>${rawTag("GODOWNNAME", godownName)}${tag("BATCHNAME", normText(item?.batchName) || "Primary Batch")}${rawTag("DESTINATIONGODOWNNAME", godownName)}<AMOUNT>-${amtText}</AMOUNT>${tag("ACTUALQTY", qtyText)}${tag("BILLEDQTY", qtyText)}</BATCHALLOCATIONS.LIST>`
    : "";

  return [
    "<ALLINVENTORYENTRIES.LIST>",
    rawTag("STOCKITEMNAME", stockItemName),
    opt("DESCRIPTION", description),
    "<GSTHSNINFERAPPLICABILITY>Specify Details Here</GSTHSNINFERAPPLICABILITY>",
    tag("GSTHSNNAME", hsn),
    opt("GSTHSNDESCRIPTION", description),
    "<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>",
    tag("RATE", rateText),
    `<AMOUNT>-${amtText}</AMOUNT>`,
    tag("ACTUALQTY", qtyText),
    tag("BILLEDQTY", qtyText),
    batchAllocation,
    `<ACCOUNTINGALLOCATIONS.LIST>${rawTag("LEDGERNAME", purchaseLedgerName)}<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${amtText}</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>`,
    "</ALLINVENTORYENTRIES.LIST>",
  ].join("");
}

export function buildAttachDocumentsAddOnXml(payload, { escapeXml }) {
  const filePath = normText(payload?.sourceDocumentPath);
  if (!filePath || !normText(payload?.sourceDocumentFolder)) return "";
  const { udf } = makeXmlHelpers(escapeXml);
  const fileName = normText(payload?.sourceDocumentName || path.win32.basename(filePath));
  const folder = `${path.win32.dirname(filePath).replace(/\\+$/, "")}\\`;
  const detailTag = ATTACH_DOCUMENTS_ADDON.detail.name.toUpperCase();
  return `<UDF:${detailTag}.LIST DESC="\`${ATTACH_DOCUMENTS_ADDON.detail.name}\`" INDEX="${ATTACH_DOCUMENTS_ADDON.detail.index}">` +
    udf(ATTACH_DOCUMENTS_ADDON.filePath, "String", filePath) +
    udf(ATTACH_DOCUMENTS_ADDON.fileName, "String", fileName) +
    udf(ATTACH_DOCUMENTS_ADDON.folder, "String", folder) +
    udf(ATTACH_DOCUMENTS_ADDON.folderSetPath, "String", folder) +
    `</UDF:${detailTag}.LIST>` +
    udf(ATTACH_DOCUMENTS_ADDON.attach, "Logical", "Yes");
}

export function buildPurchaseDocumentUdfXml(payload, { escapeXml }) {
  const { udf } = makeXmlHelpers(escapeXml);
  const docPairs = [
    [PURCHASE_DOCUMENT_UDFS.path, payload?.sourceDocumentPath],
    [PURCHASE_DOCUMENT_UDFS.name, payload?.sourceDocumentName],
    [PURCHASE_DOCUMENT_UDFS.sha256, payload?.sourceDocumentSha256],
    [PURCHASE_DOCUMENT_UDFS.id, payload?.sourceDocumentId],
  ];
  const hasDoc = docPairs.some(([, v]) => normText(v));
  if (hasDoc && docPairs.some(([, v]) => !normText(v))) {
    throw new Error("Purchase source document metadata is incomplete.");
  }
  const values = [...(hasDoc ? docPairs : []), ...(normText(payload?.vehicleNumber) ? [[PURCHASE_DOCUMENT_UDFS.vehicle, payload.vehicleNumber]] : [])];
  if (values.length === 0) return "";
  return values.map(([def, v]) => udf(def, "String", v, "'")).join("") + buildAttachDocumentsAddOnXml(payload, { escapeXml });
}

export function isEmittablePurchaseEwayBill(ewayBill) {
  return /^\d{12}$/.test(String(ewayBill?.number || "").replace(/\D/g, "")) && /^\d{4}-\d{2}-\d{2}/.test(String(ewayBill?.date || ""));
}

export function buildPurchaseEwayBillXml(ewayBill, { escapeXml, toIsoLikeDate }) {
  if (!isEmittablePurchaseEwayBill(ewayBill)) return "";
  const { opt } = makeXmlHelpers(escapeXml);
  const esc = (v) => escapeXml(normText(v));
  const consignee = ewayBill.toAddress === undefined ? (ewayBill.consignee || {}) : {};
  const toAddress = ewayBill.toAddress ?? consignee.address ?? "";
  const toPlace = ewayBill.toPlace || consignee.place || "";
  const toPincode = ewayBill.toPincode || consignee.pincode || "";
  const toState = ewayBill.toState || consignee.state || "";
  const distance = /^\d{1,4}$/.test(String(ewayBill.distanceKm || "")) ? ` ${ewayBill.distanceKm}` : "";
  const transportDocDate = /^\d{4}-\d{2}-\d{2}/.test(String(ewayBill.transportDocumentDate || "")) ? toIsoLikeDate(ewayBill.transportDocumentDate) : "";

  const emitPairs = (pairs) => pairs.map(([t, v]) => opt(t, v)).join("");
  return [
    emitPairs([
      ["PARTYMAILINGNAME", ewayBill.fromName], ["PARTYGSTIN", ewayBill.fromGstin], ["STATENAME", ewayBill.fromRegisteredState],
      ["CONSIGNEEMAILINGNAME", ewayBill.toName], ["CONSIGNEEGSTIN", ewayBill.toGstin], ["CONSIGNEESTATENAME", ewayBill.toRegisteredState],
    ]),
    "<ISEWAYBILLAPPLICABLE>No</ISEWAYBILLAPPLICABLE><OVRDNEWAYBILLAPPLICABILITY>No</OVRDNEWAYBILLAPPLICABILITY><EWAYBILLDETAILS.LIST>",
    ewayBill.fromAddress ? `<CONSIGNORADDRESS.LIST TYPE="String"><CONSIGNORADDRESS>${esc(ewayBill.fromAddress)}</CONSIGNORADDRESS></CONSIGNORADDRESS.LIST>` : "",
    toAddress ? `<CONSIGNEEADDRESS.LIST TYPE="String"><CONSIGNEEADDRESS>${esc(toAddress)}</CONSIGNEEADDRESS></CONSIGNEEADDRESS.LIST>` : "",
    `<BILLDATE>${toIsoLikeDate(ewayBill.date)}</BILLDATE><DOCUMENTTYPE>Tax Invoice</DOCUMENTTYPE>`,
    opt("CONSIGNEEPINCODE", toPincode),
    `<BILLNUMBER>${String(ewayBill.number).replace(/\D/g, "")}</BILLNUMBER>`,
    ewayBill.subType !== "" ? `<SUBTYPE>${esc(ewayBill.subType ?? "Supply")}</SUBTYPE>` : "",
    emitPairs([
      ["CONSIGNORPLACE", ewayBill.fromPlace], ["CONSIGNORPINCODE", ewayBill.fromPincode],
      ["CONSIGNEEPLACE", toPlace], ["SHIPPEDFROMSTATE", ewayBill.fromState], ["SHIPPEDTOSTATE", toState],
    ]),
    "<TRANSPORTDETAILS.LIST>",
    emitPairs([
      ["TRANSPORTMODE", ewayBill.transportMode], ["TRANSPORTERNAME", ewayBill.transporterName],
      ["TRANSPORTERID", ewayBill.transporterId], ["DOCUMENTDATE", transportDocDate],
      ["DOCUMENTNUMBER", ewayBill.transportDocumentNumber], ["VEHICLENUMBER", ewayBill.vehicleNumber],
    ]),
    distance ? `<DISTANCE>${distance}</DISTANCE>` : "",
    "</TRANSPORTDETAILS.LIST></EWAYBILLDETAILS.LIST>",
  ].join("");
}

export function purchaseProposedVoucherNumber(payload, { normalizeTallyDate }) {
  const invoiceNumber = normText(payload?.supplierInvoiceNumber);
  const match = String(normalizeTallyDate(payload?.supplierInvoiceDate || payload?.voucherDate) || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!invoiceNumber || !match) return invoiceNumber;
  const suffix = `/${match[3]}.${match[2]}.${match[1].slice(-2)}`;
  return invoiceNumber.endsWith(suffix) ? invoiceNumber : `${invoiceNumber}${suffix}`;
}

export function buildPurchaseVoucherXml(payload, fallbackCompanyName, helpers) {
  const { escapeXml, toIsoLikeDate, buildLedgerEntryXml, buildBillAllocationsXml, wrapVoucherMessagesXml } = helpers;
  const { tag, rawTag, opt } = makeXmlHelpers(escapeXml);
  const companyName = normText(payload?.companyName || fallbackCompanyName);
  const voucherDate = toIsoLikeDate(payload?.voucherDate || payload?.supplierInvoiceDate);
  const supplierInvoiceDate = toIsoLikeDate(payload?.supplierInvoiceDate);
  const supplierInvoiceNumber = normText(payload?.supplierInvoiceNumber);
  const requestedVoucherNumber = payload?.useCustomVoucherNumber === true ? normText(payload?.voucherNumber) : "";
  const supplierLedgerName = rawMasterText(payload?.supplierLedgerName);
  const baseNarration = normText(payload?.narration);
  const vehicleNumber = normText(payload?.vehicleNumber);
  const cleanAlnum = (s) => s.replace(/[^a-z0-9]/gi, "").toLowerCase();
  const narration = [
    baseNarration,
    vehicleNumber && !cleanAlnum(baseNarration).includes(cleanAlnum(vehicleNumber)) ? `Vehicle: ${vehicleNumber}` : "",
    payload?.sourceReferenceFallback && payload?.sourceDocumentReference ? `Source: ${normText(payload.sourceDocumentReference)}` : "",
  ].filter(Boolean).join(" | ");

  const normalized = normalizePurchaseAllocations(payload);
  if (!companyName || !supplierInvoiceNumber || !supplierLedgerName || normalized.items.length === 0) {
    throw new Error("Purchase voucher command requires company, supplier invoice, supplier ledger, and item lines.");
  }
  const finalPayable = assertBalancedPurchaseAllocations(payload, normalized);
  assertNoSupplierRoleCollision(supplierLedgerName, normalized);

  const ledgerEntries = [
    ...normalized.charges.map((c) => buildLedgerEntryXml({
      ledgerName: c.name, amount: Math.abs(c.amount).toFixed(2), isDebit: c.amount > 0,
      ...(c.amount < 0 ? { deemedPositive: true } : {}), listTag: "LEDGERENTRIES.LIST",
    })),
    ...normalized.withholdings.map((d) => buildLedgerEntryXml({
      ledgerName: d.name, amount: d.amount.toFixed(2), isDebit: false, deemedPositive: true,
      invoiceRate: d.rate, listTag: "LEDGERENTRIES.LIST",
    })),
    ...(normalized.roundOff ? [buildLedgerEntryXml({
      ledgerName: normalized.roundOff.name, amount: Math.abs(normalized.roundOff.amount).toFixed(2),
      isDebit: normalized.roundOff.amount > 0, deemedPositive: true, listTag: "LEDGERENTRIES.LIST",
    })] : []),
  ];

  const supplierLedgerEntry = buildLedgerEntryXml({
    ledgerName: supplierLedgerName, amount: finalPayable.toFixed(2), isDebit: false, isPartyLedger: true,
    listTag: "LEDGERENTRIES.LIST",
    billAllocations: buildBillAllocationsXml({
      allocations: [{ referenceType: "New Ref", referenceName: supplierInvoiceNumber, billDate: voucherDate, amount: finalPayable }],
      isDebit: false,
    }),
  });

  const message = [
    '<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="Purchase" ACTION="Create" OBJVIEW="Invoice Voucher View">',
    `<DATE>${voucherDate}</DATE><EFFECTIVEDATE>${voucherDate}</EFFECTIVEDATE><VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>`,
    opt("VOUCHERNUMBER", requestedVoucherNumber),
    tag("REFERENCE", supplierInvoiceNumber), `<REFERENCEDATE>${supplierInvoiceDate}</REFERENCEDATE>`,
    rawTag("PARTYLEDGERNAME", supplierLedgerName), rawTag("BASICBASEPARTYNAME", supplierLedgerName),
    "<PERSISTEDVIEW>Invoice Voucher View</PERSISTEDVIEW><VCHENTRYMODE>Item Invoice</VCHENTRYMODE><ISINVOICE>Yes</ISINVOICE><ISOPTIONAL>No</ISOPTIONAL><DIFFACTUALQTY>No</DIFFACTUALQTY>",
    tag("NARRATION", narration),
    buildPurchaseEwayBillXml(payload?.ewayBill, { escapeXml, toIsoLikeDate }),
    supplierLedgerEntry,
    ...normalized.items.map((item) => buildPurchaseInventoryEntryXml(item, { escapeXml })),
    ...ledgerEntries,
    buildPurchaseDocumentUdfXml(payload, { escapeXml }),
    "</VOUCHER></TALLYMESSAGE>",
  ].join("");

  return wrapVoucherMessagesXml({ companyName, voucherDate, messages: [message], legacyEnvelope: true });
}
