import { normalizePurchaseAllocations } from "./allocations.mjs";
import { isEmittablePurchaseEwayBill } from "./voucher-xml.mjs";

function normalizeLoose(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeUnitToken(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizeHsn8(value) {
  return String(value ?? "").replace(/\D/g, "").slice(0, 8);
}

/**
 * Parses Tally quantity strings including alternate units ("10.500 MTS = 10,500 KGS")
 * and compound units ("10-500 MTS").
 */
export function parseTallyQuantityString(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return { value: NaN, unit: "" };
  const primary = raw.split("=")[0].trim();
  const compound = primary.match(/^([+-]?[\d,]+)-(\d+)\s*(.*)$/);
  if (compound) {
    return {
      value: Number(`${compound[1].replace(/,/g, "")}.${compound[2]}`),
      unit: normalizeUnitToken(compound[3]),
    };
  }
  const match = primary.match(/^([+-]?[\d,.]+)\s*(.*)$/);
  return match
    ? { value: Number(match[1].replace(/,/g, "")), unit: normalizeUnitToken(match[2]) }
    : { value: NaN, unit: "" };
}

export function parseTallyRateString(value) {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^([+-]?[\d,.]+)\s*(?:\/\s*(.*))?$/);
  return match
    ? { value: Number(match[1].replace(/,/g, "")), unit: normalizeUnitToken(match[2]) }
    : { value: NaN, unit: "" };
}

export function purchaseVoucherFinancialYearRange(value, { normalizeTallyDate }) {
  const normalized = normalizeTallyDate(value);
  const match = typeof normalized === "string" ? normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  if (!match) return { dateFrom: value, dateTo: value };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const startYear = month >= 4 ? year : year - 1;
  return {
    dateFrom: `${startYear}-04-01`,
    dateTo: `${startYear + 1}-03-31`,
  };
}

export function localIsoDate(date = new Date()) {
  const pad = (v) => String(v).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function purchaseDuplicateSearchRange(voucherDate, today = localIsoDate(), { normalizeTallyDate }) {
  const range = purchaseVoucherFinancialYearRange(voucherDate, { normalizeTallyDate });
  const voucherDay = normalizeTallyDate(voucherDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(range.dateFrom)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(range.dateTo))) {
    return range;
  }
  const latest = [today, voucherDay].filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value))).sort().pop();
  if (!latest || latest < range.dateFrom || latest >= range.dateTo) return range;
  return { dateFrom: range.dateFrom, dateTo: latest };
}

export function isPurchaseSourceDocumentVerified(voucher, payload) {
  const expectedPath = String(payload?.sourceDocumentPath || "").trim().toLowerCase();
  if (!expectedPath) return false;
  const actualPath = String(voucher?.sourceDocumentPath || "").trim().toLowerCase();
  const addOnPath = String(voucher?.linkDocumentPath || "").trim().toLowerCase();
  return (Boolean(actualPath) && actualPath === expectedPath) || (Boolean(addOnPath) && addOnPath === expectedPath);
}

export function purchaseVoucherReadbackComparison(voucher, payload, options = {}, helpers) {
  const { normalizeTallyDate, isSameTallyText } = helpers;
  const differences = [];
  let normalizedAllocations;
  try {
    normalizedAllocations = normalizePurchaseAllocations(payload);
  } catch {
    normalizedAllocations = {
      items: Array.isArray(payload?.items) ? payload.items : [],
      charges: Array.isArray(payload?.charges) ? payload.charges.filter((e) => e?.name && Number(e?.amount) !== 0) : [],
      withholdings: Array.isArray(payload?.withholdings) ? payload.withholdings.filter((e) => e?.name && Number(e?.amount) !== 0) : [],
      roundOff: payload?.ledgers?.roundOff?.name && Number(payload?.ledgers?.roundOff?.amount) !== 0 ? payload.ledgers.roundOff : null,
    };
  }

  const expectedItems = normalizedAllocations.items;
  const actualItems = Array.isArray(voucher?.inventoryEntries) ? voucher.inventoryEntries : [];
  const expectedPayable = Number(payload?.finalPayableAmount);
  const partyEntries = (voucher?.ledgerEntries || []).filter(
    (entry) => normalizeLoose(entry.ledgerName) === normalizeLoose(payload?.supplierLedgerName)
  );
  const partyEntry = partyEntries[0];
  const closeMoney = (left, right) => Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= 0.01;

  if (expectedItems.length !== actualItems.length) {
    differences.push(`Expected ${expectedItems.length} item line(s), Tally returned ${actualItems.length}.`);
  }

  // Score-based 1-to-1 item matching so duplicate stock items with different qty/rate/godown never mis-pair.
  const availableActualItems = actualItems.map((actual, index) => ({ actual, index, used: false }));
  const scoreItemMatch = (actual, expected) => {
    let score = 0;
    if (normalizeLoose(actual.stockItemName) === normalizeLoose(expected.stockItemName)) score += 10;
    if (normalizeLoose(actual.purchaseLedgerName) === normalizeLoose(expected.purchaseLedgerName)) score += 6;
    if (normalizeHsn8(actual.hsn) === normalizeHsn8(expected.hsn)) score += 4;
    if (closeMoney(Number(actual.amount || 0), Number(expected.taxableAmount))) score += 5;
    const aq = parseTallyQuantityString(actual.quantity);
    if (closeMoney(aq.value, Number(expected.quantity))) score += 3;
    const ar = parseTallyRateString(actual.rate);
    if (closeMoney(ar.value, Number(expected.rate))) score += 2;
    const expectedGodown = String(expected.godownName || "").trim();
    if (expectedGodown && normalizeLoose(actual.godownName) === normalizeLoose(expectedGodown)) score += 2;
    return score;
  };

  expectedItems.forEach((expected, index) => {
    const candidates = availableActualItems.filter((c) => !c.used);
    if (candidates.length === 0) return;
    candidates.sort((a, b) => scoreItemMatch(b.actual, expected) - scoreItemMatch(a.actual, expected));
    const matched = candidates[0];
    const actual = matched.actual;
    matched.used = true;

    if (normalizeLoose(actual.stockItemName) !== normalizeLoose(expected.stockItemName)) {
      differences.push(`Line ${index + 1} stock item differs.`);
    }
    if (normalizeHsn8(actual.hsn) !== normalizeHsn8(expected.hsn)) {
      differences.push(`Line ${index + 1} HSN differs.`);
    }
    const expectedAmount = Number(expected.taxableAmount);
    if (Number.isFinite(expectedAmount) && Math.abs(Number(actual.amount || 0) - expectedAmount) > 0.01) {
      differences.push(`Line ${index + 1} taxable amount differs.`);
    }
    if (normalizeLoose(actual.purchaseLedgerName) !== normalizeLoose(expected.purchaseLedgerName)) {
      differences.push(`Line ${index + 1} purchase ledger differs.`);
    }
    const actualQuantity = parseTallyQuantityString(actual.quantity);
    const shown = (value) => String(value ?? "").trim() || "nothing";
    if (!closeMoney(actualQuantity.value, Number(expected.quantity))) {
      differences.push(`Line ${index + 1} quantity differs (Tally: ${shown(actual.quantity)}, approved: ${shown(expected.quantity)} ${shown(expected.unit)}).`);
    }
    if (actualQuantity.unit && actualQuantity.unit !== normalizeUnitToken(expected.unit)) {
      differences.push(`Line ${index + 1} unit differs (Tally: ${shown(actual.quantity)}, approved: ${shown(expected.unit)}).`);
    }
    const actualRate = parseTallyRateString(actual.rate);
    if (!closeMoney(actualRate.value, Number(expected.rate))) {
      differences.push(`Line ${index + 1} rate differs (Tally: ${shown(actual.rate)}, approved: ${shown(expected.rate)}/${shown(expected.unit)}).`);
    }
    if (actualRate.unit && actualRate.unit !== normalizeUnitToken(expected.unit)) {
      differences.push(`Line ${index + 1} rate unit differs (Tally: ${shown(actual.rate)}, approved: ${shown(expected.unit)}).`);
    }
    const expectedGodownName = String(expected.godownName || "").trim();
    const expectedBatchName = String(expected.batchName || "").trim();
    if (expectedGodownName && normalizeLoose(actual.godownName) !== normalizeLoose(expectedGodownName)) {
      differences.push(`Line ${index + 1} godown differs.`);
    }
    if (expectedBatchName && normalizeLoose(actual.batchName) !== normalizeLoose(expectedBatchName)) {
      differences.push(`Line ${index + 1} batch differs.`);
    }
    if (Number(actual.signedAmount) >= 0) differences.push(`Line ${index + 1} accounting direction differs.`);
  });

  if (!partyEntry) {
    differences.push("Supplier ledger allocation was not returned by Tally.");
  } else if (partyEntries.length !== 1) {
    differences.push(`Expected one supplier ledger allocation, Tally returned ${partyEntries.length}.`);
  } else if (Number.isFinite(expectedPayable) && Math.abs(Math.abs(Number(partyEntry.amount || 0)) - expectedPayable) > 0.01) {
    differences.push("Final supplier payable differs.");
  }

  // Combine expected non-party ledger rows by ledger name + side so Tally's row collapsing never causes false mismatches.
  const expectedByLedgerAndSide = new Map();
  const addExpectedLedger = (name, signedAmount, role) => {
    const trimmed = String(name || "").trim();
    if (!trimmed || !Number.isFinite(signedAmount) || Math.abs(signedAmount) < 0.005) return;
    const side = signedAmount < 0 ? "dr" : "cr";
    const key = `${normalizeLoose(trimmed)}:${side}`;
    const existing = expectedByLedgerAndSide.get(key) || { name: trimmed, signedAmount: 0, role };
    existing.signedAmount = Math.round((existing.signedAmount + signedAmount) * 100) / 100;
    expectedByLedgerAndSide.set(key, existing);
  };

  for (const item of expectedItems) {
    addExpectedLedger(item?.purchaseLedgerName, -Math.abs(Number(item?.taxableAmount) || 0), "purchase ledger");
  }
  for (const charge of normalizedAllocations.charges) {
    const signed = charge.signedTallyPaise !== undefined ? charge.signedTallyPaise / 100 : -Number(charge.amount);
    addExpectedLedger(charge.name, signed, charge.kind || "allocation");
  }
  for (const deduction of normalizedAllocations.withholdings) {
    const signed = deduction.signedTallyPaise !== undefined ? deduction.signedTallyPaise / 100 : Math.abs(Number(deduction.amount));
    addExpectedLedger(deduction.name, signed, deduction.kind || "withholding");
  }
  if (normalizedAllocations.roundOff) {
    const r = normalizedAllocations.roundOff;
    const signed = r.signedTallyPaise !== undefined
      ? r.signedTallyPaise / 100
      : (Number(r.amount) > 0 ? -Math.abs(Number(r.amount)) : Math.abs(Number(r.amount)));
    addExpectedLedger(r.name, signed, "round_off");
  }

  const expectedSignedLedgerRows = [
    ...(payload?.supplierLedgerName && Number.isFinite(expectedPayable)
      ? [{ name: payload.supplierLedgerName, signedAmount: expectedPayable, role: "supplier", combinable: false }]
      : []),
    ...Array.from(expectedByLedgerAndSide.values()).map((entry) => ({ ...entry, combinable: true })),
  ];

  const actualLedgerRows = (voucher?.ledgerEntries || []).map((entry, index) => ({ ...entry, index, used: false }));
  for (const expected of expectedSignedLedgerRows) {
    const actual = actualLedgerRows.find(
      (entry) =>
        !entry.used &&
        normalizeLoose(entry.ledgerName) === normalizeLoose(expected.name) &&
        closeMoney(Number(entry.amount), expected.signedAmount)
    );
    if (actual) {
      actual.used = true;
      continue;
    }
    const sameLedgerRows = expected.combinable
      ? actualLedgerRows.filter(
          (entry) =>
            !entry.used &&
            normalizeLoose(entry.ledgerName) === normalizeLoose(expected.name) &&
            Math.sign(Number(entry.amount)) === Math.sign(expected.signedAmount)
        )
      : [];
    const splitTotal = sameLedgerRows.reduce((total, entry) => total + Number(entry.amount), 0);
    if (sameLedgerRows.length > 0 && closeMoney(splitTotal, expected.signedAmount)) {
      sameLedgerRows.forEach((entry) => { entry.used = true; });
    } else {
      differences.push(`${expected.name} ${expected.role} amount or accounting direction differs.`);
    }
  }

  for (const unexpected of actualLedgerRows.filter((entry) => !entry.used)) {
    differences.push(`Unexpected ledger allocation returned by Tally: ${unexpected.ledgerName}.`);
  }

  if (!options.ignoreVoucherDate && normalizeTallyDate(voucher?.date) !== normalizeTallyDate(payload?.voucherDate)) {
    differences.push("Tally voucher date differs.");
  }
  if (normalizeTallyDate(voucher?.referenceDate) !== normalizeTallyDate(payload?.supplierInvoiceDate)) {
    differences.push("Supplier invoice date differs.");
  }
  if (normalizeLoose(voucher?.reference) !== normalizeLoose(payload?.supplierInvoiceNumber)) {
    differences.push("Supplier invoice reference differs.");
  }

  const supplierBillAllocation = (voucher?.billAllocations || []).find(
    (allocation) => normalizeLoose(allocation.referenceName) === normalizeLoose(payload?.supplierInvoiceNumber)
  );
  if (!supplierBillAllocation) {
    differences.push("Supplier invoice bill reference was not returned by Tally.");
  } else {
    if (normalizeLoose(supplierBillAllocation.billType) !== normalizeLoose("New Ref")) {
      differences.push("Supplier invoice bill reference type differs from New Ref.");
    }
    if (
      !options.ignoreBillDate &&
      supplierBillAllocation.billDate &&
      normalizeTallyDate(supplierBillAllocation.billDate) !== normalizeTallyDate(payload?.voucherDate)
    ) {
      differences.push("Supplier outstanding bill date differs from the Tally voucher date.");
    }
    if (Number.isFinite(expectedPayable) && Math.abs(Number(supplierBillAllocation.amount || 0) - expectedPayable) > 0.01) {
      differences.push("Supplier outstanding bill amount differs.");
    }
  }

  // Only check e-way bill when it met the XML writer's emission criteria, and normalize digits identically.
  if (isEmittablePurchaseEwayBill(payload?.ewayBill)) {
    const expected = payload.ewayBill;
    const expectedDigits = String(expected.number).replace(/\D/g, "");
    const bill = voucher?.ewayBills?.find((entry) => String(entry.number || "").replace(/\D/g, "") === expectedDigits);
    if (!bill) {
      differences.push("Supplier e-way bill number was not returned by Tally.");
    } else {
      if (normalizeTallyDate(bill.date) !== normalizeTallyDate(expected.date)) {
        differences.push("Supplier e-way bill date differs.");
      }
      for (const [key, label] of [
        ["vehicleNumber", "vehicle"],
        ["transporterName", "transporter"],
        ["transportDocumentNumber", "transport document number"],
      ]) {
        if (expected[key] && !bill.transport?.some((row) => isSameTallyText(row[key], expected[key]))) {
          differences.push(`Supplier e-way bill ${label} differs.`);
        }
      }
    }
  }

  if (payload?.sourceDocumentPath && !options.ignoreSourceDocumentIdentity) {
    const expectedDocument = {
      path: String(payload.sourceDocumentPath).trim(),
      name: String(payload.sourceDocumentName || "").trim(),
      sha256: String(payload.sourceDocumentSha256 || "").trim().toUpperCase(),
      id: String(payload.sourceDocumentId || "").trim(),
    };
    const actualDocument = {
      path: String(voucher?.sourceDocumentPath || "").trim(),
      name: String(voucher?.sourceDocumentName || "").trim(),
      sha256: String(voucher?.sourceDocumentSha256 || "").trim().toUpperCase(),
      id: String(voucher?.sourceDocumentId || "").trim(),
    };
    const addOnPath = String(voucher?.linkDocumentPath || "").trim();
    const sharedFolderConfigured = Boolean(String(payload?.sourceDocumentFolder || "").trim());
    const kalikaFieldsAbsent = !actualDocument.path && !actualDocument.name && !actualDocument.sha256 && !actualDocument.id;

    if (kalikaFieldsAbsent && !addOnPath && !sharedFolderConfigured) {
      // Neither Kalika TDL nor shared-folder Attach Documents is active; nothing to verify in Tally.
    } else if (kalikaFieldsAbsent && !addOnPath && sharedFolderConfigured) {
      differences.push("Original invoice PDF path was not attached to the Tally voucher.");
    } else if (!actualDocument.path && addOnPath) {
      if (addOnPath.toLowerCase() !== expectedDocument.path.toLowerCase()) {
        differences.push("Original invoice PDF path was not attached to the Tally voucher.");
      }
    } else {
      if (!actualDocument.path || actualDocument.path.toLowerCase() !== expectedDocument.path.toLowerCase()) {
        differences.push("Original invoice PDF path was not attached to the Tally voucher.");
      }
      if (!actualDocument.name || actualDocument.name !== expectedDocument.name) {
        differences.push("Original invoice PDF name differs.");
      }
      if (!actualDocument.sha256 || actualDocument.sha256 !== expectedDocument.sha256) {
        differences.push("Original invoice PDF checksum differs.");
      }
      if (!actualDocument.id || actualDocument.id !== expectedDocument.id) {
        differences.push("Original invoice document identity differs.");
      }
    }
  }

  const vehicleInNarration = payload?.vehicleNumber &&
    String(voucher?.narration || "").replace(/[^a-z0-9]/gi, "").toLowerCase().includes(
      String(payload.vehicleNumber).replace(/[^a-z0-9]/gi, "").toLowerCase()
    );
  if (
    payload?.vehicleNumber &&
    !vehicleInNarration &&
    normalizeLoose(voucher?.vehicleNumber) !== normalizeLoose(payload.vehicleNumber)
  ) {
    differences.push("Vehicle number was not preserved on the Tally voucher.");
  }

  return differences;
}

export function existingPurchaseVoucherAttachmentDifferences(voucher, payload, helpers) {
  return purchaseVoucherReadbackComparison(
    voucher,
    payload,
    { ignoreVoucherDate: true, ignoreBillDate: true },
    helpers
  );
}

const DETAILED_PURCHASE_FETCH_FIELDS = [
  "Date", "EffectiveDate", "ReferenceDate", "VoucherTypeName", "VoucherNumber", "Reference",
  "PartyLedgerName", "MasterID", "AlterID", "GUID", "Narration", "IsCancelled", "IsOptional",
  "KalikaSourceDocumentPath", "KalikaSourceDocumentName", "KalikaSourceDocumentSha256",
  "KalikaSourceDocumentId", "KalikaVehicleNumber",
  "DocAttachDetail.*", "DocAttachDetail.UDFForLinkDocumentFile", "UDFForLinkDocumentFile",
  "AllLedgerEntries.*", "AllLedgerEntries.BillAllocations.Name",
  "AllLedgerEntries.BillAllocations.BillType", "AllLedgerEntries.BillAllocations.BillDate",
  "AllLedgerEntries.BillAllocations.Amount", "AllInventoryEntries.*",
  "EWayBillDetails.BillNumber", "EWayBillDetails.BillDate", "EWayBillDetails.TransportDetails.*",
].join(",");

export async function findPurchaseVouchersBySupplierLedger(tallyUrl, {
  companyName, supplierLedgerName, supplierInvoiceNumber, dateFrom, dateTo,
  exportCollection, tallyFormulaString, buildRequestedLedgerFormula, parseVoucherCollection,
  normalizeTallyDate, readTimeoutMs,
}) {
  const filterName = "KalikaPurchaseLedgerReference";
  const xml = await exportCollection(tallyUrl, {
    collectionName: "Autodealer Purchase Ledger Identity",
    tallyType: "Vouchers : Ledger",
    childOf: tallyFormulaString(supplierLedgerName),
    fetchFields: "Date,VoucherTypeName,VoucherNumber,Reference,PartyLedgerName,MasterID,GUID,IsCancelled,IsOptional",
    companyName,
    dateFrom,
    dateTo,
    formulae: [{ name: filterName, formula: buildRequestedLedgerFormula([supplierInvoiceNumber], ["$Reference"]) }],
    filterNames: [filterName],
    timeoutMs: readTimeoutMs,
  });
  if (!/<\/ENVELOPE\s*>/i.test(String(xml || ""))) {
    throw new Error("Tally did not return a complete supplier voucher list.");
  }
  return parseVoucherCollection(xml).filter((voucher) => {
    const date = normalizeTallyDate(voucher.date);
    return /purchase/i.test(String(voucher.voucherType || "")) &&
      !/^yes$/i.test(String(voucher.isCancelled || "")) &&
      !/^yes$/i.test(String(voucher.isOptional || "")) &&
      (!date || (date >= dateFrom && date <= dateTo)) &&
      normalizeLoose(voucher.reference) === normalizeLoose(supplierInvoiceNumber) &&
      normalizeLoose(voucher.partyLedgerName) === normalizeLoose(supplierLedgerName);
  });
}

export async function verifyPurchaseVoucherInTally(config, payload = {}, options = {}, dependencies = {}, helpers) {
  const {
    normalizeTallyUrl, normalizeTallyDate, isSameTallyText, tallyFormulaString,
    buildRequestedLedgerFormula, parseVoucherCollection, cashDiscountVoucherDateChunks,
    yieldTallyLane, exportTallyCollection, readTimeoutMs,
  } = helpers;
  const companyName = payload?.companyName || config?.companyName || null;
  const tallyUrl = normalizeTallyUrl(payload?.tallyUrl || config?.tallyUrl);
  const voucherDate = payload?.voucherDate || payload?.supplierInvoiceDate;
  const supplierInvoiceNumber = String(payload?.supplierInvoiceNumber || "").trim();
  const supplierLedgerName = String(payload?.supplierLedgerName || "").trim();

  if (!companyName || !voucherDate || !supplierInvoiceNumber || !supplierLedgerName) {
    throw new Error("Purchase voucher verification requires company, date, invoice number, and supplier ledger.");
  }

  const searchRange = options.searchFinancialYear
    ? purchaseDuplicateSearchRange(voucherDate, localIsoDate(), { normalizeTallyDate })
    : { dateFrom: voucherDate, dateTo: voucherDate };
  const preferredMasterId = String(options.preferredMasterId || "").trim();
  const hasPreferredMasterId = /^\d+$/.test(preferredMasterId);
  const identityFormulae = [
    { name: "KalikaPurchaseInvoiceReference", formula: buildRequestedLedgerFormula([supplierInvoiceNumber], ["$Reference"]) },
    { name: "KalikaPurchaseSupplier", formula: buildRequestedLedgerFormula([supplierLedgerName], ["$PartyLedgerName"]) },
  ];
  const exportCollection = dependencies.exportCollection || exportTallyCollection;

  const exportCandidates = async (dateFrom, dateTo, detailed, masterIdOverride = null) => {
    const targetMasterId = masterIdOverride || (hasPreferredMasterId ? preferredMasterId : null);
    const formulae = targetMasterId
      ? [{ name: "KalikaPurchaseMasterId", formula: `$MasterID = ${targetMasterId}` }]
      : identityFormulae;
    const xml = await exportCollection(tallyUrl, {
      collectionName: detailed ? "Autodealer Purchase Voucher Verification" : "Autodealer Purchase Voucher Identity",
      tallyType: "Voucher",
      fetchFields: detailed
        ? DETAILED_PURCHASE_FETCH_FIELDS
        : "Date,VoucherTypeName,VoucherNumber,Reference,PartyLedgerName,MasterID,GUID,IsCancelled,IsOptional",
      companyName,
      dateFrom,
      dateTo,
      formulae,
      filterNames: formulae.map((entry) => entry.name),
      timeoutMs: readTimeoutMs,
    });
    return parseVoucherCollection(xml).filter((voucher) => {
      if (!/purchase/i.test(String(voucher.voucherType || ""))) return false;
      if (/^yes$/i.test(String(voucher.isCancelled || ""))) return false;
      if (/^yes$/i.test(String(voucher.isOptional || ""))) return false;
      if (targetMasterId) {
        return String(voucher.masterId || "").trim() === String(targetMasterId).trim();
      }
      return normalizeLoose(voucher.reference) === normalizeLoose(supplierInvoiceNumber) &&
        normalizeLoose(voucher.partyLedgerName) === normalizeLoose(supplierLedgerName);
    });
  };

  let candidates = [];
  if (options.searchFinancialYear) {
    let ledgerScoped = null;
    if (!hasPreferredMasterId) {
      try {
        ledgerScoped = await findPurchaseVouchersBySupplierLedger(tallyUrl, {
          companyName, supplierLedgerName, supplierInvoiceNumber,
          dateFrom: searchRange.dateFrom, dateTo: searchRange.dateTo,
          exportCollection, tallyFormulaString, buildRequestedLedgerFormula,
          parseVoucherCollection, normalizeTallyDate, readTimeoutMs,
        });
      } catch (error) {
        console.warn(`Supplier-scoped purchase lookup failed; scanning the year instead: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (ledgerScoped) {
      candidates = ledgerScoped;
    } else {
      for (const chunk of cashDiscountVoucherDateChunks(searchRange.dateFrom, searchRange.dateTo)) {
        candidates.push(...await exportCandidates(chunk.dateFrom, chunk.dateTo, false));
        if (candidates.length > 1) break;
        await yieldTallyLane();
      }
    }
    if (candidates.length === 1) {
      const candidateDate = normalizeTallyDate(candidates[0].date) || voucherDate;
      const foundMasterId = /^\d+$/.test(String(candidates[0].masterId || "").trim())
        ? String(candidates[0].masterId).trim()
        : null;
      candidates = await exportCandidates(candidateDate, candidateDate, true, foundMasterId);
    }
  } else {
    candidates = await exportCandidates(searchRange.dateFrom, searchRange.dateTo, true);
  }

  if (candidates.length === 0) {
    return {
      success: true,
      result: { verificationStatus: "missing", supplierInvoiceNumber, supplierLedgerName, candidates: [] },
    };
  }
  if (candidates.length > 1) {
    return {
      success: true,
      result: { verificationStatus: "ambiguous", supplierInvoiceNumber, supplierLedgerName, candidates: candidates.slice(0, 10) },
    };
  }

  const voucher = candidates[0];
  const differences = purchaseVoucherReadbackComparison(
    voucher,
    payload,
    options.comparisonOptions,
    { normalizeTallyDate, isSameTallyText }
  );
  return {
    success: true,
    result: {
      verificationStatus: differences.length === 0 ? "verified" : "mismatch",
      differences,
      voucherId: voucher.masterId || voucher.voucherNumber || null,
      masterId: voucher.masterId || null,
      voucherNumber: voucher.voucherNumber || null,
      guid: voucher.guid || null,
      voucherDate: normalizeTallyDate(voucher.date),
      supplierInvoiceNumber,
      supplierLedgerName,
      voucher,
    },
  };
}
