import { normalizePurchaseAllocations } from "./allocations.mjs";
import { isEmittablePurchaseEwayBill } from "./voucher-xml.mjs";

const normalizeLoose = (v) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const normalizeUnitToken = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const normalizeHsn8 = (v) => String(v ?? "").replace(/\D/g, "").slice(0, 8);
const closeMoney = (l, r) => Number.isFinite(l) && Number.isFinite(r) && Math.abs(l - r) <= 0.01;
const shown = (v) => String(v ?? "").trim() || "nothing";

/** Parses Tally quantities including alternate ("10.500 MTS = 10,500 KGS") and compound ("10-500 MTS") units. */
export function parseTallyQuantityString(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return { value: NaN, unit: "" };
  const primary = raw.split("=")[0].trim();
  const compound = primary.match(/^([+-]?[\d,]+)-(\d+)\s*(.*)$/);
  if (compound) return { value: Number(`${compound[1].replace(/,/g, "")}.${compound[2]}`), unit: normalizeUnitToken(compound[3]) };
  const m = primary.match(/^([+-]?[\d,.]+)\s*(.*)$/);
  return m ? { value: Number(m[1].replace(/,/g, "")), unit: normalizeUnitToken(m[2]) } : { value: NaN, unit: "" };
}

export function parseTallyRateString(value) {
  const m = String(value ?? "").trim().match(/^([+-]?[\d,.]+)\s*(?:\/\s*(.*))?$/);
  return m ? { value: Number(m[1].replace(/,/g, "")), unit: normalizeUnitToken(m[2]) } : { value: NaN, unit: "" };
}

export function purchaseVoucherFinancialYearRange(value, { normalizeTallyDate }) {
  const m = String(normalizeTallyDate(value) || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { dateFrom: value, dateTo: value };
  const startYear = Number(m[2]) >= 4 ? Number(m[1]) : Number(m[1]) - 1;
  return { dateFrom: `${startYear}-04-01`, dateTo: `${startYear + 1}-03-31` };
}

export function localIsoDate(date = new Date()) {
  const pad = (v) => String(v).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function purchaseDuplicateSearchRange(voucherDate, today = localIsoDate(), { normalizeTallyDate }) {
  const range = purchaseVoucherFinancialYearRange(voucherDate, { normalizeTallyDate });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(range.dateFrom)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(range.dateTo))) return range;
  const latest = [today, normalizeTallyDate(voucherDate)].filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v))).sort().pop();
  return !latest || latest < range.dateFrom || latest >= range.dateTo ? range : { dateFrom: range.dateFrom, dateTo: latest };
}

export function isPurchaseSourceDocumentVerified(voucher, payload) {
  const expected = String(payload?.sourceDocumentPath || "").trim().toLowerCase();
  if (!expected) return false;
  return [voucher?.sourceDocumentPath, voucher?.linkDocumentPath].some((p) => {
    const clean = String(p || "").trim().toLowerCase();
    return Boolean(clean) && clean === expected;
  });
}

function compareItems(expectedItems, actualItems, differences) {
  if (expectedItems.length !== actualItems.length) {
    differences.push(`Expected ${expectedItems.length} item line(s), Tally returned ${actualItems.length}.`);
  }
  const pool = actualItems.map((actual, index) => ({ actual, index, used: false }));
  const score = (a, e) =>
    (normalizeLoose(a.stockItemName) === normalizeLoose(e.stockItemName) ? 10 : 0) +
    (normalizeLoose(a.purchaseLedgerName) === normalizeLoose(e.purchaseLedgerName) ? 6 : 0) +
    (normalizeHsn8(a.hsn) === normalizeHsn8(e.hsn) ? 4 : 0) +
    (closeMoney(Number(a.amount || 0), Number(e.taxableAmount)) ? 5 : 0) +
    (closeMoney(parseTallyQuantityString(a.quantity).value, Number(e.quantity)) ? 3 : 0) +
    (closeMoney(parseTallyRateString(a.rate).value, Number(e.rate)) ? 2 : 0) +
    (String(e.godownName || "").trim() && normalizeLoose(a.godownName) === normalizeLoose(e.godownName) ? 2 : 0);

  expectedItems.forEach((expected, index) => {
    const candidates = pool.filter((c) => !c.used);
    if (candidates.length === 0) return;
    candidates.sort((a, b) => score(b.actual, expected) - score(a.actual, expected));
    const matched = candidates[0];
    matched.used = true;
    const actual = matched.actual;
    const n = index + 1;

    if (normalizeLoose(actual.stockItemName) !== normalizeLoose(expected.stockItemName)) differences.push(`Line ${n} stock item differs.`);
    if (normalizeHsn8(actual.hsn) !== normalizeHsn8(expected.hsn)) differences.push(`Line ${n} HSN differs.`);
    if (Number.isFinite(Number(expected.taxableAmount)) && !closeMoney(Number(actual.amount || 0), Number(expected.taxableAmount))) differences.push(`Line ${n} taxable amount differs.`);
    if (normalizeLoose(actual.purchaseLedgerName) !== normalizeLoose(expected.purchaseLedgerName)) differences.push(`Line ${n} purchase ledger differs.`);

    const aq = parseTallyQuantityString(actual.quantity);
    const ar = parseTallyRateString(actual.rate);
    const expUnit = normalizeUnitToken(expected.unit);
    if (!closeMoney(aq.value, Number(expected.quantity))) differences.push(`Line ${n} quantity differs (Tally: ${shown(actual.quantity)}, approved: ${shown(expected.quantity)} ${shown(expected.unit)}).`);
    if (aq.unit && aq.unit !== expUnit) differences.push(`Line ${n} unit differs (Tally: ${shown(actual.quantity)}, approved: ${shown(expected.unit)}).`);
    if (!closeMoney(ar.value, Number(expected.rate))) differences.push(`Line ${n} rate differs (Tally: ${shown(actual.rate)}, approved: ${shown(expected.rate)}/${shown(expected.unit)}).`);
    if (ar.unit && ar.unit !== expUnit) differences.push(`Line ${n} rate unit differs (Tally: ${shown(actual.rate)}, approved: ${shown(expected.unit)}).`);
    if (String(expected.godownName || "").trim() && normalizeLoose(actual.godownName) !== normalizeLoose(expected.godownName)) differences.push(`Line ${n} godown differs.`);
    if (String(expected.batchName || "").trim() && normalizeLoose(actual.batchName) !== normalizeLoose(expected.batchName)) differences.push(`Line ${n} batch differs.`);
    if (Number(actual.signedAmount) >= 0) differences.push(`Line ${n} accounting direction differs.`);
  });
}

function compareLedgers(voucher, payload, allocs, expectedPayable, differences) {
  const partyEntries = (voucher?.ledgerEntries || []).filter((e) => normalizeLoose(e.ledgerName) === normalizeLoose(payload?.supplierLedgerName));
  if (!partyEntries[0]) differences.push("Supplier ledger allocation was not returned by Tally.");
  else if (partyEntries.length !== 1) differences.push(`Expected one supplier ledger allocation, Tally returned ${partyEntries.length}.`);
  else if (Number.isFinite(expectedPayable) && Math.abs(Math.abs(Number(partyEntries[0].amount || 0)) - expectedPayable) > 0.01) differences.push("Final supplier payable differs.");

  const byLedgerSide = new Map();
  const add = (name, signed, role) => {
    const trimmed = String(name || "").trim();
    if (!trimmed || !Number.isFinite(signed) || Math.abs(signed) < 0.005) return;
    const key = `${normalizeLoose(trimmed)}:${signed < 0 ? "dr" : "cr"}`;
    const cur = byLedgerSide.get(key) || { name: trimmed, signedAmount: 0, role };
    cur.signedAmount = Math.round((cur.signedAmount + signed) * 100) / 100;
    byLedgerSide.set(key, cur);
  };
  for (const item of allocs.items) add(item?.purchaseLedgerName, -Math.abs(Number(item?.taxableAmount) || 0), "purchase ledger");
  for (const c of allocs.charges) add(c.name, c.signedTallyPaise !== undefined ? c.signedTallyPaise / 100 : -Number(c.amount), c.kind || "allocation");
  for (const d of allocs.withholdings) add(d.name, d.signedTallyPaise !== undefined ? d.signedTallyPaise / 100 : Math.abs(Number(d.amount)), d.kind || "withholding");
  if (allocs.roundOff) {
    const r = allocs.roundOff;
    add(r.name, r.signedTallyPaise !== undefined ? r.signedTallyPaise / 100 : (Number(r.amount) > 0 ? -Math.abs(Number(r.amount)) : Math.abs(Number(r.amount))), "round_off");
  }

  const expectedRows = [
    ...(payload?.supplierLedgerName && Number.isFinite(expectedPayable) ? [{ name: payload.supplierLedgerName, signedAmount: expectedPayable, role: "supplier", combinable: false }] : []),
    ...Array.from(byLedgerSide.values()).map((e) => ({ ...e, combinable: true })),
  ];
  const actualRows = (voucher?.ledgerEntries || []).map((e, i) => ({ ...e, index: i, used: false }));
  for (const exp of expectedRows) {
    const exact = actualRows.find((a) => !a.used && normalizeLoose(a.ledgerName) === normalizeLoose(exp.name) && closeMoney(Number(a.amount), exp.signedAmount));
    if (exact) { exact.used = true; continue; }
    const same = exp.combinable ? actualRows.filter((a) => !a.used && normalizeLoose(a.ledgerName) === normalizeLoose(exp.name) && Math.sign(Number(a.amount)) === Math.sign(exp.signedAmount)) : [];
    if (same.length > 0 && closeMoney(same.reduce((t, a) => t + Number(a.amount), 0), exp.signedAmount)) {
      same.forEach((a) => { a.used = true; });
    } else {
      differences.push(`${exp.name} ${exp.role} amount or accounting direction differs.`);
    }
  }
  for (const extra of actualRows.filter((a) => !a.used)) differences.push(`Unexpected ledger allocation returned by Tally: ${extra.ledgerName}.`);
}

export function purchaseVoucherReadbackComparison(voucher, payload, options = {}, helpers) {
  const { normalizeTallyDate, isSameTallyText } = helpers;
  const differences = [];
  let allocs;
  try {
    allocs = normalizePurchaseAllocations(payload);
  } catch {
    allocs = {
      items: Array.isArray(payload?.items) ? payload.items : [],
      charges: Array.isArray(payload?.charges) ? payload.charges.filter((e) => e?.name && Number(e?.amount) !== 0) : [],
      withholdings: Array.isArray(payload?.withholdings) ? payload.withholdings.filter((e) => e?.name && Number(e?.amount) !== 0) : [],
      roundOff: payload?.ledgers?.roundOff?.name && Number(payload?.ledgers?.roundOff?.amount) !== 0 ? payload.ledgers.roundOff : null,
    };
  }
  const expectedPayable = Number(payload?.finalPayableAmount);
  compareItems(allocs.items, Array.isArray(voucher?.inventoryEntries) ? voucher.inventoryEntries : [], differences);
  compareLedgers(voucher, payload, allocs, expectedPayable, differences);

  if (!options.ignoreVoucherDate && normalizeTallyDate(voucher?.date) !== normalizeTallyDate(payload?.voucherDate)) differences.push("Tally voucher date differs.");
  if (normalizeTallyDate(voucher?.referenceDate) !== normalizeTallyDate(payload?.supplierInvoiceDate)) differences.push("Supplier invoice date differs.");
  if (normalizeLoose(voucher?.reference) !== normalizeLoose(payload?.supplierInvoiceNumber)) differences.push("Supplier invoice reference differs.");

  const billAlloc = (voucher?.billAllocations || []).find((a) => normalizeLoose(a.referenceName) === normalizeLoose(payload?.supplierInvoiceNumber));
  if (!billAlloc) {
    differences.push("Supplier invoice bill reference was not returned by Tally.");
  } else {
    if (normalizeLoose(billAlloc.billType) !== "new ref") differences.push("Supplier invoice bill reference type differs from New Ref.");
    if (!options.ignoreBillDate && billAlloc.billDate && normalizeTallyDate(billAlloc.billDate) !== normalizeTallyDate(payload?.voucherDate)) {
      differences.push("Supplier outstanding bill date differs from the Tally voucher date.");
    }
    if (Number.isFinite(expectedPayable) && !closeMoney(Number(billAlloc.amount || 0), expectedPayable)) differences.push("Supplier outstanding bill amount differs.");
  }

  if (isEmittablePurchaseEwayBill(payload?.ewayBill)) {
    const exp = payload.ewayBill;
    const digits = String(exp.number).replace(/\D/g, "");
    const bill = voucher?.ewayBills?.find((e) => String(e.number || "").replace(/\D/g, "") === digits);
    if (!bill) {
      differences.push("Supplier e-way bill number was not returned by Tally.");
    } else {
      if (normalizeTallyDate(bill.date) !== normalizeTallyDate(exp.date)) differences.push("Supplier e-way bill date differs.");
      for (const [k, label] of [["vehicleNumber", "vehicle"], ["transporterName", "transporter"], ["transportDocumentNumber", "transport document number"]]) {
        if (exp[k] && !bill.transport?.some((r) => isSameTallyText(r[k], exp[k]))) differences.push(`Supplier e-way bill ${label} differs.`);
      }
    }
  }

  if (payload?.sourceDocumentPath && !options.ignoreSourceDocumentIdentity) {
    const expDoc = { path: String(payload.sourceDocumentPath).trim(), name: String(payload.sourceDocumentName || "").trim(), sha256: String(payload.sourceDocumentSha256 || "").trim().toUpperCase(), id: String(payload.sourceDocumentId || "").trim() };
    const actDoc = { path: String(voucher?.sourceDocumentPath || "").trim(), name: String(voucher?.sourceDocumentName || "").trim(), sha256: String(voucher?.sourceDocumentSha256 || "").trim().toUpperCase(), id: String(voucher?.sourceDocumentId || "").trim() };
    const addOnPath = String(voucher?.linkDocumentPath || "").trim();
    const sharedFolder = Boolean(String(payload?.sourceDocumentFolder || "").trim());
    const kalikaAbsent = !actDoc.path && !actDoc.name && !actDoc.sha256 && !actDoc.id;
    if (kalikaAbsent && !addOnPath && sharedFolder) {
      differences.push("Original invoice PDF path was not attached to the Tally voucher.");
    } else if (!actDoc.path && addOnPath) {
      if (addOnPath.toLowerCase() !== expDoc.path.toLowerCase()) differences.push("Original invoice PDF path was not attached to the Tally voucher.");
    } else if (!kalikaAbsent) {
      if (!actDoc.path || actDoc.path.toLowerCase() !== expDoc.path.toLowerCase()) differences.push("Original invoice PDF path was not attached to the Tally voucher.");
      if (!actDoc.name || actDoc.name !== expDoc.name) differences.push("Original invoice PDF name differs.");
      if (!actDoc.sha256 || actDoc.sha256 !== expDoc.sha256) differences.push("Original invoice PDF checksum differs.");
      if (!actDoc.id || actDoc.id !== expDoc.id) differences.push("Original invoice document identity differs.");
    }
  }

  const cleanAlnum = (s) => String(s || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const vehicleInNarration = payload?.vehicleNumber && cleanAlnum(voucher?.narration).includes(cleanAlnum(payload.vehicleNumber));
  if (payload?.vehicleNumber && !vehicleInNarration && normalizeLoose(voucher?.vehicleNumber) !== normalizeLoose(payload.vehicleNumber)) {
    differences.push("Vehicle number was not preserved on the Tally voucher.");
  }
  return differences;
}

export function existingPurchaseVoucherAttachmentDifferences(voucher, payload, helpers) {
  return purchaseVoucherReadbackComparison(voucher, payload, { ignoreVoucherDate: true, ignoreBillDate: true }, helpers);
}

const SUMMARY_FIELDS = "Date,VoucherTypeName,VoucherNumber,Reference,PartyLedgerName,MasterID,GUID,IsCancelled,IsOptional";
const DETAILED_PURCHASE_FETCH_FIELDS = [
  "Date", "EffectiveDate", "ReferenceDate", "VoucherTypeName", "VoucherNumber", "Reference",
  "PartyLedgerName", "MasterID", "AlterID", "GUID", "Narration", "IsCancelled", "IsOptional",
  "KalikaSourceDocumentPath", "KalikaSourceDocumentName", "KalikaSourceDocumentSha256",
  "KalikaSourceDocumentId", "KalikaVehicleNumber",
  "DocAttachDetail.*", "DocAttachDetail.UDFForLinkDocumentFile", "UDFForLinkDocumentFile",
  "AllLedgerEntries.*", "AllLedgerEntries.BillAllocations.Name",
  "AllLedgerEntries.BillAllocations.BillType", "AllLedgerEntries.BillAllocations.BillDate",
  "AllLedgerEntries.BillAllocations.Amount", "AllInventoryEntries.*",
  "EWayBillDetails.BillNumber", "EWayBillDetails.BillDate",
  "EWayBillDetails.TransportDetails.*", "EWayBillDetails.TransportDetails.DocumentNumber",
].join(",");

const isActivePurchase = (v) =>
  /purchase/i.test(String(v.voucherType || "")) &&
  !/^yes$/i.test(String(v.isCancelled || "")) &&
  !/^yes$/i.test(String(v.isOptional || ""));

export async function findPurchaseVouchersBySupplierLedger(tallyUrl, {
  companyName, supplierLedgerName, supplierInvoiceNumber, dateFrom, dateTo,
  exportCollection, tallyFormulaString, buildRequestedLedgerFormula, parseVoucherCollection, normalizeTallyDate, readTimeoutMs,
}) {
  const filterName = "KalikaPurchaseLedgerReference";
  const xml = await exportCollection(tallyUrl, {
    collectionName: "Autodealer Purchase Ledger Identity", tallyType: "Vouchers : Ledger",
    childOf: tallyFormulaString(supplierLedgerName), fetchFields: SUMMARY_FIELDS,
    companyName, dateFrom, dateTo,
    formulae: [{ name: filterName, formula: buildRequestedLedgerFormula([supplierInvoiceNumber], ["$Reference"]) }],
    filterNames: [filterName], timeoutMs: readTimeoutMs,
  });
  if (!/<\/ENVELOPE\s*>/i.test(String(xml || ""))) throw new Error("Tally did not return a complete supplier voucher list.");
  return parseVoucherCollection(xml).filter((v) => {
    const date = normalizeTallyDate(v.date);
    return isActivePurchase(v) && (!date || (date >= dateFrom && date <= dateTo)) &&
      normalizeLoose(v.reference) === normalizeLoose(supplierInvoiceNumber) &&
      normalizeLoose(v.partyLedgerName) === normalizeLoose(supplierLedgerName);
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
  const hasPreferred = /^\d+$/.test(preferredMasterId);
  const identityFormulae = [
    { name: "KalikaPurchaseInvoiceReference", formula: buildRequestedLedgerFormula([supplierInvoiceNumber], ["$Reference"]) },
    { name: "KalikaPurchaseSupplier", formula: buildRequestedLedgerFormula([supplierLedgerName], ["$PartyLedgerName"]) },
  ];
  const exportCollection = dependencies.exportCollection || exportTallyCollection;

  const exportCandidates = async (dateFrom, dateTo, detailed, masterIdOverride = null) => {
    const targetId = masterIdOverride || (hasPreferred ? preferredMasterId : null);
    const formulae = targetId ? [{ name: "KalikaPurchaseMasterId", formula: `$MasterID = ${targetId}` }] : identityFormulae;
    const xml = await exportCollection(tallyUrl, {
      collectionName: detailed ? "Autodealer Purchase Voucher Verification" : "Autodealer Purchase Voucher Identity",
      tallyType: "Voucher", fetchFields: detailed ? DETAILED_PURCHASE_FETCH_FIELDS : SUMMARY_FIELDS,
      companyName, dateFrom, dateTo, formulae, filterNames: formulae.map((e) => e.name), timeoutMs: readTimeoutMs,
    });
    return parseVoucherCollection(xml).filter((v) => {
      if (!isActivePurchase(v)) return false;
      if (targetId) return String(v.masterId || "").trim() === String(targetId).trim();
      return normalizeLoose(v.reference) === normalizeLoose(supplierInvoiceNumber) && normalizeLoose(v.partyLedgerName) === normalizeLoose(supplierLedgerName);
    });
  };

  let candidates = [];
  if (options.searchFinancialYear) {
    let ledgerScoped = null;
    if (!hasPreferred) {
      try {
        ledgerScoped = await findPurchaseVouchersBySupplierLedger(tallyUrl, {
          companyName, supplierLedgerName, supplierInvoiceNumber, dateFrom: searchRange.dateFrom, dateTo: searchRange.dateTo,
          exportCollection, tallyFormulaString, buildRequestedLedgerFormula, parseVoucherCollection, normalizeTallyDate, readTimeoutMs,
        });
      } catch (err) {
        console.warn(`Supplier-scoped purchase lookup failed; scanning the year instead: ${err instanceof Error ? err.message : err}`);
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
      const foundId = /^\d+$/.test(String(candidates[0].masterId || "").trim()) ? String(candidates[0].masterId).trim() : null;
      candidates = await exportCandidates(candidateDate, candidateDate, true, foundId);
    }
  } else {
    candidates = await exportCandidates(searchRange.dateFrom, searchRange.dateTo, true);
  }

  if (candidates.length !== 1) {
    return {
      success: true,
      result: {
        verificationStatus: candidates.length === 0 ? "missing" : "ambiguous",
        supplierInvoiceNumber, supplierLedgerName,
        candidates: candidates.length === 0 ? [] : candidates.slice(0, 10),
      },
    };
  }

  const voucher = candidates[0];
  const differences = purchaseVoucherReadbackComparison(voucher, payload, options.comparisonOptions, { normalizeTallyDate, isSameTallyText });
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
      supplierInvoiceNumber, supplierLedgerName, voucher,
    },
  };
}
