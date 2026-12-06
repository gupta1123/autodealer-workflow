import { normalizePurchaseAllocations, purchasePayloadMasterNames } from "./allocations.mjs";
import {
  existingPurchaseVoucherAttachmentDifferences,
  isPurchaseSourceDocumentVerified,
  verifyPurchaseVoucherInTally,
} from "./readback.mjs";
import { buildPurchaseVoucherXml, purchaseProposedVoucherNumber } from "./voucher-xml.mjs";

function normalizeLoose(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export async function readPurchaseVoucherNumbering(tallyUrl, companyName, helpers) {
  const { exportTallyCollection, buildRequestedLedgerFormula, extractBlocks, getAttribute, getTagText, cleanXmlText } = helpers;
  const filterName = "KalikaPurchaseVoucherType";
  const xml = await exportTallyCollection(tallyUrl, {
    collectionName: "Kalika Purchase Voucher Type Configuration",
    tallyType: "VoucherType",
    fetchFields: "Name,Parent,NumberingMethod,MethodOfVoucherNumbering",
    companyName,
    formulae: [{ name: filterName, formula: buildRequestedLedgerFormula(["Purchase"], ["$Name"]) }],
    filterNames: [filterName],
  });
  const block = extractBlocks(xml, "VOUCHERTYPE").find(
    (entry) => normalizeLoose(getAttribute(entry, "NAME") || getTagText(entry, "NAME")) === "purchase"
  );
  const method = block
    ? cleanXmlText(getTagText(block, "NUMBERINGMETHOD") || getTagText(block, "METHODOFVOUCHERNUMBERING"))
    : "";
  return {
    method: method || "Automatic",
    acceptsProvidedNumber: /manual|override/i.test(method),
  };
}

function purchaseValidationExceptionApproved(payload, code, lineId = null) {
  const approvedBlockers = Array.isArray(payload?.validationOverrides?.blockers) ? payload.validationOverrides.blockers : [];
  const acknowledgedWarnings = Array.isArray(payload?.validationAcknowledgement?.warnings) ? payload.validationAcknowledgement.warnings : [];
  return [...approvedBlockers, ...acknowledgedWarnings].some((entry) => {
    if (String(entry?.code || "") !== code) return false;
    const approvedLineId = String(entry?.lineId || "").trim();
    return !approvedLineId || !lineId || approvedLineId === String(lineId);
  });
}

export async function validatePurchasePayloadMasters(tallyUrl, companyName, payload, helpers) {
  const { exportTallyCollection, buildRequestedLedgerFormula, parseMasterCollection } = helpers;
  const { ledgerNames, stockItemNames, godownNames } = purchasePayloadMasterNames(payload);
  if (ledgerNames.length === 0 || stockItemNames.length === 0) {
    throw new Error("Purchase voucher is missing its selected Tally ledgers or stock items.");
  }

  const ledgerXml = await exportTallyCollection(tallyUrl, {
    collectionName: "Kalika Validate Purchase Ledgers",
    tallyType: "Ledger",
    fetchFields: "Name,Parent,GUID,PartyGSTIN,TaxType,GSTDutyHead,RateOfTaxCalculation",
    companyName,
    formulae: [{ name: "KalikaRequestedPurchaseLedger", formula: buildRequestedLedgerFormula(ledgerNames, ["$Name"]) }],
    filterNames: ["KalikaRequestedPurchaseLedger"],
  });
  const stockXml = await exportTallyCollection(tallyUrl, {
    collectionName: "Kalika Validate Purchase Stock",
    tallyType: "StockItem",
    fetchFields: "Name,Parent,GUID,BaseUnits,OriginalBaseUnits,GSTHSNCode,HSNCode",
    companyName,
    formulae: [{ name: "KalikaRequestedPurchaseStock", formula: buildRequestedLedgerFormula(stockItemNames, ["$Name"]) }],
    filterNames: ["KalikaRequestedPurchaseStock"],
  });
  const godownXml = godownNames.length > 0
    ? await exportTallyCollection(tallyUrl, {
        collectionName: "Kalika Validate Purchase Godowns",
        tallyType: "Godown",
        fetchFields: "Name,Parent,GUID",
        companyName,
        formulae: [{ name: "KalikaRequestedPurchaseGodown", formula: buildRequestedLedgerFormula(godownNames, ["$Name"]) }],
        filterNames: ["KalikaRequestedPurchaseGodown"],
      })
    : "";

  const liveLedgerByName = new Map(parseMasterCollection(ledgerXml, "LEDGER").map((master) => [normalizeLoose(master.name), master]));
  const liveStockByName = new Map(parseMasterCollection(stockXml, "STOCKITEM").map((master) => [normalizeLoose(master.name), master]));
  const liveGodownNames = new Set(parseMasterCollection(godownXml, "GODOWN").map((master) => normalizeLoose(master.name)));
  const missingLedgers = ledgerNames.filter((name) => !liveLedgerByName.has(normalizeLoose(name)));
  const missingStockItems = stockItemNames.filter((name) => !liveStockByName.has(normalizeLoose(name)));
  const missingGodowns = godownNames.filter((name) => !liveGodownNames.has(normalizeLoose(name)));
  if (missingLedgers.length > 0 || missingStockItems.length > 0 || missingGodowns.length > 0) {
    throw new Error([
      missingLedgers.length > 0 ? `Ledger no longer exists in live Tally: ${missingLedgers.join(", ")}.` : "",
      missingStockItems.length > 0 ? `Stock item no longer exists in live Tally: ${missingStockItems.join(", ")}.` : "",
      missingGodowns.length > 0 ? `Godown no longer exists in live Tally: ${missingGodowns.join(", ")}.` : "",
      "Refresh Purchase masters and review the changed selection before posting.",
    ].filter(Boolean).join(" "));
  }

  const supplier = liveLedgerByName.get(normalizeLoose(payload?.supplierLedgerName));
  const expectedSupplierGstin = String(payload?.supplierGstin || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const liveSupplierGstin = String(supplier?.gstin || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (
    expectedSupplierGstin &&
    liveSupplierGstin &&
    expectedSupplierGstin !== liveSupplierGstin &&
    !purchaseValidationExceptionApproved(payload, "SUPPLIER_LEDGER_GSTIN_MISMATCH")
  ) {
    throw new Error(`${supplier.name} now uses GSTIN ${supplier.gstin} in Tally, not ${payload.supplierGstin}. Refresh and review the supplier.`);
  }

  const normalized = normalizePurchaseAllocations(payload);
  for (const charge of normalized.charges) {
    if (!["cgst", "sgst", "igst"].includes(charge.kind)) continue;
    const liveLedger = liveLedgerByName.get(normalizeLoose(charge.name));
    if (!liveLedger) continue;
    const identity = [liveLedger.name, liveLedger.parent, liveLedger.raw?.taxType, liveLedger.raw?.gstDutyHead]
      .filter(Boolean).join(" ").toLowerCase();
    if (/\boutput\b|\bsales?\b/.test(identity) && !/\b(input|itc|purchase)\b/.test(identity)) {
      throw new Error(`${liveLedger.name} is an output/sales tax ledger in Tally and cannot be used for Purchase input tax.`);
    }
    const wrongTaxRole =
      (charge.kind === "cgst" && /\b(sgst|igst|state tax|integrated tax)\b/.test(identity)) ||
      (charge.kind === "sgst" && /\b(cgst|igst|central tax|integrated tax)\b/.test(identity)) ||
      (charge.kind === "igst" && /\b(cgst|sgst|central tax|state tax)\b/.test(identity));
    if (wrongTaxRole) {
      throw new Error(`${liveLedger.name} no longer matches the selected ${charge.kind.toUpperCase()} role in Tally.`);
    }
    const expectedRate = Number(charge.rate);
    const liveRate = Number(liveLedger.taxRate);
    if (Number.isFinite(expectedRate) && Number.isFinite(liveRate) && Math.abs(expectedRate - liveRate) > 0.0001) {
      throw new Error(`${liveLedger.name} now uses ${liveLedger.taxRate}% in Tally, not ${charge.rate}%. Refresh and review the tax allocation.`);
    }
  }

  for (const item of normalized.items) {
    const liveStock = liveStockByName.get(normalizeLoose(item?.stockItemName));
    const selectedUnit = normalizeLoose(item?.unit);
    const liveUnit = normalizeLoose(liveStock?.unitName);
    if (
      selectedUnit && liveUnit && selectedUnit !== liveUnit &&
      !purchaseValidationExceptionApproved(payload, "STOCK_ITEM_UNIT_MISMATCH", item?.lineId)
    ) {
      throw new Error(`${liveStock.name} now uses ${liveStock.unitName} in Tally, not ${item.unit}. Refresh and review the item.`);
    }
    const selectedHsn = String(item?.hsn || "").replace(/\D/g, "").slice(0, 8);
    const liveHsn = String(liveStock?.hsnCode || "").replace(/\D/g, "").slice(0, 8);
    if (
      selectedHsn && liveHsn && selectedHsn !== liveHsn &&
      !purchaseValidationExceptionApproved(payload, "STOCK_ITEM_HSN_MISMATCH", item?.lineId)
    ) {
      throw new Error(`${liveStock.name} now uses HSN ${liveStock.hsnCode} in Tally, not ${item.hsn}. Refresh and review the item.`);
    }
  }
}

export async function postPurchaseVoucher(tallyUrl, payload, companyName, options = {}, helpers) {
  const {
    yieldTallyLane, readCompanyAddress, invokeTallyXml, requireCreatedVoucher,
    explainVoucherTallyError, normalizeTallyDate, isSameTallyText,
    PURCHASE_IMPORT_TIMEOUT_MS, PURCHASE_TIMEOUT_READBACK_RETRY_MS,
  } = helpers;
  const totalStartedAt = Date.now();
  const timings = {};
  const measure = async (name, operation) => {
    const startedAt = Date.now();
    try {
      return await operation();
    } finally {
      timings[`${name}Ms`] = Date.now() - startedAt;
    }
  };

  options.onStage?.("checking_duplicates");
  const preflight = await measure("duplicateCheck", () =>
    verifyPurchaseVoucherInTally(
      { tallyUrl, companyName },
      payload,
      {
        searchFinancialYear: true,
        comparisonOptions: { ignoreVoucherDate: true, ignoreBillDate: true, ignoreSourceDocumentIdentity: true },
      },
      {},
      helpers
    )
  );

  if (preflight.result?.verificationStatus === "verified") {
    timings.totalMs = Date.now() - totalStartedAt;
    const exactDifferences = existingPurchaseVoucherAttachmentDifferences(
      preflight.result.voucher,
      payload,
      { normalizeTallyDate, isSameTallyText }
    );
    if (exactDifferences.length > 0) {
      return {
        outcome: {
          success: false,
          error:
            "The Purchase voucher already exists in Tally, but its source PDF attachment does not match. " +
            "Repair the existing voucher instead of creating a duplicate.",
          result: {
            possibleDuplicateInTally: true,
            attachmentRepairRequired: true,
            differences: exactDifferences,
            verification: preflight.result,
            timings,
          },
        },
        xml: null,
      };
    }
    return {
      outcome: {
        success: true,
        result: {
          ...preflight.result,
          alreadyInTally: true,
          sourceDocumentVerified: isPurchaseSourceDocumentVerified(preflight.result.voucher, payload),
          created: 0,
          altered: 0,
          timings,
        },
      },
      xml: null,
    };
  }

  if (["ambiguous", "mismatch"].includes(preflight.result?.verificationStatus)) {
    timings.totalMs = Date.now() - totalStartedAt;
    return {
      outcome: {
        success: false,
        error: "An existing purchase voucher with this supplier invoice needs review before posting.",
        result: { possibleDuplicateInTally: true, verification: preflight.result, timings },
      },
      xml: null,
    };
  }

  if (payload?.verificationOnly === true) {
    timings.totalMs = Date.now() - totalStartedAt;
    return {
      outcome: {
        success: true,
        result: {
          ...preflight.result,
          verificationOnly: true,
          verifiedAbsent: preflight.result?.verificationStatus === "missing",
          created: 0,
          altered: 0,
          timings,
        },
      },
      xml: null,
    };
  }

  await yieldTallyLane();
  options.onStage?.("validating_masters");
  await measure("masterValidation", () => validatePurchasePayloadMasters(tallyUrl, companyName, payload, helpers));
  const numbering = await measure("voucherNumberingRead", () => readPurchaseVoucherNumbering(tallyUrl, companyName, helpers));
  const proposedVoucherNumber = String(payload?.voucherNumber || purchaseProposedVoucherNumber(payload, { normalizeTallyDate })).trim();
  const numberedPayload = numbering.acceptsProvidedNumber && proposedVoucherNumber
    ? { ...payload, useCustomVoucherNumber: true, voucherNumber: proposedVoucherNumber }
    : { ...payload, useCustomVoucherNumber: false, voucherNumber: undefined };

  let postingPayload = numberedPayload;
  if (payload?.ewayBill && payload.ewayBill.toAddress === undefined) {
    const companyAddress = await readCompanyAddress(tallyUrl, companyName).catch(() => null);
    if (companyAddress) {
      postingPayload = { ...numberedPayload, ewayBill: { ...payload.ewayBill, consignee: companyAddress } };
    }
  }

  const xml = buildPurchaseVoucherXml(postingPayload, companyName, helpers);
  let importOutcome;
  await yieldTallyLane();

  try {
    options.onStage?.("importing_voucher");
    importOutcome = requireCreatedVoucher(
      await measure("voucherImport", () => invokeTallyXml(tallyUrl, xml, PURCHASE_IMPORT_TIMEOUT_MS))
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timedOut = /timed out|abort/i.test(message);
    if (timedOut) {
      options.onStage?.("verifying_voucher", { lastVchId: null, created: null, altered: null });
      let timeoutReadback = null;
      try {
        timeoutReadback = await measure("timeoutReadback", async () => {
          let attempt = await verifyPurchaseVoucherInTally({ tallyUrl, companyName }, postingPayload, {}, {}, helpers);
          if (attempt.result?.verificationStatus === "missing") {
            await new Promise((resolve) => setTimeout(resolve, PURCHASE_TIMEOUT_READBACK_RETRY_MS));
            attempt = await verifyPurchaseVoucherInTally({ tallyUrl, companyName }, postingPayload, {}, {}, helpers);
          }
          return attempt;
        });
      } catch {
        timeoutReadback = null;
      }
      if (timeoutReadback?.result?.verificationStatus === "verified") {
        timings.totalMs = Date.now() - totalStartedAt;
        return {
          outcome: {
            success: true,
            result: {
              ...timeoutReadback.result,
              verification: timeoutReadback.result,
              importTimedOutButVerified: true,
              sourceDocumentVerified: isPurchaseSourceDocumentVerified(timeoutReadback.result.voucher, payload),
              voucherNumberingMethod: numbering.method,
              proposedVoucherNumber: numbering.acceptsProvidedNumber ? proposedVoucherNumber : null,
              voucherNumberAssignedByTally: !numbering.acceptsProvidedNumber,
              timings,
            },
          },
          xml,
        };
      }
      timings.totalMs = Date.now() - totalStartedAt;
      return {
        outcome: {
          success: false,
          error: "The Purchase voucher write was sent to Tally, but its result is uncertain. Verify the existing voucher before retrying.",
          result: {
            voucherCreatedButVerificationFailed: true,
            uncertainWrite: true,
            uncertaintyReason: "import_timeout",
            importError: message,
            timeoutReadbackStatus: timeoutReadback?.result?.verificationStatus ?? "failed",
            ...(timeoutReadback?.result ? { verification: timeoutReadback.result } : {}),
            timings,
          },
        },
        xml,
      };
    }
    timings.totalMs = Date.now() - totalStartedAt;
    return {
      outcome: {
        success: false,
        error: "The Purchase voucher write was sent to Tally, but its result is uncertain. Verify the existing voucher before retrying.",
        result: {
          voucherCreatedButVerificationFailed: true,
          uncertainWrite: true,
          uncertaintyReason: "import_transport_error",
          importError: message,
          timings,
        },
      },
      xml,
    };
  }

  if (!importOutcome.success) {
    const tallyAnswered = Number(importOutcome.result?.httpStatus || 0) >= 200 &&
      Number(importOutcome.result?.httpStatus || 0) < 300;
    const importExceptions = Number(importOutcome.result?.exceptions || 0);
    if (tallyAnswered && importExceptions > 0) {
      // Only trust lastVchId when Tally actually reported CREATED > 0; otherwise match by supplier+invoice.
      const trustedMasterId = Number(importOutcome.result?.created || 0) > 0
        ? importOutcome.result?.lastVchId
        : null;
      options.onStage?.("verifying_voucher", {
        lastVchId: trustedMasterId ?? null,
        created: importOutcome.result?.created ?? null,
        exceptions: importExceptions,
      });
      try {
        const exceptionReadback = await measure("exceptionReadbackVerification", () =>
          verifyPurchaseVoucherInTally(
            { tallyUrl, companyName },
            postingPayload,
            {
              preferredMasterId: trustedMasterId,
              searchFinancialYear: true,
              comparisonOptions: { ignoreVoucherDate: true, ignoreBillDate: true, ignoreSourceDocumentIdentity: true },
            },
            {},
            helpers
          )
        );
        timings.totalMs = Date.now() - totalStartedAt;
        if (exceptionReadback.result?.verificationStatus === "verified") {
          return {
            outcome: {
              success: true,
              result: {
                ...(importOutcome.result || {}),
                ...exceptionReadback.result,
                verification: exceptionReadback.result,
                importReportedException: true,
                sourceDocumentVerified: isPurchaseSourceDocumentVerified(exceptionReadback.result.voucher, payload),
                voucherNumberingMethod: numbering.method,
                proposedVoucherNumber: numbering.acceptsProvidedNumber ? proposedVoucherNumber : null,
                voucherNumberAssignedByTally: !numbering.acceptsProvidedNumber,
                timings,
              },
            },
            xml,
          };
        }
        if (exceptionReadback.result?.verificationStatus === "missing") {
          return {
            outcome: {
              success: false,
              error:
                `Tally moved the Purchase voucher to Import Exceptions (${importExceptions} exception${importExceptions === 1 ? "" : "s"}). ` +
                "No voucher was created. Clear or resolve that Import Exception in Tally before retrying; the connector will not send a second import against an abandoned exception.",
              result: {
                ...(importOutcome.result || {}),
                verification: exceptionReadback.result,
                verifiedAbsent: true,
                voucherCreated: false,
                lastVchId: null,
                voucherNumber: null,
                uncertainWrite: false,
                diagnosedReason: "tally_import_exception_requires_resolution",
                voucherNumberingMethod: numbering.method,
                proposedVoucherNumber: numbering.acceptsProvidedNumber ? proposedVoucherNumber : null,
                timings,
              },
            },
            xml,
          };
        }
        return {
          outcome: {
            success: false,
            error: "Tally returned an import exception and the voucher read-back was inconclusive. Verify the voucher in Tally before retrying.",
            result: {
              ...(importOutcome.result || {}),
              verification: exceptionReadback.result,
              uncertainWrite: true,
              uncertaintyReason: "exception_readback_inconclusive",
              timings,
            },
          },
          xml,
        };
      } catch (error) {
        timings.totalMs = Date.now() - totalStartedAt;
        return {
          outcome: {
            success: false,
            error: "Tally returned an import exception and the voucher could not be read back. Verify it in Tally before retrying.",
            result: {
              ...(importOutcome.result || {}),
              uncertainWrite: true,
              uncertaintyReason: "exception_readback_failed",
              verificationError: error instanceof Error ? error.message : String(error),
              timings,
            },
          },
          xml,
        };
      }
    }
    const explained = explainVoucherTallyError(importOutcome, payload);
    const createdCount = Number(importOutcome.result?.created || 0);
    const alteredCount = Number(importOutcome.result?.altered || 0);
    const confirmedRejectedByTally = tallyAnswered && createdCount === 0 && alteredCount === 0 && importExceptions === 0;
    return {
      outcome: {
        ...explained,
        result: {
          ...(explained.result || {}),
          ...(confirmedRejectedByTally ? { verifiedAbsent: true, voucherCreated: false } : {}),
          uncertainWrite: importOutcome.result?.httpStatus === null || /timed out/i.test(importOutcome.error || ""),
          uncertaintyReason: /timed out/i.test(importOutcome.error || "") ? "import_timeout" : null,
        },
      },
      xml,
    };
  }

  await yieldTallyLane();
  options.onStage?.("verifying_voucher", {
    lastVchId: importOutcome.result?.lastVchId ?? null,
    created: importOutcome.result?.created ?? null,
    altered: importOutcome.result?.altered ?? null,
  });
  let readback;
  try {
    readback = await measure("readbackVerification", () =>
      verifyPurchaseVoucherInTally(
        { tallyUrl, companyName },
        postingPayload,
        { preferredMasterId: importOutcome.result?.lastVchId },
        {},
        helpers
      )
    );
  } catch (error) {
    timings.totalMs = Date.now() - totalStartedAt;
    return {
      outcome: {
        success: false,
        error: "Tally reported that it created the Purchase voucher, but read-back verification could not complete.",
        result: {
          ...(importOutcome.result || {}),
          voucherCreatedButVerificationFailed: true,
          uncertainWrite: true,
          uncertaintyReason: "readback_failed",
          verificationError: error instanceof Error ? error.message : String(error),
          timings,
        },
      },
      xml,
    };
  }

  timings.totalMs = Date.now() - totalStartedAt;
  const verified = readback.result?.verificationStatus === "verified";
  return {
    outcome: verified
      ? {
          success: true,
          result: {
            ...(importOutcome.result || {}),
            ...readback.result,
            verification: readback.result,
            sourceDocumentVerified: isPurchaseSourceDocumentVerified(readback.result.voucher, payload),
            retriedWithDefaultInventoryAllocation: false,
            voucherNumberingMethod: numbering.method,
            proposedVoucherNumber: numbering.acceptsProvidedNumber ? proposedVoucherNumber : null,
            voucherNumberAssignedByTally: !numbering.acceptsProvidedNumber,
            timings,
          },
        }
      : {
          success: false,
          error: "Tally created the Purchase voucher, but read-back verification did not match the approved preview.",
          result: {
            ...(importOutcome.result || {}),
            voucherCreatedButVerificationFailed: true,
            verification: readback.result,
            retriedWithDefaultInventoryAllocation: false,
            timings,
          },
        },
    xml,
  };
}
