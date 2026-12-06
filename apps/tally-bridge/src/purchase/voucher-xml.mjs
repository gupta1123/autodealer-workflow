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

// The client's "Attach Documents" add-on (as exported from their Tally):
// UdfForSaveDocAttachSave (2200, Logical) is the "Attach Documents ? Yes"
// switch, and DocAttachDetail (21000) holds the file path, file name and folder.
export const ATTACH_DOCUMENTS_ADDON = {
  detail: { name: "DocAttachDetail", index: 21000 },
  filePath: { name: "UDFForLinkDocumentFile", index: 2697 },
  fileName: { name: "DocAttachName", index: 21001 },
  folder: { name: "UDFVCHTypeLocation", index: 26552 },
  folderSetPath: { name: "UDFVCHLoctionSetPath", index: 26554 },
  attach: { name: "UdfForSaveDocAttachSave", index: 2200 },
};

export function buildPurchaseInventoryEntryXml(item, { escapeXml }) {
  const stockItemName = String(item?.stockItemName || "").trim();
  const purchaseLedgerName = String(item?.purchaseLedgerName || "").trim();
  const description = String(item?.description || "").trim();
  const hsn = String(item?.hsn || "").replace(/\D/g, "").slice(0, 8);
  const unit = String(item?.unit || "").trim();
  toPurchaseMoney(item?.quantity, "a positive item quantity");
  toPurchaseMoney(item?.rate, "a positive item rate");
  const amount = toPurchaseMoney(item?.taxableAmount, "a positive item taxable amount");

  if (!stockItemName || !purchaseLedgerName || !unit || !hsn) {
    throw new Error("Purchase voucher items require stock item, purchase ledger, unit, and full HSN values.");
  }

  // Keep the approved decimal representation so high-precision rates (e.g. 23100.1250) stay exact.
  const quantityText = String(item?.quantity ?? "").replace(/,/g, "").trim();
  const rateText = String(item?.rate ?? "").replace(/,/g, "").trim();
  const formattedQuantity = `${quantityText} ${unit}`;
  const formattedRate = `${rateText}/${unit}`;
  const formattedAmount = amount.toFixed(2);
  const godownName = String(item?.godownName || "").trim();
  const batchName = String(item?.batchName || "").trim();
  const batchAllocation = godownName
    ? [
        "<BATCHALLOCATIONS.LIST>",
        `<GODOWNNAME>${escapeXml(godownName)}</GODOWNNAME>`,
        `<BATCHNAME>${escapeXml(batchName || "Primary Batch")}</BATCHNAME>`,
        `<DESTINATIONGODOWNNAME>${escapeXml(godownName)}</DESTINATIONGODOWNNAME>`,
        `<AMOUNT>-${formattedAmount}</AMOUNT>`,
        `<ACTUALQTY>${escapeXml(formattedQuantity)}</ACTUALQTY>`,
        `<BILLEDQTY>${escapeXml(formattedQuantity)}</BILLEDQTY>`,
        "</BATCHALLOCATIONS.LIST>",
      ].join("")
    : "";

  return [
    "<ALLINVENTORYENTRIES.LIST>",
    `<STOCKITEMNAME>${escapeXml(stockItemName)}</STOCKITEMNAME>`,
    description ? `<DESCRIPTION>${escapeXml(description)}</DESCRIPTION>` : "",
    "<GSTHSNINFERAPPLICABILITY>Specify Details Here</GSTHSNINFERAPPLICABILITY>",
    `<GSTHSNNAME>${escapeXml(hsn)}</GSTHSNNAME>`,
    description ? `<GSTHSNDESCRIPTION>${escapeXml(description)}</GSTHSNDESCRIPTION>` : "",
    "<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>",
    `<RATE>${escapeXml(formattedRate)}</RATE>`,
    `<AMOUNT>-${formattedAmount}</AMOUNT>`,
    `<ACTUALQTY>${escapeXml(formattedQuantity)}</ACTUALQTY>`,
    `<BILLEDQTY>${escapeXml(formattedQuantity)}</BILLEDQTY>`,
    batchAllocation,
    "<ACCOUNTINGALLOCATIONS.LIST>",
    `<LEDGERNAME>${escapeXml(purchaseLedgerName)}</LEDGERNAME>`,
    "<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>",
    `<AMOUNT>-${formattedAmount}</AMOUNT>`,
    "</ACCOUNTINGALLOCATIONS.LIST>",
    "</ALLINVENTORYENTRIES.LIST>",
  ].join("");
}

export function buildAttachDocumentsAddOnXml(payload, { escapeXml }) {
  const filePath = String(payload?.sourceDocumentPath || "").trim();
  if (!filePath || !String(payload?.sourceDocumentFolder || "").trim()) return "";
  const fileName = String(payload?.sourceDocumentName || path.win32.basename(filePath)).trim();
  const folder = `${path.win32.dirname(filePath).replace(/\\+$/, "")}\\`;
  const udf = (definition, type, value) => {
    const tag = definition.name.toUpperCase();
    return `<UDF:${tag}.LIST DESC="\`${definition.name}\`" ISLIST="YES" TYPE="${type}" INDEX="${definition.index}">` +
      `<UDF:${tag} DESC="\`${definition.name}\`">${escapeXml(value)}</UDF:${tag}></UDF:${tag}.LIST>`;
  };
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
  const documentValues = [
    [PURCHASE_DOCUMENT_UDFS.path, payload?.sourceDocumentPath],
    [PURCHASE_DOCUMENT_UDFS.name, payload?.sourceDocumentName],
    [PURCHASE_DOCUMENT_UDFS.sha256, payload?.sourceDocumentSha256],
    [PURCHASE_DOCUMENT_UDFS.id, payload?.sourceDocumentId],
  ];

  const hasDocument = documentValues.some(([, value]) => String(value || "").trim());
  if (hasDocument && documentValues.some(([, value]) => !String(value || "").trim())) {
    throw new Error("Purchase source document metadata is incomplete.");
  }
  const values = [
    ...(hasDocument ? documentValues : []),
    ...(String(payload?.vehicleNumber || "").trim()
      ? [[PURCHASE_DOCUMENT_UDFS.vehicle, payload.vehicleNumber]]
      : []),
  ];
  if (values.length === 0) return "";

  return values.map(([definition, value]) => {
    const tag = definition.name.toUpperCase();
    return [
      `<UDF:${tag}.LIST DESC="'${definition.name}'" ISLIST="YES" TYPE="String" INDEX="${definition.index}">`,
      `<UDF:${tag} DESC="'${definition.name}'">${escapeXml(String(value).trim())}</UDF:${tag}>`,
      `</UDF:${tag}.LIST>`,
    ].join("");
  }).join("") + buildAttachDocumentsAddOnXml(payload, { escapeXml });
}

export function isEmittablePurchaseEwayBill(ewayBill) {
  const number = String(ewayBill?.number || "").replace(/\D/g, "");
  const hasIsoDate = /^\d{4}-\d{2}-\d{2}/.test(String(ewayBill?.date || ""));
  return /^\d{12}$/.test(number) && hasIsoDate;
}

export function buildPurchaseEwayBillXml(ewayBill, { escapeXml, toIsoLikeDate }) {
  if (!isEmittablePurchaseEwayBill(ewayBill)) return "";
  const number = String(ewayBill.number).replace(/\D/g, "");
  const date = toIsoLikeDate(ewayBill.date);
  const value = (input) => escapeXml(String(input ?? "").trim());
  const consignee = ewayBill.toAddress === undefined ? (ewayBill.consignee || {}) : {};
  const toAddress = ewayBill.toAddress ?? consignee.address ?? "";
  const toPlace = ewayBill.toPlace || consignee.place || "";
  const toPincode = ewayBill.toPincode || consignee.pincode || "";
  const toState = ewayBill.toState || consignee.state || "";
  const distance = /^\d{1,4}$/.test(String(ewayBill.distanceKm || "")) ? ` ${ewayBill.distanceKm}` : "";
  const transportDocDate = /^\d{4}-\d{2}-\d{2}/.test(String(ewayBill.transportDocumentDate || ""))
    ? toIsoLikeDate(ewayBill.transportDocumentDate)
    : "";

  return [
    ...Object.entries({
      PARTYMAILINGNAME: ewayBill.fromName, PARTYGSTIN: ewayBill.fromGstin, STATENAME: ewayBill.fromRegisteredState,
      CONSIGNEEMAILINGNAME: ewayBill.toName, CONSIGNEEGSTIN: ewayBill.toGstin, CONSIGNEESTATENAME: ewayBill.toRegisteredState,
    }).filter(([, field]) => field).map(([tag, field]) => `<${tag}>${value(field)}</${tag}>`),
    "<ISEWAYBILLAPPLICABLE>No</ISEWAYBILLAPPLICABLE>",
    "<OVRDNEWAYBILLAPPLICABILITY>No</OVRDNEWAYBILLAPPLICABILITY>",
    "<EWAYBILLDETAILS.LIST>",
    ewayBill.fromAddress ? `<CONSIGNORADDRESS.LIST TYPE="String"><CONSIGNORADDRESS>${value(ewayBill.fromAddress)}</CONSIGNORADDRESS></CONSIGNORADDRESS.LIST>` : "",
    toAddress ? `<CONSIGNEEADDRESS.LIST TYPE="String"><CONSIGNEEADDRESS>${value(toAddress)}</CONSIGNEEADDRESS></CONSIGNEEADDRESS.LIST>` : "",
    `<BILLDATE>${date}</BILLDATE>`,
    "<DOCUMENTTYPE>Tax Invoice</DOCUMENTTYPE>",
    toPincode ? `<CONSIGNEEPINCODE>${value(toPincode)}</CONSIGNEEPINCODE>` : "",
    `<BILLNUMBER>${number}</BILLNUMBER>`,
    ewayBill.subType !== "" ? `<SUBTYPE>${value(ewayBill.subType ?? "Supply")}</SUBTYPE>` : "",
    ewayBill.fromPlace ? `<CONSIGNORPLACE>${value(ewayBill.fromPlace)}</CONSIGNORPLACE>` : "",
    ewayBill.fromPincode ? `<CONSIGNORPINCODE>${value(ewayBill.fromPincode)}</CONSIGNORPINCODE>` : "",
    toPlace ? `<CONSIGNEEPLACE>${value(toPlace)}</CONSIGNEEPLACE>` : "",
    ewayBill.fromState ? `<SHIPPEDFROMSTATE>${value(ewayBill.fromState)}</SHIPPEDFROMSTATE>` : "",
    toState ? `<SHIPPEDTOSTATE>${value(toState)}</SHIPPEDTOSTATE>` : "",
    "<TRANSPORTDETAILS.LIST>",
    ewayBill.transportMode ? `<TRANSPORTMODE>${value(ewayBill.transportMode)}</TRANSPORTMODE>` : "",
    ewayBill.transporterName ? `<TRANSPORTERNAME>${value(ewayBill.transporterName)}</TRANSPORTERNAME>` : "",
    ewayBill.transporterId ? `<TRANSPORTERID>${value(ewayBill.transporterId)}</TRANSPORTERID>` : "",
    transportDocDate ? `<BILLOFLADINGDATE>${value(transportDocDate)}</BILLOFLADINGDATE>` : "",
    ewayBill.transportDocumentNumber ? `<BILLOFLADINGNO>${value(ewayBill.transportDocumentNumber)}</BILLOFLADINGNO>` : "",
    ewayBill.vehicleNumber ? `<VEHICLENUMBER>${value(ewayBill.vehicleNumber)}</VEHICLENUMBER>` : "",
    distance ? `<DISTANCE>${distance}</DISTANCE>` : "",
    "</TRANSPORTDETAILS.LIST>",
    "</EWAYBILLDETAILS.LIST>",
  ].join("");
}

export function purchaseProposedVoucherNumber(payload, { normalizeTallyDate }) {
  const invoiceNumber = String(payload?.supplierInvoiceNumber || "").trim();
  const isoDate = normalizeTallyDate(payload?.supplierInvoiceDate || payload?.voucherDate);
  if (!invoiceNumber || !isoDate) return invoiceNumber;
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return invoiceNumber;
  const [, year, month, day] = match;
  const suffix = `/${day}.${month}.${year.slice(-2)}`;
  return invoiceNumber.endsWith(suffix) ? invoiceNumber : `${invoiceNumber}${suffix}`;
}

export function buildPurchaseVoucherXml(payload, fallbackCompanyName, helpers) {
  const { escapeXml, toIsoLikeDate, buildLedgerEntryXml, buildBillAllocationsXml, wrapVoucherMessagesXml } = helpers;
  const companyName = String(payload?.companyName || fallbackCompanyName || "").trim();
  const voucherDate = toIsoLikeDate(payload?.voucherDate || payload?.supplierInvoiceDate);
  const supplierInvoiceDate = toIsoLikeDate(payload?.supplierInvoiceDate);
  const supplierInvoiceNumber = String(payload?.supplierInvoiceNumber || "").trim();
  const requestedVoucherNumber = payload?.useCustomVoucherNumber === true
    ? String(payload?.voucherNumber || "").trim()
    : "";
  const supplierLedgerName = String(payload?.supplierLedgerName || "").trim();
  const baseNarration = String(payload?.narration || "").trim();
  const vehicleNumber = String(payload?.vehicleNumber || "").trim();
  const narrationHasVehicle = vehicleNumber &&
    baseNarration.replace(/[^a-z0-9]/gi, "").toLowerCase().includes(
      vehicleNumber.replace(/[^a-z0-9]/gi, "").toLowerCase()
    );
  const narration = [
    baseNarration,
    vehicleNumber && !narrationHasVehicle ? `Vehicle: ${vehicleNumber}` : "",
    payload?.sourceReferenceFallback && payload?.sourceDocumentReference
      ? `Source: ${String(payload.sourceDocumentReference).trim()}`
      : "",
  ].filter(Boolean).join(" | ");

  const normalized = normalizePurchaseAllocations(payload);
  if (!companyName || !supplierInvoiceNumber || !supplierLedgerName || normalized.items.length === 0) {
    throw new Error("Purchase voucher command requires company, supplier invoice, supplier ledger, and item lines.");
  }

  const finalPayable = assertBalancedPurchaseAllocations(payload, normalized);
  assertNoSupplierRoleCollision(supplierLedgerName, normalized);

  const inventoryEntries = normalized.items.map((item) => buildPurchaseInventoryEntryXml(item, { escapeXml }));
  const ledgerEntries = [];

  for (const charge of normalized.charges) {
    ledgerEntries.push(buildLedgerEntryXml({
      ledgerName: charge.name,
      amount: Math.abs(charge.amount).toFixed(2),
      isDebit: charge.amount > 0,
      ...(charge.amount < 0 ? { deemedPositive: true } : {}),
      listTag: "LEDGERENTRIES.LIST",
    }));
  }

  for (const deduction of normalized.withholdings) {
    ledgerEntries.push(buildLedgerEntryXml({
      ledgerName: deduction.name,
      amount: deduction.amount.toFixed(2),
      isDebit: false,
      deemedPositive: true,
      invoiceRate: deduction.rate,
      listTag: "LEDGERENTRIES.LIST",
    }));
  }

  if (normalized.roundOff) {
    ledgerEntries.push(buildLedgerEntryXml({
      ledgerName: normalized.roundOff.name,
      amount: Math.abs(normalized.roundOff.amount).toFixed(2),
      isDebit: normalized.roundOff.amount > 0,
      deemedPositive: true,
      listTag: "LEDGERENTRIES.LIST",
    }));
  }

  const supplierLedgerEntry = buildLedgerEntryXml({
    ledgerName: supplierLedgerName,
    amount: finalPayable.toFixed(2),
    isDebit: false,
    isPartyLedger: true,
    listTag: "LEDGERENTRIES.LIST",
    billAllocations: buildBillAllocationsXml({
      allocations: [{
        referenceType: "New Ref",
        referenceName: supplierInvoiceNumber,
        billDate: voucherDate,
        amount: finalPayable,
      }],
      isDebit: false,
    }),
  });

  const message = [
    '<TALLYMESSAGE xmlns:UDF="TallyUDF">',
    '<VOUCHER VCHTYPE="Purchase" ACTION="Create" OBJVIEW="Invoice Voucher View">',
    `<DATE>${voucherDate}</DATE>`,
    `<EFFECTIVEDATE>${voucherDate}</EFFECTIVEDATE>`,
    "<VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>",
    requestedVoucherNumber
      ? `<VOUCHERNUMBER>${escapeXml(requestedVoucherNumber)}</VOUCHERNUMBER>`
      : "",
    `<REFERENCE>${escapeXml(supplierInvoiceNumber)}</REFERENCE>`,
    `<REFERENCEDATE>${supplierInvoiceDate}</REFERENCEDATE>`,
    `<PARTYLEDGERNAME>${escapeXml(supplierLedgerName)}</PARTYLEDGERNAME>`,
    `<BASICBASEPARTYNAME>${escapeXml(supplierLedgerName)}</BASICBASEPARTYNAME>`,
    "<PERSISTEDVIEW>Invoice Voucher View</PERSISTEDVIEW>",
    "<VCHENTRYMODE>Item Invoice</VCHENTRYMODE>",
    "<ISINVOICE>Yes</ISINVOICE>",
    "<ISOPTIONAL>No</ISOPTIONAL>",
    "<DIFFACTUALQTY>No</DIFFACTUALQTY>",
    `<NARRATION>${escapeXml(narration)}</NARRATION>`,
    buildPurchaseEwayBillXml(payload?.ewayBill, { escapeXml, toIsoLikeDate }),
    supplierLedgerEntry,
    ...inventoryEntries,
    ...ledgerEntries,
    buildPurchaseDocumentUdfXml(payload, { escapeXml }),
    "</VOUCHER>",
    "</TALLYMESSAGE>",
  ].join("");

  return wrapVoucherMessagesXml({
    companyName,
    voucherDate,
    messages: [message],
    legacyEnvelope: true,
  });
}
