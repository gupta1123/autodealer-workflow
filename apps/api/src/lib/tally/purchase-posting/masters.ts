import {
  calculateLineTaxablePaise,
  GST_TDS_CONTRACT_THRESHOLD_PAISE,
  isPurchaseTaxLedgerIdentity,
  isWithholdingLedgerIdentity,
  istTodayIsoDate,
  normalizeGstin,
  normalizeHsn,
  normalizeMasterKey,
  SCRAP_GST_TDS_EFFECTIVE_DATE,
  stateCodeFromGstin,
  validGstin,
} from "@autodealer/shared/lib/purchase-voucher";
import { emptyEwayBill } from "./source";
import {
  issue,
  isValidIsoDate,
  materialFromHsn,
  moneyPaise,
  normalizedRate,
  normalizeKey,
  parseDate,
  sum,
  text,
  transportTdsRateForPayee,
  type PurchasePostingMappingInput,
  type PurchasePostingMasterInput,
  type PurchasePostingReview,
  type PurchasePostingSource,
} from "./types";

const LEDGER_MASTER_TYPES = new Set(["ledger", "gst_ledger", "tax_ledger"]);

export const activeMasters = (masters: PurchasePostingMasterInput[]) => masters.filter((m) => m.is_active);

const ledgerPriority = (m: PurchasePostingMasterInput) =>
  m.master_type === "ledger" ? 0 : m.master_type === "gst_ledger" ? 1 : m.master_type === "tax_ledger" ? 2 : 3;

export function dedupeLedgerMasters(masters: PurchasePostingMasterInput[]) {
  const byName = new Map<string, PurchasePostingMasterInput>();
  for (const m of masters) {
    if (!LEDGER_MASTER_TYPES.has(m.master_type)) continue;
    const key = normalizeMasterKey(m.tally_name);
    if (!key) continue;
    const existing = byName.get(key);
    if (!existing || ledgerPriority(m) < ledgerPriority(existing)) byName.set(key, m);
  }
  return [...byName.values()];
}

export function exactMasterName(masters: PurchasePostingMasterInput[], name: string, allowedTypes?: string[]) {
  const exact = normalizeMasterKey(name);
  if (!exact) return "";
  const active = activeMasters(masters).filter((m) => !allowedTypes || allowedTypes.includes(m.master_type));
  const exactMatch = active.find((m) => normalizeMasterKey(m.tally_name) === exact);
  if (exactMatch) return exactMatch.tally_name;
  const loose = normalizeKey(name);
  const looseMatches = active.filter((m) => normalizeKey(m.tally_name) === loose);
  return looseMatches.length === 1 ? looseMatches[0].tally_name : "";
}

export const hasMaster = (masters: PurchasePostingMasterInput[], name: string, types: string[]) =>
  Boolean(exactMasterName(masters, name, types));

export function selectedMaster(masters: PurchasePostingMasterInput[], name: string, types?: string[]) {
  const normalized = normalizeKey(name);
  return activeMasters(masters).find((m) =>
    normalized && normalizeKey(m.tally_name) === normalized && (!types || types.includes(m.master_type))
  ) ?? null;
}

export function masterIdentity(master: PurchasePostingMasterInput) {
  const raw = master.raw_payload ?? {};
  return [
    master.tally_name,
    master.parent_name,
    master.group_path,
    typeof raw.taxType === "string" ? raw.taxType : "",
    typeof raw.gstDutyHead === "string" ? raw.gstDutyHead : "",
  ].filter(Boolean).join(" ");
}

export const isPurchaseTaxLedger = (master: PurchasePostingMasterInput | null, dutyHead: "cgst" | "sgst" | "igst") =>
  Boolean(master && isPurchaseTaxLedgerIdentity(masterIdentity(master), dutyHead));

export const isWithholdingLedger = (
  master: PurchasePostingMasterInput | null,
  role: "194q" | "transport" | "cgst_tds" | "sgst_tds" | "igst_tds" | "tcs"
) => Boolean(master && isWithholdingLedgerIdentity(masterIdentity(master), role));

function mappingTargetIsLive(mapping: PurchasePostingMappingInput, masters: PurchasePostingMasterInput[], allowedTypes?: string[]) {
  const rawTargetKey = text(mapping.target_master_key ?? "");
  const targetKey = normalizeKey(rawTargetKey);
  const rawSuffix = rawTargetKey.includes(":") ? rawTargetKey.slice(rawTargetKey.indexOf(":") + 1) : rawTargetKey;
  const keySuffix = normalizeKey(rawSuffix);
  const targetName = normalizeMasterKey(mapping.target_master_name);
  const candidates = activeMasters(masters).filter((m) =>
    (!allowedTypes || allowedTypes.includes(m.master_type)) && (!mapping.target_master_type || m.master_type === mapping.target_master_type)
  );
  if (!targetKey) return candidates.filter((m) => normalizeMasterKey(m.tally_name) === targetName).length === 1;
  const exact = candidates.filter((m) => {
    const ids = [m.master_key, m.tally_guid].filter(Boolean).map(normalizeKey);
    return ids.includes(targetKey) || (Boolean(keySuffix) && ids.includes(keySuffix));
  });
  if (exact.length > 0) return exact.length === 1;
  return targetKey === normalizeKey(mapping.target_master_name) && candidates.filter((m) => normalizeMasterKey(m.tally_name) === targetName).length === 1;
}

export function mappedName(masters: PurchasePostingMasterInput[], mappings: PurchasePostingMappingInput[], type: string, source: string, allowedTypes?: string[]) {
  const normalized = normalizeKey(source);
  return mappings.find((c) =>
    c.status === "active" && c.mapping_type === type && normalizeKey(c.source_key) === normalized && mappingTargetIsLive(c, masters, allowedTypes)
  )?.target_master_name ?? "";
}

export function mappingSelects(masters: PurchasePostingMasterInput[], mappings: PurchasePostingMappingInput[], mappingType: string, sourceKeys: string[], masterName: string) {
  return sourceKeys.some((k) => normalizeKey(mappedName(masters, mappings, mappingType, k)) === normalizeKey(masterName));
}

function mappedRoleName(masters: PurchasePostingMasterInput[], mappings: PurchasePostingMappingInput[], type: string, sourceKeys: string[], allowedTypes?: string[]) {
  for (const key of sourceKeys) {
    const mapped = mappedName(masters, mappings, type, key, allowedTypes);
    if (mapped) return mapped;
  }
  return "";
}

function mappedItemHsnName(masters: PurchasePostingMasterInput[], mappings: PurchasePostingMappingInput[], hsnValue: string) {
  const hsn = normalizeHsn(hsnValue);
  return mappings
    .filter((m) => m.status === "active" && m.mapping_type === "item_hsn" && hsn.startsWith(normalizeHsn(m.source_key)))
    .sort((a, b) => normalizeHsn(b.source_key).length - normalizeHsn(a.source_key).length)
    .find((m) => mappingTargetIsLive(m, masters, ["stock_item"]))
    ?.target_master_name ?? "";
}

function findLedger(masters: PurchasePostingMasterInput[], patterns: RegExp[]) {
  const matches = dedupeLedgerMasters(activeMasters(masters).filter((m) => patterns.every((p) => p.test(`${m.tally_name} ${m.parent_name ?? ""}`))));
  return matches.length === 1 ? matches[0].tally_name : "";
}

function uniqueRankedLedger(masters: PurchasePostingMasterInput[], score: (m: PurchasePostingMasterInput) => number, minimumScore = 50) {
  const ranked = dedupeLedgerMasters(activeMasters(masters))
    .map((master) => ({ master, score: score(master) }))
    .filter((e) => e.score >= minimumScore)
    .sort((a, b) => b.score - a.score || a.master.tally_name.localeCompare(b.master.tally_name));
  return ranked.length === 0 || (ranked.length > 1 && ranked[0].score === ranked[1].score) ? "" : ranked[0].master.tally_name;
}

function taxRoleLedger(masters: PurchasePostingMasterInput[], dutyHead: "cgst" | "sgst" | "igst", expectedRate: number) {
  const labelRe = new RegExp(`\\b${dutyHead}\\b|${dutyHead === "cgst" ? "central\\s+tax" : dutyHead === "sgst" ? "state\\s+tax" : "integrated\\s+tax"}`, "i");
  const rateRe = new RegExp(`(?:@|\\b)\\s*${String(expectedRate).replace(".", "[.]")}\\s*%`, "i");
  return uniqueRankedLedger(masters, (m) => {
    const id = masterIdentity(m);
    if (!labelRe.test(id)) return 0;
    if (/\b(output|sales|payable)\b/i.test(id) && !/\binput\b|\bitc\b|purchase/i.test(id)) return 0;
    let score = 70 + (/\b(input|itc|purchase)\b/i.test(id) ? 25 : 0) + (/duties\s*(?:&|and)\s*taxes|gst/i.test(id) ? 10 : 0);
    if (m.tax_rate !== null && Math.abs(m.tax_rate - expectedRate) < 0.001) score += 20;
    else if (rateRe.test(id)) score += 15;
    return score;
  });
}

function namedRoleLedger(masters: PurchasePostingMasterInput[], patterns: RegExp[], preferredGroups: RegExp[] = []) {
  return uniqueRankedLedger(masters, (m) => {
    const id = masterIdentity(m);
    return patterns.every((p) => p.test(id)) ? 55 + patterns.length * 20 + preferredGroups.filter((p) => p.test(id)).length * 10 : 0;
  });
}

function purchaseLedgerForLine(masters: PurchasePostingMasterInput[], mappings: PurchasePostingMappingInput[], material: ReturnType<typeof materialFromHsn>["material"], localPurchase: boolean, hsn = "") {
  const geo = localPurchase ? "local" : "interstate";
  const normHsn = normalizeHsn(hsn);
  const byHsn = normHsn ? mappings
    .flatMap((m) => {
      const match = /^hsn:(\d{2,8}):(local|interstate)$/.exec(m.source_key.trim().toLowerCase());
      return m.status === "active" && m.mapping_type === "purchase_ledger" && match && match[2] === geo && normHsn.startsWith(match[1]) ? [{ m, prefix: match[1] }] : [];
    })
    .sort((a, b) => b.prefix.length - a.prefix.length)
    .find(({ m }) => mappingTargetIsLive(m, masters, ["ledger"]))?.m.target_master_name ?? "" : "";
  if (byHsn) return exactMasterName(masters, byHsn, ["ledger"]);
  const mapped = mappedRoleName(masters, mappings, "purchase_ledger", [`${material}:${geo}`, `any:${geo}`, geo]);
  if (mapped) return exactMasterName(masters, mapped, ["ledger"]);
  const legacy = material === "unknown" ? "" : exactMasterName(masters, localPurchase ? "M.S. Scrap Purchase" : "O.M.S. Scrap Purchase", ["ledger"]);
  if (legacy) return legacy;
  return uniqueRankedLedger(masters, (m) => {
    const id = masterIdentity(m);
    if (!/purchase/i.test(id)) return 0;
    return (/purchase\s+accounts?/i.test(id) ? 85 : 60) +
      (/direct\s+expenses?/i.test(id) ? 10 : 0) +
      (material === "ms_scrap" && /scrap/i.test(id) ? 20 : 0) +
      (material === "sponge_iron" && /sponge|iron/i.test(id) ? 20 : 0) +
      (localPurchase && /local|intra|m[.]?s[.]?\s*scrap/i.test(id) ? 10 : 0) +
      (!localPurchase && /interstate|outside|o[.]?m[.]?s[.]?/i.test(id) ? 10 : 0);
  }, 70);
}

function supplierLedgerSuggestion(source: PurchasePostingSource, masters: PurchasePostingMasterInput[], mappings: PurchasePostingMappingInput[]) {
  const mapped = mappedName(masters, mappings, "supplier_gstin", source.supplierGstin || source.supplierName, ["ledger"]);
  if (mapped) return mapped;
  const gstin = normalizeGstin(source.supplierGstin);
  const byGstin = activeMasters(masters).filter((m) => m.master_type === "ledger" && gstin && normalizeGstin(m.gstin) === gstin);
  return byGstin.length === 1 ? byGstin[0].tally_name : exactMasterName(masters, source.supplierName, ["ledger"]);
}

export function withholdingLedgerIssue(
  code: string, label: string, kind: string,
  role: "194q" | "transport" | "cgst_tds" | "sgst_tds" | "igst_tds",
  selectedName: string, masters: PurchasePostingMasterInput[]
) {
  const suggestion = activeMasters(masters).find((m) => ["ledger", "tax_ledger"].includes(m.master_type) && isWithholdingLedger(m, role))?.tally_name;
  const chosen = text(selectedName);
  const message = `${chosen ? `${chosen} is not a ${kind} ledger.` : `Choose the ${kind} ledger.`}${suggestion ? ` Use ${suggestion}.` : " Create it in Tally, then refresh."}`;
  return { ...issue(code, label, message, "tax"), ...(suggestion ? { suggestion } : {}) };
}

export function buildDefaultReview(
  source: PurchasePostingSource,
  masters: PurchasePostingMasterInput[],
  mappings: PurchasePostingMappingInput[],
  buyerGstin: string,
  saved?: Partial<PurchasePostingReview> | null
): PurchasePostingReview {
  const supplierState = stateCodeFromGstin(source.supplierGstin);
  const buyerState = stateCodeFromGstin(buyerGstin || source.buyerGstin);
  const localPurchase = Boolean(supplierState && buyerState && supplierState === buyerState);
  const configuredFreightName = mappings.find((m) => m.status === "active" && m.mapping_type === "freight_ledger" && normalizeKey(m.source_key) === "purchase")?.target_master_name?.trim() || "";
  const hasLoadedMasters = activeMasters(masters).length > 0;
  const preserve = (savedName: string | undefined, types: string[], fallback: string) => {
    const trimmed = savedName?.trim() || "";
    const live = exactMasterName(masters, trimmed, types);
    if (live) return live;
    return !hasLoadedMasters && trimmed ? trimmed : fallback;
  };

  const savedLines = new Map((Array.isArray(saved?.lines) ? saved.lines : []).map((l) => [l.lineId, l]));
  const lines = source.lines.map((line) => {
    const prior = savedLines.get(line.lineId);
    const hsn = prior?.hsn || line.hsn;
    const mat = materialFromHsn(hsn);
    const normHsn = normalizeHsn(hsn);
    const singleHsnStock = activeMasters(masters).filter((m) => m.master_type === "stock_item" && normHsn && normalizeHsn(m.hsn_code) === normHsn);
    return {
      lineId: line.lineId,
      description: prior?.description ?? line.description,
      hsn: normalizeHsn(prior?.hsn ?? line.hsn),
      quantity: prior?.quantity ?? line.quantity,
      unit: (prior?.unit ?? "") || line.unit,
      rate: prior?.rate ?? line.rate,
      taxableAmount: prior?.taxableAmount ?? line.taxableAmount,
      taxRate: normalizedRate(prior?.taxRate ?? line.taxRate ?? source.invoiceTaxRate),
      stockItemName: preserve(prior?.stockItemName, ["stock_item"],
        mappedItemHsnName(masters, mappings, hsn) ||
        exactMasterName(masters, line.description, ["stock_item"]) ||
        exactMasterName(masters, mat.suggestedStockItem, ["stock_item"]) ||
        (singleHsnStock.length === 1 ? singleHsnStock[0].tally_name : "")
      ),
      purchaseLedgerName: preserve(prior?.purchaseLedgerName, ["ledger"], purchaseLedgerForLine(masters, mappings, mat.material, localPurchase, hsn)),
      godownName: preserve(prior?.godownName, ["godown"], exactMasterName(masters, source.godownName, ["godown"]) || mappedName(masters, mappings, "godown", "purchase", ["godown"])),
      batchName: prior?.batchName ?? source.batchName,
    };
  });

  const narrationHsns = Array.from(new Set(lines.map((l) => normalizeHsn(l.hsn)).filter(Boolean)));
  const defaultNarration = [source.vehicleNumber, narrationHsns.length > 0 ? `HSN: ${narrationHsns.join(", ")}` : null].filter(Boolean).join(" ") || "Purchase invoice details";
  const pos = (v: string) => (moneyPaise(v) ?? 0) > 0;
  const scrapBasis = sum(lines.map((l) => materialFromHsn(l.hsn).material === "ms_scrap" ? calculateLineTaxablePaise(l) : null));
  const autoScrapGstTds = isValidIsoDate(source.invoiceDate) && source.invoiceDate >= SCRAP_GST_TDS_EFFECTIVE_DATE &&
    validGstin(source.supplierGstin) && validGstin(buyerGstin || source.buyerGstin) && Boolean(supplierState && buyerState) && scrapBasis > GST_TDS_CONTRACT_THRESHOLD_PAISE;
  const invTaxRate = normalizedRate(source.invoiceTaxRate);
  const taxTypes = ["ledger", "gst_ledger", "tax_ledger"];
  const whTypes = ["ledger", "tax_ledger"];

  const base: PurchasePostingReview = {
    selectedInvoiceDocumentId: source.documentId, invoiceNumber: source.invoiceNumber, invoiceDate: source.invoiceDate,
    voucherDate: istTodayIsoDate(), supplierName: source.supplierName, supplierGstin: source.supplierGstin,
    buyerName: source.buyerName, buyerGstin: buyerGstin || source.buyerGstin, vehicleNumber: source.vehicleNumber,
    invoiceTotal: source.invoiceTotal, gstRate: invTaxRate,
    supplierLedgerName: supplierLedgerSuggestion(source, masters, mappings),
    cgstLedgerName: mappedRoleName(masters, mappings, "gst_rate", [`cgst:${Number(invTaxRate || 0) / 2}`, "cgst"], taxTypes) || exactMasterName(masters, "Input ITC CGST 9%", taxTypes) || taxRoleLedger(masters, "cgst", Number(invTaxRate || 0) / 2),
    sgstLedgerName: mappedRoleName(masters, mappings, "gst_rate", [`sgst:${Number(invTaxRate || 0) / 2}`, "sgst"], taxTypes) || exactMasterName(masters, "Input ITC SGST 9%", taxTypes) || taxRoleLedger(masters, "sgst", Number(invTaxRate || 0) / 2),
    igstLedgerName: mappedRoleName(masters, mappings, "gst_rate", [`igst:${Number(invTaxRate || 0)}`, "igst"], taxTypes) || exactMasterName(masters, "Input ITC IGST 18%", taxTypes) || taxRoleLedger(masters, "igst", Number(invTaxRate || 0)),
    freightAmount: source.invoiceFreightAmount,
    freightGstRate: source.invoiceFreightGstRate || (moneyPaise(source.invoiceFreightAmount) ? "18" : ""),
    freightLedgerName: mappedName(masters, mappings, "freight_ledger", "purchase", ["ledger"]) || configuredFreightName || exactMasterName(masters, "Transportation Inward @ 18.00%", ["ledger"]) || namedRoleLedger(masters, [/freight|transportation\s+inward/i], [/direct\s+expenses?|purchase/i]),
    tds194qLedgerName: mappedRoleName(masters, mappings, "tds_ledger", ["194q", "purchase_goods"], whTypes) || exactMasterName(masters, "TDS Payable @ 0.10% (194Q)", whTypes) || namedRoleLedger(masters, [/tds|withholding|tax\s+deducted/i, /194q|0[.]?10/i]),
    tds194qRate: source.invoiceTds194qRate || "0.1",
    applyTds194q: pos(source.invoiceTds194qAmount),
    tds194qBasisAmount: "", tds194qRounding: "nearest_rupee",
    applyTransportTds: pos(source.invoiceTransportTdsAmount) || pos(source.invoiceFreightAmount),
    applyGstTds: [source.invoiceCgstTdsAmount, source.invoiceSgstTdsAmount, source.invoiceIgstTdsAmount].some(pos) || autoScrapGstTds,
    transportTdsLedgerName: mappedRoleName(masters, mappings, "tds_ledger", ["transport", "goods_transport"], whTypes) || exactMasterName(masters, "Tds on Goods Transport", whTypes) || namedRoleLedger(masters, [/tds|withholding|tax\s+deducted/i, /transport|freight/i]),
    transportTdsRate: source.invoiceTransportTdsRate || transportTdsRateForPayee(source.supplierGstin),
    cgstTdsLedgerName: mappedRoleName(masters, mappings, "tds_ledger", ["cgst_tds", "gst_tds_cgst"], whTypes) || exactMasterName(masters, "CGST TDS PAYABLE 1%", whTypes) || namedRoleLedger(masters, [/tds|withholding|tax\s+deducted/i, /cgst|central\s+tax/i]),
    sgstTdsLedgerName: mappedRoleName(masters, mappings, "tds_ledger", ["sgst_tds", "gst_tds_sgst"], whTypes) || exactMasterName(masters, "SGST TDS PAYABLE 1%", whTypes) || namedRoleLedger(masters, [/tds|withholding|tax\s+deducted/i, /sgst|state\s+tax/i]),
    igstTdsLedgerName: mappedRoleName(masters, mappings, "tds_ledger", ["igst_tds", "gst_tds_igst"], whTypes) || exactMasterName(masters, "IGST TDS PAYABLE 2%", whTypes) || namedRoleLedger(masters, [/tds|withholding|tax\s+deducted/i, /igst|integrated\s+tax/i]),
    gstTdsRate: source.invoiceGstTdsRate || (localPurchase ? "1" : "2"),
    tcsReceivable: pos(source.invoiceTcsAmount),
    tcsLedgerName: mappedName(masters, mappings, "tcs_ledger", "receivable", whTypes) || findLedger(masters, [/tcs/i]),
    tcsAmount: source.invoiceTcsAmount,
    roundOffLedgerName: mappedName(masters, mappings, "round_off_ledger", "purchase", ["ledger"]) || findLedger(masters, [/round\s*off/i]),
    roundOffAmount: source.invoiceRoundOffAmount,
    sourceReferenceApproved: true, narration: defaultNarration, ewayBill: source.ewayBill, lines,
  };

  const hasFreight = Boolean(moneyPaise(source.invoiceFreightAmount));
  return {
    ...base,
    ...(saved ?? {}),
    gstRate: normalizedRate(saved?.gstRate ?? base.gstRate),
    transportTdsRate: normalizedRate(saved?.transportTdsRate ?? base.transportTdsRate),
    gstTdsRate: normalizedRate(saved?.gstTdsRate ?? base.gstTdsRate),
    ewayBill: base.ewayBill || saved?.ewayBill ? { ...(base.ewayBill ?? emptyEwayBill()), ...(saved?.ewayBill ?? {}) } : null,
    lines,
    invoiceDate: parseDate(saved?.invoiceDate) || base.invoiceDate,
    voucherDate: parseDate(saved?.voucherDate) || base.voucherDate,
    supplierLedgerName: preserve(saved?.supplierLedgerName, ["ledger"], base.supplierLedgerName),
    cgstLedgerName: preserve(saved?.cgstLedgerName, taxTypes, base.cgstLedgerName),
    sgstLedgerName: preserve(saved?.sgstLedgerName, taxTypes, base.sgstLedgerName),
    igstLedgerName: preserve(saved?.igstLedgerName, taxTypes, base.igstLedgerName),
    freightAmount: hasFreight ? saved?.freightAmount ?? base.freightAmount : "",
    freightGstRate: hasFreight ? normalizedRate(saved?.freightGstRate ?? base.freightGstRate) : "",
    freightLedgerName: exactMasterName(masters, saved?.freightLedgerName || "", ["ledger"]) || saved?.freightLedgerName?.trim() || base.freightLedgerName,
    tds194qLedgerName: preserve(saved?.tds194qLedgerName || saved?.tdsLedgerName, whTypes, base.tds194qLedgerName),
    transportTdsLedgerName: preserve(saved?.transportTdsLedgerName, whTypes, base.transportTdsLedgerName),
    cgstTdsLedgerName: preserve(saved?.cgstTdsLedgerName, whTypes, base.cgstTdsLedgerName),
    sgstTdsLedgerName: preserve(saved?.sgstTdsLedgerName, whTypes, base.sgstTdsLedgerName),
    igstTdsLedgerName: preserve(saved?.igstTdsLedgerName, whTypes, base.igstTdsLedgerName),
    tds194qRate: normalizedRate(saved?.tds194qRate || saved?.tdsRate || base.tds194qRate),
    applyTds194q: typeof saved?.applyTds194q === "boolean" ? saved.applyTds194q : base.applyTds194q,
    tds194qBasisAmount: saved?.tds194qBasisAmount ?? base.tds194qBasisAmount,
    tds194qRounding: saved?.tds194qRounding === "paise" ? "paise" : "nearest_rupee",
    applyTransportTds: typeof saved?.applyTransportTds === "boolean" ? saved.applyTransportTds : base.applyTransportTds,
    applyGstTds: typeof saved?.applyGstTds === "boolean" ? saved.applyGstTds : base.applyGstTds,
    tcsLedgerName: preserve(saved?.tcsLedgerName, whTypes, base.tcsLedgerName),
    roundOffLedgerName: preserve(saved?.roundOffLedgerName, ["ledger"], base.roundOffLedgerName),
    roundOffAmount: moneyPaise(source.invoiceRoundOffAmount)
      ? (source.supersededInferredRoundOff && moneyPaise(saved?.roundOffAmount) === moneyPaise(source.supersededInferredRoundOff) ? base.roundOffAmount : saved?.roundOffAmount ?? base.roundOffAmount)
      : "",
    tcsReceivable: typeof saved?.tcsReceivable === "boolean" ? saved.tcsReceivable : base.tcsReceivable,
    sourceReferenceApproved: true,
    narration: saved?.narration && !/^Purchase invoice .+ imported from the packet-matching case\.$/i.test(saved.narration.trim()) && !/^Purchase invoice .+ dated .*\.$/i.test(saved.narration.trim())
      ? saved.narration : base.narration,
  };
}
