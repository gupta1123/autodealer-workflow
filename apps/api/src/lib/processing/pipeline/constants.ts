import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ACTIVE_FIELD_DEFINITIONS } from "@/lib/document-schema";
import type { DocType, FieldKey } from "@/types/pipeline";


export const STORAGE_BUCKET = "packet-files";

export const execFileAsync = promisify(execFile);

export const PDF_RENDER_DPI = Number(process.env.PACKET_PDF_RENDER_DPI ?? 160);

export const PDF_RENDER_JPEG_QUALITY = Math.min(100, Math.max(60, Number(process.env.PACKET_PDF_RENDER_JPEG_QUALITY ?? 90) || 90));

export const PDF_RENDER_PARALLEL_RANGES = Math.max(1, Math.min(6, Number(process.env.PACKET_PDF_RENDER_PARALLEL ?? 4) || 4));

export const PDF_RENDER_MAX_PAGES =Number(process.env.PACKET_PDF_RENDER_MAX_PAGES ?? 8);

export const PDF_SMART_SPLIT_MAX_PAGES = Number(process.env.PACKET_PDF_SMART_SPLIT_MAX_PAGES ?? 30);

export const PROVIDER_IMAGE_HARD_LIMIT_BYTES = Math.min(8 * 1024 * 1024, Math.max(1, Number(process.env.PACKET_PROVIDER_IMAGE_HARD_LIMIT_BYTES) || 8 * 1024 * 1024));

export const PROVIDER_IMAGE_TARGET_BYTES = Math.min(PROVIDER_IMAGE_HARD_LIMIT_BYTES, Math.max(1, Number(process.env.PACKET_PROVIDER_IMAGE_TARGET_BYTES) || 1.5 * 1024 * 1024));

export const PROVIDER_IMAGE_MAX_DIMENSION = Number(process.env.PACKET_PROVIDER_IMAGE_MAX_DIMENSION ?? 3200);

export const PACKET_AI_CONCURRENCY = Math.max(
  1,
  Math.min(6, Number(process.env.PACKET_AI_CONCURRENCY ?? 5) || 5)
);

export const PHOTO_VEHICLE_NUMBER_NOT_VISIBLE_COPY = "Vehicle number is not clearly visible in this image.";

export const PO_NUMBER_FIELD_KEYS: FieldKey[] = ["poNumber", "referencePoNumber"];

export const INDENT_LABEL_PATTERN = /\b(?:indent|ind\.?\s*no|indent\s*(?:no|number|form|ref|reference)?)\b/i;

export const PURCHASE_ORDER_LABEL_PATTERN = /\b(?:(?:p\.?\s*o\.?|po|purchase\s+order)\s*(?:no|number|#)?|order\s*(?:no|number|#))\b/i;

export const INTERNAL_PO_REFERENCE_PATTERN = /\b[A-Z]{1,4}\/(?:[A-Z]{1,4}\/)?\d{2}-\d{2}\/[A-Z0-9][A-Z0-9/-]{2,}\b/g;

export const IMAGE_HANDWRITTEN_EXTRACTION_INSTRUCTION =
  "Some packet documents are handwritten/manual or mixed printed and handwritten. Treat handwritten entries as first-class visible text, not as noise. Carefully inspect handwritten numbers, dates, party names, vehicle numbers, challan/receipt/permit/certificate numbers, financial amounts, weights, quantities, table cells, stamps, and signatures. Preserve readable handwriting in visibleText. Do not infer a handwritten value from other documents, file names, or nearby labels; if a value is only partly legible, omit the structured field and keep the uncertain transcription in visibleText. ";

export const TEXT_HANDWRITTEN_EXTRACTION_INSTRUCTION =
  "This text may come from PDF embedded text/OCR and can omit handwritten entries. Use only the provided text; do not guess handwritten values that are not present. If the text shows manual or handwritten content, preserve it in visibleText and extract it when clearly labelled. ";

export const AMOUNT_EXTRACTION_INSTRUCTION =
  "Copy financial amounts exactly as printed, preserving digit count and decimal placement after removing separators. Do not add or drop zeros. Cross-check quantity x rate, taxable amount + tax amount, and subtotal + tax amount before returning totals; if arithmetic conflicts with a visually uncertain amount, prefer the arithmetically consistent value visible in the row/summary. Extract visible GST/tax percentage fields as taxRate, cgstRate, sgstRate, and igstRate; do not put tax percentages into taxAmount. For invoices, extract printed total GST as taxAmount and separately extract freightAmount and freightGstRate; normal income-tax TDS under section 194Q as tds194qAmount and tds194qRate; goods-transport TDS as transportTdsAmount and transportTdsRate; GST withholding as cgstTdsAmount, sgstTdsAmount, igstTdsAmount, and gstTdsRate; and TCS and round-off as tcsAmount and roundOffAmount. Keep deductions separate and never infer an amount that is absent. Use tdsAmount and tdsRate only when the document does not identify the TDS type. Use GSTIN state codes for GST type: same-state or state code 27 means CGST+SGST split, while different-state/non-27 means IGST. ";

export const CONSIGNEE_EXTRACTION_INSTRUCTION =
  "If a party is labelled Consignee, Ship To, or Recipient, map it to buyerName/buyerGstin only when that party is Kalika or Kalika Steel Alloys. If the consignee/ship-to/recipient is any other party, do not use that value as buyerName or buyerGstin; keep it only in visibleText or address fields when applicable. ";

export const CONSIGNEE_NAME_ALIASES = new Set(["consigneeName", "consignee", "shipToName", "recipientName"]);

export const CONSIGNEE_GSTIN_ALIASES = new Set(["consigneeGstin", "shipToGstin", "recipientGstin"]);

export const INTERNAL_CONSIGNEE_GSTINS = new Set(["27AACCK1502A1ZD"]);

export const CONSIGNEE_CONTEXT_PATTERN = /\b(?:consignee|ship\s*to|ship-to|recipient)\b/i;

export const DIRECT_BUYER_CONTEXT_PATTERN = /\b(?:buyer|bill\s*to|bill-to|customer|purchaser)\b/i;

export const STORE_EVIDENCE_DOC_TYPES = new Set<DocType>(["Invoice", "Tax Invoice", "Delivery Challan", "Delivery Note"]);

export const STAMP_SIGNATURE_EXTRACTION_INSTRUCTION =
  "For stamp/signature presence fields, return only Yes, No, or Unclear. Use Yes only when the mark is visibly present, No only when the relevant area is visible and clearly absent, otherwise Unclear. For invoice/delivery receiving evidence, a buyer or receiver stamp block such as Kalika, SMS Division, Store, Gate, or Security with Date and Name & Sign lines means hasStoreStamp=Yes; if handwritten marks or signatures appear on those Name & Sign lines, hasStoreSignature=Yes. Do not confuse the supplier Authorized Signatory with store signature. ";


export const SUPPORTED_DOC_TYPES: DocType[] = [
  "Purchase Order",
  "Amended Purchase Order",
  "Invoice",
  "Tax Invoice",
  "E-Way Bill",
  "Weighment Slip",
  "Lorry Receipt",
  "Vehicle Registration Certificate",
  "Driving Licence",
  "PAN Card",
  "FASTag Toll Proof",
  "Material Test Certificate",
  "Photo Evidence",
  "Transport Permit",
  "Receipt",
  "Delivery Note",
  "Delivery Challan",
  "Bank Statement",
  "Map Printout",
  "Payment Screenshot",
  "Unknown",
];


export const ALL_ALLOWED_FIELD_KEYS = ACTIVE_FIELD_DEFINITIONS.map((field) => field.key);


export const FIELD_MAPPINGS: Partial<Record<FieldKey, string[]>> = {
  vendorName: ["vendorName", "sellerName", "supplierName", "vendor", "seller", "supplier", "consignorName", "issuerName"],
  supplierGstin: ["supplierGstin", "vendorGstin", "sellerGstin", "gstin", "gstinUin"],
  buyerName: ["buyerName", "customerName", "consigneeName", "buyer", "customer", "consignee", "billToName", "shipToName", "recipientName", "purchaserName"],
  buyerGstin: ["buyerGstin", "customerGstin", "consigneeGstin", "shipToGstin", "billToGstin", "recipientGstin", "purchaserGstin"],
  poNumber: ["poNumber", "purchaseOrderNumber"],
  poAmendmentNumber: ["poAmendmentNumber", "amendmentNumber", "poVersion", "revisionNumber"],
  invoiceNumber: ["invoiceNumber", "billNumber"],
  receiptNumber: ["receiptNumber"],
  deliveryNoteNumber: ["deliveryNoteNumber", "challanNumber"],
  referencePoNumber: ["referencePoNumber", "poReference", "purchaseOrderReference"],
  referenceInvoiceNumber: ["referenceInvoiceNumber", "invoiceReference", "documentNumber", "docNumber", "docNo"],
  eWayBillNumber: ["eWayBillNumber", "ewayBillNumber", "ewayNumber", "wayBillNumber"],
  weighmentNumber: ["weighmentNumber", "weighmentReceiptNumber", "weighmentSlipNumber"],
  weighbridgeName: ["weighbridgeName", "weighBridgeName", "weightBridgeName"],
  lorryReceiptNumber: ["lorryReceiptNumber", "lrNumber", "transportReceiptNumber", "transporterDocNumber", "transporterDocumentNumber", "consignmentNumber"],
  certificateNumber: ["certificateNumber", "testCertificateNumber", "mtcNumber", "mtrNumber"],
  certificateDate: ["certificateDate", "testCertificateDate", "mtcDate", "certificateIssuedDate"],
  permitNumber: ["permitNumber", "authorisationNumber", "authorizationNumber"],
  permitType: ["permitType", "authorizationType", "permitClass"],
  licenseNumber: ["licenseNumber", "licenceNumber", "drivingLicenseNumber", "drivingLicenceNumber"],
  chassisNumber: ["chassisNumber", "vin", "vehicleIdentificationNumber"],
  engineNumber: ["engineNumber", "motorNumber"],
  vehicleClass: ["vehicleClass", "vehicleType"],
  documentDate: ["documentDate", "invoiceDate", "poDate", "receiptDate", "deliveryDate", "generatedDate", "eWayBillDate"],
  ackDate: ["ackDate", "acknowledgementDate", "acknowledgmentDate"],
  transactionDate: ["transactionDate", "transactionTime", "transactionDateTime", "paymentDate", "statementDate"],
  validityDate: ["validityDate", "validUpto", "validUntil", "permitValidityDate", "licenseValidityDate", "licenceValidityDate", "registrationValidityDate"],
  dateOfBirth: ["dateOfBirth", "dob", "birthDate"],
  currency: ["currency"],
  subtotal: ["subtotal", "subTotal"],
  totalTaxableAmount: ["totalTaxableAmount", "totalTaxableAmt", "taxableAmount", "taxableValue", "taxableAmountRs"],
  taxAmount: ["taxAmount", "tax", "gstAmount"],
  taxRate: ["taxRate", "gstRate", "taxPercent", "taxPercentage", "gstPercent", "gstPercentage"],
  cgstRate: ["cgstRate", "centralGstRate", "cgstPercent", "cgstPercentage"],
  sgstRate: ["sgstRate", "stateGstRate", "sgstPercent", "sgstPercentage"],
  igstRate: ["igstRate", "integratedGstRate", "igstPercent", "igstPercentage"],
  tdsAmount: ["tdsAmount", "taxDeductedAtSource", "tdsDeducted", "tds"],
  tdsRate: ["tdsRate", "tdsPercent", "tdsPercentage"],
  tds194qAmount: ["tds194qAmount", "section194qAmount", "tdsPayable194q"],
  tds194qRate: ["tds194qRate", "section194qRate"],
  transportTdsAmount: ["transportTdsAmount", "goodsTransportTdsAmount", "freightTdsAmount"],
  transportTdsRate: ["transportTdsRate", "goodsTransportTdsRate", "freightTdsRate"],
  cgstTdsAmount: ["cgstTdsAmount", "cgstWithholdingAmount"],
  sgstTdsAmount: ["sgstTdsAmount", "sgstWithholdingAmount"],
  igstTdsAmount: ["igstTdsAmount", "igstWithholdingAmount"],
  gstTdsRate: ["gstTdsRate", "gstWithholdingRate"],
  tcsAmount: ["tcsAmount", "taxCollectedAtSource", "tcsCollected", "tcs"],
  roundOffAmount: ["roundOffAmount", "roundoffAmount", "roundingAmount", "roundOff"],
  totalAmount: ["totalAmount", "grandTotal", "documentTotal"],
  paymentTerms: ["paymentTerms", "paymentTerm", "termsOfPayment", "paymentCondition"],
  deliveryTerms: ["deliveryTerms", "deliveryTerm", "deliveryPeriod", "deliverySchedule", "deliveryCondition"],
  freightTerms: ["freightTerms", "freightTerm", "transportTerms", "transportationTerms", "freightCondition"],
  packingForwardingTerms: ["packingForwardingTerms", "packingTerms", "forwardingTerms", "pfTerms", "pAndFTerms", "packingAndForwarding"],
  priceBasis: ["priceBasis", "basisOfPrice", "pricingBasis", "rateBasis"],
  taxTerms: ["taxTerms", "gstTerms", "taxCondition", "dutiesAndTaxes"],
  inspectionTerms: ["inspectionTerms", "qualityTerms", "testingTerms", "testCertificateTerms"],
  warrantyTerms: ["warrantyTerms", "guaranteeTerms", "warrantyGuaranteeTerms"],
  termsAndConditions: ["termsAndConditions", "termsConditions", "commercialTerms", "specialTerms", "generalTerms", "remarks"],
  paidAmount: ["paidAmount", "amountPaid", "paidTollAmount", "tollAmount", "amountReceived", "receivedAmount"],
  statementAmount: ["statementAmount", "availableBalance", "availableBal", "avblBal", "balance", "debitAmount", "creditAmount", "transactionAmount"],
  freightAmount: ["freightAmount", "freight", "transportCharge"],
  freightGstRate: ["freightGstRate", "freightTaxRate", "transportGstRate"],
  advanceAmount: ["advanceAmount", "advancePaid"],
  toPayAmount: ["toPayAmount", "toPay", "ttbAmount"],
  itemDescription: ["itemDescription", "description", "productDescription"],
  materialGrade: ["materialGrade", "grade", "steelGrade"],
  itemQuantity: ["itemQuantity", "quantity", "qty"],
  unit: ["unit", "uom"],
  hsnSac: ["hsnSac", "hsn", "sac", "hsnCode"],
  batchNumber: ["batchNumber", "batchNo", "lotNumber"],
  heatNumber: ["heatNumber", "heatNo", "castLotNo"],
  vehicleNumber: ["vehicleNumber", "truckNumber", "lorryNumber", "vehicleNo", "truckNo"],
  registrationNumber: ["registrationNumber", "registrationNo", "rcNumber", "regnNumber"],
  ownerName: ["ownerName", "registeredOwnerName"],
  transporterName: ["transporterName", "transporter", "transportName", "carrierName"],
  driverName: ["driverName", "licenceHolderName", "licenseHolderName"],
  holderName: ["holderName", "nameOnCard", "panHolderName"],
  fatherName: ["fatherName", "fatherOrSpouseName"],
  panNumber: ["panNumber", "panNo"],
  fuelType: ["fuelType"],
  grossWeight: ["grossWeight", "grossWt"],
  tareWeight: ["tareWeight", "tareWt"],
  netWeight: ["netWeight", "netWt"],
  bankName: ["bankName"],
  accountNumber: ["accountNumber", "accountNo"],
  irnNumber: ["irnNumber", "irn"],
  ackNumber: ["ackNumber", "acknowledgementNumber", "acknowledgmentNumber"],
  transactionReference: ["transactionReference", "utrNumber", "referenceNumber", "paymentReference"],
  fastagReference: ["fastagReference", "fastagId", "tagId", "tagNumber", "tag", "transactionId"],
  fastagStatementReference: ["fastagStatementReference", "statementReferenceNumber", "statementReference"],
  fastagCustomerId: ["fastagCustomerId", "customerId", "customerID"],
  fastagCustomerName: ["fastagCustomerName", "customerName", "tagCustomerName"],
  statementPeriod: ["statementPeriod", "period"],
  statementDate: ["statementDate"],
  openingBalance: ["openingBalance", "openingBal"],
  creditAmount: ["creditAmount", "credit", "totalCredit"],
  debitAmount: ["debitAmount", "debit", "totalDebit"],
  closingBalance: ["closingBalance", "closingBal"],
  tripCount: ["tripCount", "totalTrips"],
  tollTransactionSummary: ["tollTransactionSummary", "transactionSummary", "tripSummary"],
  tollPlaza: ["tollPlaza", "plazaName", "tollLocation"],
  dispatchFrom: ["dispatchFrom", "originAddress", "dispatchAddress"],
  shipTo: ["shipTo", "deliveryAddress", "consigneeAddress"],
  routeFrom: ["routeFrom", "origin", "fromLocation"],
  routeTo: ["routeTo", "destination", "toLocation"],
  mapLocation: ["mapLocation", "address", "registeredAddress", "holderAddress"],
  photoTimestamp: ["photoTimestamp", "captureTimestamp", "evidenceTimestamp"],
  evidenceDescription: ["evidenceDescription", "photoDescription", "observation"],
  hasAuthorizedSignature: ["hasAuthorizedSignature", "authorizedSignature", "authorisedSignature", "signaturePresent", "hasSignature"],
  hasVendorStamp: ["hasVendorStamp", "vendorStamp", "supplierStamp", "sellerStamp", "stampPresent"],
  hasStoreStamp: ["hasStoreStamp", "storeStamp", "receivingStoreStamp", "warehouseStamp"],
  hasStoreSignature: ["hasStoreSignature", "storeSignature", "receivingSignature", "warehouseSignature"],
  hasGateStamp: ["hasGateStamp", "gateStamp", "gateEntryStamp", "securityStamp"],
};


export const EWAY_DATE_PATTERN =
  "(?:\\d{4}[/-]\\d{1,2}[/-]\\d{1,2}|\\d{1,2}[/. -]\\d{1,2}[/. -]\\d{2,4}|\\d{1,2}-[A-Za-z]{3}-\\d{2,4})(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM)?)?";


export const PARTY_CONTEXT_DOC_TYPES = new Set<DocType>([
  "Purchase Order",
  "Amended Purchase Order",
  "Invoice",
  "Tax Invoice",
]);


export const COMMERCIAL_TOTAL_DOC_TYPES = new Set<DocType>([
  "Purchase Order",
  "Amended Purchase Order",
  "Invoice",
  "Tax Invoice",
]);


export const WEIGHT_MISMATCH_FIELDS = new Set<FieldKey>(["grossWeight", "tareWeight", "netWeight"]);

export const VEHICLE_CONSENSUS_DOC_TYPE_WEIGHT: Partial<Record<DocType, number>> = {
  "E-Way Bill": 4,
  "Tax Invoice": 3,
  Invoice: 3,
  "Delivery Challan": 3,
  "Delivery Note": 3,
  "Lorry Receipt": 3,
  "Vehicle Registration Certificate": 2,
  "Transport Permit": 2,
  "Photo Evidence": 1,
};

export const VEHICLE_OCR_CORRECTABLE_DOC_TYPES = new Set<DocType>([
  "Delivery Challan",
  "Delivery Note",
  "Lorry Receipt",
  "Weighment Slip",
  "Transport Permit",
  "Photo Evidence",
]);
