import { normalizePurchaseAllocations, purchasePayloadMasterNames } from "./allocations.mjs";
import {
  existingPurchaseVoucherAttachmentDifferences,
  isPurchaseSourceDocumentVerified,
  verifyPurchaseVoucherInTally,
} from "./readback.mjs";
import { buildPurchaseVoucherXml, purchaseProposedVoucherNumber } from "./voucher-xml.mjs";

const normalizeLoose = (v) => String(v ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim().replace(/\s+/g, " ").toLowerCase();

function exactTallyMasterName(master) {
  const raw = typeof master?.rawName === "string" && master.rawName.trim() ? master.rawName : master?.name;
  return typeof raw === "string" && raw.trim() ? raw : "";
}

export function applyResolvedPurchaseMasterNames(payload, resolved) {
  if (!payload || !resolved) return payload;
  const pick = (map, value) => {
    if (!map || !value) return value;
    return map.get(normalizeLoose(value)) ?? value;
  };
  const remapEntry = (entry) => (entry && typeof entry === "object" && entry.name
    ? { ...entry, name: pick(resolved.ledgerExactNames, entry.name) }
    : entry);
  const remappedLedgers = payload.ledgers && typeof payload.ledgers === "object"
    ? Object.fromEntries(Object.entries(payload.ledgers).map(([k, v]) => [k, remapEntry(v)]))
    : payload.ledgers;
  return {
    ...payload,
    supplierLedgerName: pick(resolved.ledgerExactNames, payload.supplierLedgerName),
    items: Array.isArray(payload.items)
      ? payload.items.map((item) => ({
          ...item,
          stockItemName: pick(resolved.stockExactNames, item?.stockItemName),
          purchaseLedgerName: pick(resolved.ledgerExactNames, item?.purchaseLedgerName),
          ...(item?.godownName ? { godownName: pick(resolved.godownExactNames, item.godownName) } : {}),
        }))
      : payload.items,
    ...(Array.isArray(payload.charges) ? { charges: payload.charges.map(remapEntry) } : {}),
    ...(Array.isArray(payload.withholdings) ? { withholdings: payload.withholdings.map(remapEntry) } : {}),
    ...(remappedLedgers ? { ledgers: remappedLedgers } : {}),
  };
}

export async function readPurchaseVoucherNumbering(tallyUrl, companyName, helpers) {
  const { exportTallyCollection, buildRequestedLedgerFormula, extractBlocks, getAttribute, getTagText, cleanXmlText } = helpers;
  const filterName = "KalikaPurchaseVoucherType";
  const xml = await exportTallyCollection(tallyUrl, {
    collectionName: "Kalika Purchase Voucher Type Configuration", tallyType: "VoucherType",
    fetchFields: "Name,Parent,NumberingMethod,MethodOfVoucherNumbering", companyName,
    formulae: [{ name: filterName, formula: buildRequestedLedgerFormula(["Purchase"], ["$Name"]) }],
    filterNames: [filterName],
  });
  const block = extractBlocks(xml, "VOUCHERTYPE").find((e) => normalizeLoose(getAttribute(e, "NAME") || getTagText(e, "NAME")) === "purchase");
  const method = block ? cleanXmlText(getTagText(block, "NUMBERINGMETHOD") || getTagText(block, "METHODOFVOUCHERNUMBERING")) : "";
  return { method: method || "Automatic", acceptsProvidedNumber: /manual|override/i.test(method) };
}

function isExceptionApproved(payload, code, lineId = null) {
  const list = [
    ...(Array.isArray(payload?.validationOverrides?.blockers) ? payload.validationOverrides.blockers : []),
    ...(Array.isArray(payload?.validationAcknowledgement?.warnings) ? payload.validationAcknowledgement.warnings : []),
  ];
  return list.some((e) => {
    if (String(e?.code || "") !== code) return false;
    const approvedLine = String(e?.lineId || "").trim();
    return !approvedLine || !lineId || approvedLine === String(lineId);
  });
}

export async function validatePurchasePayloadMasters(tallyUrl, companyName, payload, helpers) {
  const { exportTallyCollection, buildRequestedLedgerFormula, parseMasterCollection } = helpers;
  const { ledgerNames, stockItemNames, godownNames } = purchasePayloadMasterNames(payload);
  if (ledgerNames.length === 0 || stockItemNames.length === 0) {
    throw new Error("Purchase voucher is missing its selected Tally ledgers or stock items.");
  }

  const LEDGER_FIELDS = "Name,Parent,GUID,PartyGSTIN,TaxType,GSTDutyHead,RateOfTaxCalculation";
  const STOCK_FIELDS = "Name,Parent,GUID,BaseUnits,OriginalBaseUnits,GSTHSNCode,HSNCode";
  const GODOWN_FIELDS = "Name,Parent,GUID";

  const fetchMasters = (collectionName, tallyType, fetchFields, filterName, names) =>
    names.length === 0 ? "" : exportTallyCollection(tallyUrl, {
      collectionName, tallyType, fetchFields, companyName,
      formulae: [{ name: filterName, formula: buildRequestedLedgerFormula(names, ["$Name"]) }],
      filterNames: [filterName],
    });

  const ledgerXml = await fetchMasters("Kalika Validate Purchase Ledgers", "Ledger", LEDGER_FIELDS, "KalikaRequestedPurchaseLedger", ledgerNames);
  const stockXml = await fetchMasters("Kalika Validate Purchase Stock", "StockItem", STOCK_FIELDS, "KalikaRequestedPurchaseStock", stockItemNames);
  const godownXml = await fetchMasters("Kalika Validate Purchase Godowns", "Godown", GODOWN_FIELDS, "KalikaRequestedPurchaseGodown", godownNames);

  const liveLedgers = new Map(parseMasterCollection(ledgerXml, "LEDGER").map((m) => [normalizeLoose(m.name), m]));
  const liveStocks = new Map(parseMasterCollection(stockXml, "STOCKITEM").map((m) => [normalizeLoose(m.name), m]));
  const liveGodowns = new Map(parseMasterCollection(godownXml, "GODOWN").map((m) => [normalizeLoose(m.name), m]));

  // Tally's $$IsEqual:$Name:"..." misses masters whose stored Tally name has extra/double
  // spaces, tabs, or leading/trailing spaces because cleanXmlText collapses whitespace.
  // When any requested master is missing from the exact-name query, fall back to an
  // unfiltered read for only that master type and match by normalized whitespace/case,
  // preserving Tally's exact verbatim rawName for the outgoing voucher XML.
  const backfillMissing = async (requestedNames, liveMap, collectionName, tallyType, fetchFields, tagName) => {
    if (!requestedNames.some((n) => !liveMap.has(normalizeLoose(n)))) return;
    const allXml = await exportTallyCollection(tallyUrl, { collectionName, tallyType, fetchFields, companyName });
    for (const m of parseMasterCollection(allXml, tagName)) {
      const key = normalizeLoose(m.name);
      if (key && !liveMap.has(key)) liveMap.set(key, m);
    }
  };
  await backfillMissing(ledgerNames, liveLedgers, "Kalika Validate Purchase Ledgers Fallback", "Ledger", LEDGER_FIELDS, "LEDGER");
  await backfillMissing(stockItemNames, liveStocks, "Kalika Validate Purchase Stock Fallback", "StockItem", STOCK_FIELDS, "STOCKITEM");
  await backfillMissing(godownNames, liveGodowns, "Kalika Validate Purchase Godowns Fallback", "Godown", GODOWN_FIELDS, "GODOWN");

  const missing = [
    ["Ledger", ledgerNames.filter((n) => !liveLedgers.has(normalizeLoose(n)))],
    ["Stock item", stockItemNames.filter((n) => !liveStocks.has(normalizeLoose(n)))],
    ["Godown", godownNames.filter((n) => !liveGodowns.has(normalizeLoose(n)))],
  ].filter(([, list]) => list.length > 0);
  if (missing.length > 0) {
    throw new Error([...missing.map(([label, list]) => `${label} no longer exists in live Tally: ${list.join(", ")}.`), "Refresh Purchase masters and review the changed selection before posting."].join(" "));
  }

  const supplier = liveLedgers.get(normalizeLoose(payload?.supplierLedgerName));
  const cleanGstin = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleanGstin(payload?.supplierGstin) && cleanGstin(supplier?.gstin) && cleanGstin(payload?.supplierGstin) !== cleanGstin(supplier?.gstin) &&
      !isExceptionApproved(payload, "SUPPLIER_LEDGER_GSTIN_MISMATCH")) {
    throw new Error(`${supplier.name} now uses GSTIN ${supplier.gstin} in Tally, not ${payload.supplierGstin}. Refresh and review the supplier.`);
  }

  const normalized = normalizePurchaseAllocations(payload);
  const wrongRolePatterns = { cgst: /\b(sgst|igst|state tax|integrated tax)\b/, sgst: /\b(cgst|igst|central tax|integrated tax)\b/, igst: /\b(cgst|sgst|central tax|state tax)\b/ };
  for (const charge of normalized.charges) {
    if (!wrongRolePatterns[charge.kind]) continue;
    const live = liveLedgers.get(normalizeLoose(charge.name));
    if (!live) continue;
    const id = [live.name, live.parent, live.raw?.taxType, live.raw?.gstDutyHead].filter(Boolean).join(" ").toLowerCase();
    if (/\boutput\b|\bsales?\b/.test(id) && !/\b(input|itc|purchase)\b/.test(id)) {
      throw new Error(`${live.name} is an output/sales tax ledger in Tally and cannot be used for Purchase input tax.`);
    }
    if (wrongRolePatterns[charge.kind].test(id)) {
      throw new Error(`${live.name} no longer matches the selected ${charge.kind.toUpperCase()} role in Tally.`);
    }
    const expRate = Number(charge.rate), liveRate = Number(live.taxRate);
    if (Number.isFinite(expRate) && Number.isFinite(liveRate) && Math.abs(expRate - liveRate) > 0.0001) {
      throw new Error(`${live.name} now uses ${live.taxRate}% in Tally, not ${charge.rate}%. Refresh and review the tax allocation.`);
    }
  }

  for (const item of normalized.items) {
    const live = liveStocks.get(normalizeLoose(item?.stockItemName));
    if (normalizeLoose(item?.unit) && normalizeLoose(live?.unitName) && normalizeLoose(item?.unit) !== normalizeLoose(live?.unitName) &&
        !isExceptionApproved(payload, "STOCK_ITEM_UNIT_MISMATCH", item?.lineId)) {
      throw new Error(`${live.name} now uses ${live.unitName} in Tally, not ${item.unit}. Refresh and review the item.`);
    }
    const selHsn = String(item?.hsn || "").replace(/\D/g, "").slice(0, 8);
    const liveHsn = String(live?.hsnCode || "").replace(/\D/g, "").slice(0, 8);
    if (selHsn && liveHsn && selHsn !== liveHsn && !isExceptionApproved(payload, "STOCK_ITEM_HSN_MISMATCH", item?.lineId)) {
      throw new Error(`${live.name} now uses HSN ${live.hsnCode} in Tally, not ${item.hsn}. Refresh and review the item.`);
    }
  }

  return {
    ledgerExactNames: new Map([...liveLedgers.entries()].map(([k, m]) => [k, exactTallyMasterName(m)])),
    stockExactNames: new Map([...liveStocks.entries()].map(([k, m]) => [k, exactTallyMasterName(m)])),
    godownExactNames: new Map([...liveGodowns.entries()].map(([k, m]) => [k, exactTallyMasterName(m)])),
  };
}

export async function postPurchaseVoucher(tallyUrl, payload, companyName, options = {}, helpers) {
  const {
    yieldTallyLane, readCompanyAddress, invokeTallyXml, requireCreatedVoucher,
    explainVoucherTallyError, normalizeTallyDate, isSameTallyText,
    PURCHASE_IMPORT_TIMEOUT_MS, PURCHASE_TIMEOUT_READBACK_RETRY_MS,
  } = helpers;
  const startedAt = Date.now();
  const timings = {};
  const measure = async (name, fn) => {
    const t0 = Date.now();
    try { return await fn(); } finally { timings[`${name}Ms`] = Date.now() - t0; }
  };
  const finish = (outcome, xml = null) => { timings.totalMs = Date.now() - startedAt; return { outcome: { ...outcome, result: { ...(outcome.result || {}), timings } }, xml }; };
  const fail = (error, result, xml = null) => finish({ success: false, error, result }, xml);

  options.onStage?.("checking_duplicates");
  const preflight = await measure("duplicateCheck", () =>
    verifyPurchaseVoucherInTally({ tallyUrl, companyName }, payload, {
      searchFinancialYear: true,
      comparisonOptions: { ignoreVoucherDate: true, ignoreBillDate: true, ignoreSourceDocumentIdentity: true },
    }, {}, helpers)
  );

  if (preflight.result?.verificationStatus === "verified") {
    const diffs = existingPurchaseVoucherAttachmentDifferences(preflight.result.voucher, payload, { normalizeTallyDate, isSameTallyText });
    if (diffs.length > 0) {
      return fail(
        "The Purchase voucher already exists in Tally, but its source PDF attachment does not match. Repair the existing voucher instead of creating a duplicate.",
        { possibleDuplicateInTally: true, attachmentRepairRequired: true, differences: diffs, verification: preflight.result }
      );
    }
    return finish({
      success: true,
      result: { ...preflight.result, alreadyInTally: true, sourceDocumentVerified: isPurchaseSourceDocumentVerified(preflight.result.voucher, payload), created: 0, altered: 0 },
    });
  }
  if (["ambiguous", "mismatch"].includes(preflight.result?.verificationStatus)) {
    return fail("An existing purchase voucher with this supplier invoice needs review before posting.", { possibleDuplicateInTally: true, verification: preflight.result });
  }
  if (payload?.verificationOnly === true) {
    return finish({ success: true, result: { ...preflight.result, verificationOnly: true, verifiedAbsent: preflight.result?.verificationStatus === "missing", created: 0, altered: 0 } });
  }

  await yieldTallyLane();
  options.onStage?.("validating_masters");
  const resolvedMasters = await measure("masterValidation", () => validatePurchasePayloadMasters(tallyUrl, companyName, payload, helpers));
  const numbering = await measure("voucherNumberingRead", () => readPurchaseVoucherNumbering(tallyUrl, companyName, helpers));
  const proposedVoucherNumber = String(payload?.voucherNumber || purchaseProposedVoucherNumber(payload, { normalizeTallyDate })).trim();
  const numberedPayload = numbering.acceptsProvidedNumber && proposedVoucherNumber
    ? { ...payload, useCustomVoucherNumber: true, voucherNumber: proposedVoucherNumber }
    : { ...payload, useCustomVoucherNumber: false, voucherNumber: undefined };

  let postingPayload = applyResolvedPurchaseMasterNames(numberedPayload, resolvedMasters);
  if (payload?.ewayBill && payload.ewayBill.toAddress === undefined) {
    const companyAddress = await readCompanyAddress(tallyUrl, companyName).catch(() => null);
    if (companyAddress) postingPayload = { ...postingPayload, ewayBill: { ...payload.ewayBill, consignee: companyAddress } };
  }

  const numberingMeta = {
    voucherNumberingMethod: numbering.method,
    proposedVoucherNumber: numbering.acceptsProvidedNumber ? proposedVoucherNumber : null,
    voucherNumberAssignedByTally: !numbering.acceptsProvidedNumber,
  };
  const verifiedResult = (readbackResult, extra, xml) => finish({
    success: true,
    result: { ...extra, ...readbackResult, verification: readbackResult, sourceDocumentVerified: isPurchaseSourceDocumentVerified(readbackResult.voucher, payload), ...numberingMeta },
  }, xml);

  const xml = buildPurchaseVoucherXml(postingPayload, companyName, helpers);
  let importOutcome;
  await yieldTallyLane();

  try {
    options.onStage?.("importing_voucher");
    importOutcome = requireCreatedVoucher(await measure("voucherImport", () => invokeTallyXml(tallyUrl, xml, PURCHASE_IMPORT_TIMEOUT_MS)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/timed out|abort/i.test(message)) {
      options.onStage?.("verifying_voucher", { lastVchId: null, created: null, altered: null });
      let timeoutReadback = null;
      try {
        timeoutReadback = await measure("timeoutReadback", async () => {
          let attempt = await verifyPurchaseVoucherInTally({ tallyUrl, companyName }, postingPayload, {}, {}, helpers);
          if (attempt.result?.verificationStatus === "missing") {
            await new Promise((r) => setTimeout(r, PURCHASE_TIMEOUT_READBACK_RETRY_MS));
            attempt = await verifyPurchaseVoucherInTally({ tallyUrl, companyName }, postingPayload, {}, {}, helpers);
          }
          return attempt;
        });
      } catch {
        timeoutReadback = null;
      }
      if (timeoutReadback?.result?.verificationStatus === "verified") {
        return verifiedResult(timeoutReadback.result, { importTimedOutButVerified: true }, xml);
      }
      return fail(
        "The Purchase voucher write was sent to Tally, but its result is uncertain. Verify the existing voucher before retrying.",
        { voucherCreatedButVerificationFailed: true, uncertainWrite: true, uncertaintyReason: "import_timeout", importError: message, timeoutReadbackStatus: timeoutReadback?.result?.verificationStatus ?? "failed", ...(timeoutReadback?.result ? { verification: timeoutReadback.result } : {}) },
        xml
      );
    }
    return fail(
      "The Purchase voucher write was sent to Tally, but its result is uncertain. Verify the existing voucher before retrying.",
      { voucherCreatedButVerificationFailed: true, uncertainWrite: true, uncertaintyReason: "import_transport_error", importError: message },
      xml
    );
  }

  if (!importOutcome.success) {
    const tallyAnswered = Number(importOutcome.result?.httpStatus || 0) >= 200 && Number(importOutcome.result?.httpStatus || 0) < 300;
    const importExceptions = Number(importOutcome.result?.exceptions || 0);
    if (tallyAnswered && importExceptions > 0) {
      // Only trust lastVchId when Tally reported CREATED > 0; otherwise match by supplier+invoice.
      const trustedMasterId = Number(importOutcome.result?.created || 0) > 0 ? importOutcome.result?.lastVchId : null;
      options.onStage?.("verifying_voucher", { lastVchId: trustedMasterId ?? null, created: importOutcome.result?.created ?? null, exceptions: importExceptions });
      try {
        const exReadback = await measure("exceptionReadbackVerification", () =>
          verifyPurchaseVoucherInTally({ tallyUrl, companyName }, postingPayload, {
            preferredMasterId: trustedMasterId, searchFinancialYear: true,
            comparisonOptions: { ignoreVoucherDate: true, ignoreBillDate: true, ignoreSourceDocumentIdentity: true },
          }, {}, helpers)
        );
        if (exReadback.result?.verificationStatus === "verified") {
          return verifiedResult(exReadback.result, { ...(importOutcome.result || {}), importReportedException: true }, xml);
        }
        if (exReadback.result?.verificationStatus === "missing") {
          return fail(
            `Tally moved the Purchase voucher to Import Exceptions (${importExceptions} exception${importExceptions === 1 ? "" : "s"}). No voucher was created. Clear or resolve that Import Exception in Tally before retrying; the connector will not send a second import against an abandoned exception.`,
            { ...(importOutcome.result || {}), verification: exReadback.result, verifiedAbsent: true, voucherCreated: false, lastVchId: null, voucherNumber: null, uncertainWrite: false, diagnosedReason: "tally_import_exception_requires_resolution", voucherNumberingMethod: numbering.method, proposedVoucherNumber: numbering.acceptsProvidedNumber ? proposedVoucherNumber : null },
            xml
          );
        }
        return fail(
          "Tally returned an import exception and the voucher read-back was inconclusive. Verify the voucher in Tally before retrying.",
          { ...(importOutcome.result || {}), verification: exReadback.result, uncertainWrite: true, uncertaintyReason: "exception_readback_inconclusive" },
          xml
        );
      } catch (error) {
        return fail(
          "Tally returned an import exception and the voucher could not be read back. Verify it in Tally before retrying.",
          { ...(importOutcome.result || {}), uncertainWrite: true, uncertaintyReason: "exception_readback_failed", verificationError: error instanceof Error ? error.message : String(error) },
          xml
        );
      }
    }
    const explained = explainVoucherTallyError(importOutcome, payload);
    const confirmedRejected = tallyAnswered && Number(importOutcome.result?.created || 0) === 0 && Number(importOutcome.result?.altered || 0) === 0 && importExceptions === 0;
    const isTimedOut = /timed out/i.test(importOutcome.error || "");
    return {
      outcome: {
        ...explained,
        result: {
          ...(explained.result || {}),
          ...(confirmedRejected ? { verifiedAbsent: true, voucherCreated: false } : {}),
          uncertainWrite: importOutcome.result?.httpStatus === null || isTimedOut,
          uncertaintyReason: isTimedOut ? "import_timeout" : null,
        },
      },
      xml,
    };
  }

  await yieldTallyLane();
  options.onStage?.("verifying_voucher", { lastVchId: importOutcome.result?.lastVchId ?? null, created: importOutcome.result?.created ?? null, altered: importOutcome.result?.altered ?? null });
  let readback;
  try {
    readback = await measure("readbackVerification", () =>
      verifyPurchaseVoucherInTally({ tallyUrl, companyName }, postingPayload, { preferredMasterId: importOutcome.result?.lastVchId }, {}, helpers)
    );
  } catch (error) {
    return fail(
      "Tally reported that it created the Purchase voucher, but read-back verification could not complete.",
      { ...(importOutcome.result || {}), voucherCreatedButVerificationFailed: true, uncertainWrite: true, uncertaintyReason: "readback_failed", verificationError: error instanceof Error ? error.message : String(error) },
      xml
    );
  }

  return readback.result?.verificationStatus === "verified"
    ? verifiedResult(readback.result, { ...(importOutcome.result || {}), retriedWithDefaultInventoryAllocation: false }, xml)
    : fail(
        "Tally created the Purchase voucher, but read-back verification did not match the approved preview.",
        { ...(importOutcome.result || {}), voucherCreatedButVerificationFailed: true, verification: readback.result, retriedWithDefaultInventoryAllocation: false },
        xml
      );
}
