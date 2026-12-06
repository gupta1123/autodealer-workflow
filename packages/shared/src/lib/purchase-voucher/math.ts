import { normalizeHsn, stateCodeFromGstin, validGstin } from "./master-keys";

export const PURCHASE_CALCULATION_VERSION = 3;
export const SCRAP_GST_TDS_EFFECTIVE_DATE = "2024-10-10";
export const GST_TDS_CONTRACT_THRESHOLD_PAISE = 250_000 * 100;

export type PurchaseTaxMode = "cgst_sgst" | "igst" | "unknown";

export type PurchaseCalculationLine = {
  lineId: string;
  taxableAmount: string;
  taxRate?: string;
};

export type PurchaseCalculationInput = {
  taxMode: PurchaseTaxMode;
  defaultGstRate: string;
  lines: PurchaseCalculationLine[];
  freightAmount: string;
  freightGstRate: string;
  invoiceGstAmount: string;
  invoiceTotal: string;
  /** Deductions visibly included in the source invoice's printed payable. */
  invoiceWithholdingAmount?: string;
  sourceRoundOffAmount: string;
  confirmedRoundOffAmount: string;
  tcsAmount: string;
  tds194qEnabled: boolean;
  tds194qBasisAmount: string;
  tds194qRate: string;
  tds194qRounding: "paise" | "nearest_rupee";
  transportTdsEnabled: boolean;
  sourceTransportTdsAmount: string;
  transportTdsRate: string;
  cgstTdsAmount: string;
  sgstTdsAmount: string;
  igstTdsAmount: string;
};

export type PurchaseTaxBucket = {
  kind: "cgst" | "sgst" | "igst";
  rate: string;
  taxableBasis: string;
  amount: string;
};

export type ScrapGstTdsInput = {
  enabled: boolean;
  applied: boolean;
  invoiceDate: string;
  supplierGstin: string;
  buyerGstin: string;
  taxMode: PurchaseTaxMode;
  lines: Array<{ hsn: string; taxableAmount: string; quantity?: string; rate?: string }>;
  printedCgstTdsAmount?: string;
  printedSgstTdsAmount?: string;
  printedIgstTdsAmount?: string;
  fallbackRate?: string;
};

function scaled(value: unknown, scale: number): number | null {
  const normalized = String(value ?? "").replace(/,/g, "").trim();
  const match = normalized.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!match || (!match[2] && !match[3])) return null;
  const decimals = Math.round(Math.log10(scale));
  const fractionSource = (match[3] || "").padEnd(decimals + 1, "0");
  const whole = Number(match[2] || 0);
  const fraction = Number(fractionSource.slice(0, decimals) || 0);
  const rounded = whole * scale + fraction + (Number(fractionSource[decimals] || 0) >= 5 ? 1 : 0);
  if (!Number.isSafeInteger(rounded)) return null;
  return match[1] === "-" ? -rounded : rounded;
}

export function purchaseMoneyPaise(value: unknown): number | null {
  return scaled(value, 100);
}

export function purchaseQuantityMillis(value: unknown): number | null {
  return scaled(value, 1000);
}

export function purchaseRateBasisPoints(value: unknown): number | null {
  // OCR and saved reviews can contain a trailing percent sign. Accept that
  // notation without stripping arbitrary text (which could hide a bad rate).
  return scaled(String(value ?? "").trim().replace(/[%％]$/, "").trim(), 100);
}

export function purchaseFormatPaise(value: number): string {
  const rounded = Math.round(value);
  const sign = rounded < 0 ? "-" : "";
  const absolute = Math.abs(rounded);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

/** Exact integer multiplication of decimal quantity × decimal rate into paise. */
export function calculateExactProductPaise(quantityText: unknown, rateText: unknown): number | null {
  const parseExact = (raw: unknown): { digits: bigint; scale: number } | null => {
    const cleaned = String(raw ?? "").replace(/,/g, "").trim();
    const match = cleaned.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
    if (!match || (!match[2] && !match[3])) return null;
    const sign = match[1] === "-" ? "-" : "";
    const intPart = match[2] || "0";
    const fracPart = match[3] || "";
    return {
      digits: BigInt(`${sign}${intPart}${fracPart}`),
      scale: fracPart.length,
    };
  };
  const qty = parseExact(quantityText);
  const rate = parseExact(rateText);
  if (!qty || !rate) return null;
  const totalScale = qty.scale + rate.scale;
  let scaledPaise = qty.digits * rate.digits * BigInt(100);
  if (totalScale > 0) {
    let divisor = BigInt(1);
    for (let i = 0; i < totalScale; i += 1) divisor *= BigInt(10);
    const half = divisor / BigInt(2);
    const negative = scaledPaise < BigInt(0);
    const absVal = negative ? -scaledPaise : scaledPaise;
    const rounded = (absVal + half) / divisor;
    scaledPaise = negative ? -rounded : rounded;
  }
  const asNumber = Number(scaledPaise);
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

export function calculateLineTaxablePaise(line: {
  taxableAmount?: string;
  quantity?: string;
  rate?: string;
}): number | null {
  const explicit = purchaseMoneyPaise(line.taxableAmount);
  if (explicit !== null) return explicit;
  return calculateExactProductPaise(line.quantity, line.rate);
}

export function istTodayIsoDate(now: Date = new Date()): string {
  const istMs = now.getTime() + 330 * 60_000;
  return new Date(istMs).toISOString().slice(0, 10);
}

export function isIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function derivePurchaseTaxMode(
  supplierGstin: unknown,
  buyerGstin: unknown
): { taxMode: PurchaseTaxMode; supplierStateCode: string | null; buyerStateCode: string | null } {
  const supplierStateCode = stateCodeFromGstin(supplierGstin);
  const buyerStateCode = stateCodeFromGstin(buyerGstin);
  const taxMode: PurchaseTaxMode =
    supplierStateCode && buyerStateCode
      ? supplierStateCode === buyerStateCode
        ? "cgst_sgst"
        : "igst"
      : "unknown";
  return { taxMode, supplierStateCode, buyerStateCode };
}

export function calculateScrapGstTds(input: ScrapGstTdsInput) {
  const scrapGstTdsBasis = input.lines.reduce((sum, line) => {
    if (!normalizeHsn(line.hsn).startsWith("7204")) return sum;
    return sum + (calculateLineTaxablePaise(line) ?? 0);
  }, 0);
  const canCalculate =
    isIsoCalendarDate(input.invoiceDate) &&
    input.invoiceDate >= SCRAP_GST_TDS_EFFECTIVE_DATE &&
    validGstin(input.supplierGstin) &&
    validGstin(input.buyerGstin) &&
    input.taxMode !== "unknown" &&
    scrapGstTdsBasis > 0;
  const scrapGstTdsEligible = canCalculate && scrapGstTdsBasis > GST_TDS_CONTRACT_THRESHOLD_PAISE;
  const printedCgst = Math.abs(purchaseMoneyPaise(input.printedCgstTdsAmount) ?? 0);
  const printedSgst = Math.abs(purchaseMoneyPaise(input.printedSgstTdsAmount) ?? 0);
  const printedIgst = Math.abs(purchaseMoneyPaise(input.printedIgstTdsAmount) ?? 0);
  const printedAny = printedCgst > 0 || printedSgst > 0 || printedIgst > 0;
  const active = input.enabled && input.applied;
  const automatic = active && canCalculate && (scrapGstTdsEligible || !printedAny);

  const cgstTds =
    input.taxMode === "cgst_sgst"
      ? automatic
        ? Math.round(scrapGstTdsBasis / 100)
        : active
          ? printedCgst
          : 0
      : 0;
  const sgstTds =
    input.taxMode === "cgst_sgst"
      ? automatic
        ? Math.round(scrapGstTdsBasis / 100)
        : active
          ? printedSgst
          : 0
      : 0;
  const igstTds =
    input.taxMode === "igst"
      ? automatic
        ? Math.round(scrapGstTdsBasis / 50)
        : active
          ? printedIgst
          : 0
      : 0;

  const hasGstTds = cgstTds + sgstTds + igstTds > 0;
  const effectiveGstTdsRate = hasGstTds
    ? input.taxMode === "cgst_sgst"
      ? "1"
      : "2"
    : input.fallbackRate ?? "";

  return {
    scrapGstTdsBasisPaise: scrapGstTdsBasis,
    scrapGstTdsEligible,
    gstTdsAutomatic: automatic,
    cgstTdsPaise: cgstTds,
    sgstTdsPaise: sgstTds,
    igstTdsPaise: igstTds,
    cgstTdsAmount: purchaseFormatPaise(cgstTds),
    sgstTdsAmount: purchaseFormatPaise(sgstTds),
    igstTdsAmount: purchaseFormatPaise(igstTds),
    gstTdsBasisAmount: purchaseFormatPaise(scrapGstTdsBasis),
    gstTdsRate: effectiveGstTdsRate,
  };
}

function taxAmount(taxablePaise: number, rateBasisPoints: number) {
  return Math.round((taxablePaise * rateBasisPoints) / 10_000);
}

function addBucket(
  map: Map<string, { kind: PurchaseTaxBucket["kind"]; rate: number; basis: number; amount: number }>,
  kind: PurchaseTaxBucket["kind"],
  rate: number,
  basis: number,
  amount: number
) {
  if (amount === 0) return;
  const key = `${kind}:${rate}`;
  const current = map.get(key) ?? { kind, rate, basis: 0, amount: 0 };
  current.basis += basis;
  current.amount += amount;
  map.set(key, current);
}

export function calculatePurchaseVoucher(input: PurchaseCalculationInput) {
  const bucketMap = new Map<
    string,
    { kind: PurchaseTaxBucket["kind"]; rate: number; basis: number; amount: number }
  >();
  const defaultRate = purchaseRateBasisPoints(input.defaultGstRate) ?? 0;
  let basic = 0;
  let gstTaxable = 0;

  for (const line of input.lines) {
    const basis = purchaseMoneyPaise(line.taxableAmount) ?? 0;
    const rate = purchaseRateBasisPoints(line.taxRate) ?? defaultRate;
    basic += basis;
    if (rate > 0) gstTaxable += basis;
    const totalTax = input.taxMode === "unknown" ? 0 : taxAmount(basis, rate);
    if (input.taxMode === "cgst_sgst") {
      const cgst = Math.round(totalTax / 2);
      addBucket(bucketMap, "cgst", rate / 2, basis, cgst);
      addBucket(bucketMap, "sgst", rate / 2, basis, totalTax - cgst);
    } else if (input.taxMode === "igst") {
      addBucket(bucketMap, "igst", rate, basis, totalTax);
    }
  }

  const freight = Math.max(0, purchaseMoneyPaise(input.freightAmount) ?? 0);
  const freightRate = purchaseRateBasisPoints(input.freightGstRate) ?? 0;
  if (freightRate > 0) gstTaxable += freight;
  const freightTax = input.taxMode === "unknown" ? 0 : taxAmount(freight, freightRate);
  if (freight > 0 && freightRate > 0 && input.taxMode === "cgst_sgst") {
    const cgst = Math.round(freightTax / 2);
    addBucket(bucketMap, "cgst", freightRate / 2, freight, cgst);
    addBucket(bucketMap, "sgst", freightRate / 2, freight, freightTax - cgst);
  } else if (freight > 0 && freightRate > 0 && input.taxMode === "igst") {
    addBucket(bucketMap, "igst", freightRate, freight, freightTax);
  }

  // Some suppliers print each half of split GST to the nearest rupee.
  // Use that convention only when it reproduces both printed totals exactly.
  const printedTax = purchaseMoneyPaise(input.invoiceGstAmount);
  const splitBuckets = Array.from(bucketMap.values());
  if (
    input.taxMode === "cgst_sgst" &&
    splitBuckets.length === 2 &&
    splitBuckets[0].rate === splitBuckets[1].rate &&
    splitBuckets[0].kind !== splitBuckets[1].kind &&
    printedTax !== null &&
    printedTax > 0 &&
    splitBuckets.reduce((sum, bucket) => sum + Math.round(bucket.amount / 100) * 100, 0) === printedTax &&
    basic + freight + printedTax === purchaseMoneyPaise(input.invoiceTotal) &&
    !(
      purchaseMoneyPaise(input.sourceRoundOffAmount) ||
      purchaseMoneyPaise(input.tcsAmount) ||
      purchaseMoneyPaise(input.invoiceWithholdingAmount)
    )
  ) {
    for (const bucket of splitBuckets) bucket.amount = Math.round(bucket.amount / 100) * 100;
  }

  // A supplier may round each 9% component to paise before adding them.
  // Accept that one-paisa difference only when both printed totals agree.
  if (
    input.taxMode === "cgst_sgst" &&
    splitBuckets.length === 2 &&
    printedTax !== null &&
    splitBuckets[0].rate === splitBuckets[1].rate &&
    splitBuckets[0].basis === splitBuckets[1].basis &&
    Math.abs(splitBuckets[0].amount + splitBuckets[1].amount - printedTax) === 1 &&
    !purchaseMoneyPaise(input.tcsAmount) &&
    !purchaseMoneyPaise(input.invoiceWithholdingAmount)
  ) {
    const half = Math.round((splitBuckets[0].basis * splitBuckets[0].rate) / 10_000);
    if (
      half * 2 === printedTax &&
      basic + freight + printedTax + (purchaseMoneyPaise(input.sourceRoundOffAmount) ?? 0) ===
        purchaseMoneyPaise(input.invoiceTotal)
    ) {
      for (const bucket of splitBuckets) bucket.amount = half;
    }
  }

  const buckets: PurchaseTaxBucket[] = Array.from(bucketMap.values()).map((bucket) => ({
    kind: bucket.kind,
    rate: purchaseFormatPaise(bucket.rate).replace(/\.00$/, ""),
    taxableBasis: purchaseFormatPaise(bucket.basis),
    amount: purchaseFormatPaise(bucket.amount),
  }));
  const byKind = (kind: PurchaseTaxBucket["kind"]) =>
    Array.from(bucketMap.values())
      .filter((bucket) => bucket.kind === kind)
      .reduce((sum, bucket) => sum + bucket.amount, 0);
  const cgst = byKind("cgst");
  const sgst = byKind("sgst");
  const igst = byKind("igst");
  const gst = cgst + sgst + igst;

  const parsedTdsBasis = purchaseMoneyPaise(input.tds194qBasisAmount);
  const tdsBasis = parsedTdsBasis !== null && parsedTdsBasis > 0 ? parsedTdsBasis : basic;
  const tdsRate = purchaseRateBasisPoints(input.tds194qRate) ?? 0;
  const rawTds = input.tds194qEnabled ? taxAmount(tdsBasis, tdsRate) : 0;
  const tds194q =
    input.tds194qRounding === "nearest_rupee" ? Math.round(rawTds / 100) * 100 : rawTds;

  const transportTdsCalculated = input.transportTdsEnabled
    ? taxAmount(freight, purchaseRateBasisPoints(input.transportTdsRate) ?? 0)
    : 0;
  // A non-zero deduction printed on the invoice is used as printed; "0"/"0.00" or blank
  // means no printed transport TDS so the configured rate on freight applies.
  const printedTransportTds = purchaseMoneyPaise(input.sourceTransportTdsAmount);
  const hasPrintedTransportTds = printedTransportTds !== null && printedTransportTds !== 0;
  const transportTds = !input.transportTdsEnabled
    ? 0
    : hasPrintedTransportTds
      ? Math.abs(printedTransportTds)
      : Math.floor(transportTdsCalculated / 100) * 100;

  const cgstTds = Math.abs(purchaseMoneyPaise(input.cgstTdsAmount) ?? 0);
  const sgstTds = Math.abs(purchaseMoneyPaise(input.sgstTdsAmount) ?? 0);
  const igstTds = Math.abs(purchaseMoneyPaise(input.igstTdsAmount) ?? 0);
  const withholdings = tds194q + transportTds + cgstTds + sgstTds + igstTds;
  const tcs = Math.abs(purchaseMoneyPaise(input.tcsAmount) ?? 0);
  const sourceRoundOff = purchaseMoneyPaise(input.sourceRoundOffAmount);
  const confirmedRoundOff = purchaseMoneyPaise(input.confirmedRoundOffAmount);
  // The supplier rounds its printed total before our deductions; that figure
  // only reconciles the invoice. The Tally voucher rounds the final payable
  // (after TDS) to the nearest rupee, like the client's manual entries.
  const invoiceRoundOff =
    sourceRoundOff !== null && sourceRoundOff !== 0 ? (confirmedRoundOff ?? sourceRoundOff) : 0;
  const unroundedPayable = basic + freight + gst + tcs - withholdings;
  const roundOff = Math.round(unroundedPayable / 100) * 100 - unroundedPayable;
  const gross = basic + freight + gst + tcs + invoiceRoundOff;
  const payable = unroundedPayable + roundOff;
  const invoiceGst = purchaseMoneyPaise(input.invoiceGstAmount) ?? 0;
  const invoiceTotal = purchaseMoneyPaise(input.invoiceTotal) ?? 0;
  const invoiceWithholding = Math.abs(purchaseMoneyPaise(input.invoiceWithholdingAmount) ?? 0);

  return {
    calculationVersion: PURCHASE_CALCULATION_VERSION,
    basicAmount: purchaseFormatPaise(basic),
    freightAmount: purchaseFormatPaise(freight),
    gstTaxableAmount: purchaseFormatPaise(gstTaxable),
    taxBuckets: buckets,
    cgstAmount: purchaseFormatPaise(cgst),
    sgstAmount: purchaseFormatPaise(sgst),
    igstAmount: purchaseFormatPaise(igst),
    gstAmount: purchaseFormatPaise(gst),
    invoiceGstAmount: purchaseFormatPaise(invoiceGst),
    gstDifference: purchaseFormatPaise(gst - invoiceGst),
    tds194qAmount: purchaseFormatPaise(tds194q),
    tds194qBasisAmount: purchaseFormatPaise(tdsBasis),
    transportTdsAmount: purchaseFormatPaise(transportTds),
    transportTdsCalculatedAmount: purchaseFormatPaise(transportTdsCalculated),
    transportTdsDifference: purchaseFormatPaise(
      hasPrintedTransportTds ? transportTds - transportTdsCalculated : 0
    ),
    cgstTdsAmount: purchaseFormatPaise(cgstTds),
    sgstTdsAmount: purchaseFormatPaise(sgstTds),
    igstTdsAmount: purchaseFormatPaise(igstTds),
    totalWithholdingAmount: purchaseFormatPaise(withholdings),
    tcsAmount: purchaseFormatPaise(tcs),
    roundOffAmount: purchaseFormatPaise(roundOff),
    calculatedInvoiceTotal: purchaseFormatPaise(gross),
    calculatedPayable: purchaseFormatPaise(payable),
    invoiceTotal: purchaseFormatPaise(invoiceTotal),
    totalDifference: purchaseFormatPaise(gross - invoiceWithholding - invoiceTotal),
  };
}
