import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function transpileDataUrl(fileUrl, overrides = {}) {
  let source = readFileSync(fileUrl, "utf8");
  for (const [specifier, replacement] of Object.entries(overrides)) {
    source = source.replaceAll(`"${specifier}"`, `"${replacement}"`).replaceAll(`'${specifier}'`, `'${replacement}'`);
  }
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
}

const masterKeysUrl = transpileDataUrl(new URL("./purchase-voucher/master-keys.ts", import.meta.url));
const unitsUrl = transpileDataUrl(new URL("./purchase-voucher/units.ts", import.meta.url), {
  "./master-keys": masterKeysUrl,
});
const mathUrl = transpileDataUrl(new URL("./purchase-voucher/math.ts", import.meta.url), {
  "./master-keys": masterKeysUrl,
});
const barrelUrl = transpileDataUrl(new URL("./purchase-voucher.ts", import.meta.url), {
  "./purchase-voucher/master-keys": masterKeysUrl,
  "./purchase-voucher/units": unitsUrl,
  "./purchase-voucher/math": mathUrl,
});
const calculator = await import(barrelUrl);

function input(overrides = {}) {
  return {
    taxMode: "igst",
    defaultGstRate: "18",
    lines: [{ lineId: "line-1", taxableAmount: "1000.00", taxRate: "18" }],
    freightAmount: "0",
    freightGstRate: "0",
    invoiceGstAmount: "180.00",
    invoiceTotal: "1180.00",
    invoiceWithholdingAmount: "0",
    sourceRoundOffAmount: "0",
    confirmedRoundOffAmount: "0",
    tcsAmount: "0",
    tds194qEnabled: false,
    tds194qBasisAmount: "1000.00",
    tds194qRate: "0.1",
    tds194qRounding: "paise",
    transportTdsEnabled: false,
    sourceTransportTdsAmount: "0",
    transportTdsRate: "0",
    cgstTdsAmount: "0",
    sgstTdsAmount: "0",
    igstTdsAmount: "0",
    ...overrides,
  };
}

test("groups mixed item and freight GST by kind and rate", () => {
  const result = calculator.calculatePurchaseVoucher(input({
    lines: [
      { lineId: "a", taxableAmount: "1000.00", taxRate: "18" },
      { lineId: "b", taxableAmount: "500.00", taxRate: "5" },
      { lineId: "c", taxableAmount: "250.00", taxRate: "0" },
    ],
    freightAmount: "100.00",
    freightGstRate: "12",
    invoiceGstAmount: "217.00",
    invoiceTotal: "2067.00",
  }));
  assert.equal(result.gstAmount, "217.00");
  assert.equal(result.calculatedInvoiceTotal, "2067.00");
  assert.deepEqual(result.taxBuckets.map((bucket) => [bucket.kind, bucket.rate, bucket.amount]), [
    ["igst", "18", "180.00"],
    ["igst", "5", "25.00"],
    ["igst", "12", "12.00"],
  ]);
});

test("accepts percentage notation for rates without changing money parsing", () => {
  for (const rate of ["18", "18%", " 18.00 % ", "18％"]) {
    assert.equal(calculator.purchaseRateBasisPoints(rate), 1800, rate);
  }
  assert.equal(calculator.purchaseRateBasisPoints("0.1%"), 10);
  assert.equal(calculator.purchaseRateBasisPoints("0%"), 0);
  for (const rate of ["", "GST 18%", "18%%", "18% + 5%", "abc18", "NaN"]) {
    assert.equal(calculator.purchaseRateBasisPoints(rate), null, rate);
  }
  assert.equal(calculator.purchaseMoneyPaise("18%"), null);
});

test("Perfect Steel 122 includes freight GST for extracted percentage rates", () => {
  for (const taxMode of ["cgst_sgst", "igst"]) {
    const result = calculator.calculatePurchaseVoucher(input({
      taxMode,
      defaultGstRate: "18%",
      lines: [{ lineId: "scrap", taxableAmount: "338940.00", taxRate: "18%" }],
      freightAmount: "15000.00",
      freightGstRate: "18%",
      invoiceGstAmount: "63709.20",
      invoiceTotal: "417649.00",
      sourceRoundOffAmount: "-0.20",
      confirmedRoundOffAmount: "-0.20",
    }));
    assert.equal(result.gstTaxableAmount, "353940.00");
    assert.equal(result.gstAmount, "63709.20");
    assert.equal(result.gstDifference, "0.00");
    assert.equal(result.totalDifference, "0.00");
    if (taxMode === "cgst_sgst") {
      assert.equal(result.cgstAmount, "31854.60");
      assert.equal(result.sgstAmount, "31854.60");
    } else {
      assert.equal(result.igstAmount, "63709.20");
    }
  }
});

test("earlier freight-bearing invoices retain their reconciled GST", () => {
  for (const invoice of [
    { number: "121/26-27", basic: "825330", freight: "25000", halfGst: "76529.70" },
    { number: "127/26-27", basic: "425940", freight: "15000", halfGst: "39684.60" },
    { number: "BST/26-27/635", basic: "1051638", freight: "36792", halfGst: "97958.70" },
  ]) {
    const result = calculator.calculatePurchaseVoucher(input({
      taxMode: "cgst_sgst",
      lines: [{ lineId: invoice.number, taxableAmount: invoice.basic, taxRate: "18" }],
      freightAmount: invoice.freight,
      freightGstRate: "18",
    }));
    assert.equal(result.cgstAmount, invoice.halfGst, invoice.number);
    assert.equal(result.sgstAmount, invoice.halfGst, invoice.number);
  }
});

test("splits an odd paise of intrastate GST without losing it", () => {
  const result = calculator.calculatePurchaseVoucher(input({
    taxMode: "cgst_sgst",
    lines: [{ lineId: "a", taxableAmount: "0.03", taxRate: "18" }],
    invoiceGstAmount: "0.01",
    invoiceTotal: "0.04",
  }));
  assert.equal(result.cgstAmount, "0.01");
  assert.equal(result.sgstAmount, "0.00");
  assert.equal(result.gstAmount, "0.01");
});

test("keeps source-backed positive and negative round-off exact", () => {
  const positive = calculator.calculatePurchaseVoucher(input({ sourceRoundOffAmount: "0.40", confirmedRoundOffAmount: "0.40", invoiceTotal: "1180.40" }));
  const negative = calculator.calculatePurchaseVoucher(input({ sourceRoundOffAmount: "-0.40", confirmedRoundOffAmount: "-0.40", invoiceTotal: "1179.60" }));
  assert.equal(positive.totalDifference, "0.00");
  assert.equal(negative.totalDifference, "0.00");
});

test("rounds the final payable after TDS to a whole rupee", () => {
  // Client voucher SSTC-26/27-091: 7,53,257.20 before round-off -> 7,53,257.00.
  const client = calculator.calculatePurchaseVoucher(input({
    taxMode: "cgst_sgst",
    lines: [{ lineId: "a", taxableAmount: "649920.00", taxRate: "18" }],
    invoiceGstAmount: "116985.60",
    invoiceTotal: "766906.00",
    sourceRoundOffAmount: "0.40",
    confirmedRoundOffAmount: "0.40",
    tds194qEnabled: true,
    tds194qBasisAmount: "649920.00",
    tds194qRounding: "nearest_rupee",
    cgstTdsAmount: "6499.20",
    sgstTdsAmount: "6499.20",
  }));
  assert.equal(client.roundOffAmount, "-0.20");
  assert.equal(client.calculatedPayable, "753257.00");
  assert.equal(client.totalDifference, "0.00");
  // SSTC-26/27-182: 4,84,206.80 before round-off -> 4,84,207.00.
  const up = calculator.calculatePurchaseVoucher(input({
    taxMode: "cgst_sgst",
    lines: [{ lineId: "a", taxableAmount: "417780.00", taxRate: "18" }],
    invoiceGstAmount: "75200.40",
    invoiceTotal: "492980.00",
    sourceRoundOffAmount: "-0.40",
    confirmedRoundOffAmount: "-0.40",
    tds194qEnabled: true,
    tds194qBasisAmount: "417780.00",
    tds194qRounding: "nearest_rupee",
    cgstTdsAmount: "4177.80",
    sgstTdsAmount: "4177.80",
  }));
  assert.equal(up.roundOffAmount, "0.20");
  assert.equal(up.calculatedPayable, "484207.00");
  assert.equal(up.totalDifference, "0.00");
});

test("uses one shared 194Q nearest-rupee rule", () => {
  const below = calculator.calculatePurchaseVoucher(input({ tds194qEnabled: true, tds194qBasisAmount: "1490.00", tds194qRounding: "nearest_rupee" }));
  const above = calculator.calculatePurchaseVoucher(input({ tds194qEnabled: true, tds194qBasisAmount: "1500.00", tds194qRounding: "nearest_rupee" }));
  assert.equal(below.tds194qAmount, "1.00");
  assert.equal(above.tds194qAmount, "2.00");
});

test("reports a conflicting source transport deduction", () => {
  const result = calculator.calculatePurchaseVoucher(input({
    freightAmount: "700.00",
    freightGstRate: "0",
    transportTdsEnabled: true,
    sourceTransportTdsAmount: "6.50",
    transportTdsRate: "1",
  }));
  assert.equal(result.transportTdsCalculatedAmount, "7.00");
  assert.equal(result.transportTdsDifference, "-0.50");
});

test("transport TDS not printed on the invoice is the rate on freight, rounded down to the rupee", () => {
  const result = calculator.calculatePurchaseVoucher(input({
    freightAmount: "36792.00",
    freightGstRate: "18",
    transportTdsEnabled: true,
    sourceTransportTdsAmount: "",
    transportTdsRate: "1",
  }));
  assert.equal(result.transportTdsAmount, "367.00");
  assert.equal(result.transportTdsDifference, "0.00");
});

test("a printed transport TDS amount is used as printed", () => {
  const result = calculator.calculatePurchaseVoucher(input({
    freightAmount: "36792.00",
    transportTdsEnabled: true,
    sourceTransportTdsAmount: "367.00",
    transportTdsRate: "1",
  }));
  assert.equal(result.transportTdsAmount, "367.00");
  assert.equal(result.transportTdsDifference, "-0.92");
});

test("Bharat Steel rounded split tax reconciles both printed totals", () => {
  const invoice = input({ taxMode: "cgst_sgst", invoiceGstAmount: "191840", invoiceTotal: "1257620",
    lines: [{lineId: "scrap", taxableAmount: "1065780", taxRate: "18"}] });
  const actual = calculator.calculatePurchaseVoucher(invoice);
  assert.equal(actual.cgstAmount, "95920.00");
  assert.equal(actual.sgstAmount, "95920.00");
  assert.equal(actual.totalDifference, "0.00");
  assert.equal(calculator.calculatePurchaseVoucher({...invoice, invoiceTotal: "1257620.40"}).cgstAmount, "95920.20");
});

test("zero sourceTransportTdsAmount falls back to calculated transport TDS instead of suppressing it", () => {
  const result = calculator.calculatePurchaseVoucher(input({
    freightAmount: "45000.00",
    freightGstRate: "18",
    transportTdsEnabled: true,
    sourceTransportTdsAmount: "0.00",
    transportTdsRate: "1",
  }));
  assert.equal(result.transportTdsAmount, "450.00");
  assert.equal(result.transportTdsDifference, "0.00");
});

test("normalizeMasterKey preserves decimals so Input CGST 2.5% and Input CGST 25% do not collide", () => {
  assert.notEqual(
    calculator.normalizeMasterKey("Input CGST 2.5%"),
    calculator.normalizeMasterKey("Input CGST 25%")
  );
  assert.equal(
    calculator.normalizeMasterKey("  Input  CGST  2.5% "),
    calculator.normalizeMasterKey("input cgst 2.5%")
  );
});

test("weightToKilograms extracts embedded units from weighbridge netWeight strings", () => {
  assert.equal(calculator.weightToKilograms("50 KG", ""), 50);
  assert.equal(calculator.weightToKilograms("120 MT", ""), 120_000);
  assert.equal(calculator.weightToKilograms("24.150 MTS", ""), 24_150);
  assert.equal(calculator.weightToKilograms("24.150", ""), 24_150);
});

test("calculateExactProductPaise avoids IEEE-754 float noise", () => {
  assert.equal(calculator.calculateExactProductPaise("27.9", "38200"), 106_578_000);
  assert.equal(calculator.calculateExactProductPaise("19.99", "100"), 199_900);
  assert.equal(calculator.calculateExactProductPaise("1,234.567", "10.005"), 1_235_184);
});

test("istTodayIsoDate converts UTC midnight boundary to IST calendar date", () => {
  // 2026-12-06 19:00 UTC is 2026-12-07 00:30 IST.
  assert.equal(calculator.istTodayIsoDate(new Date("2026-12-06T19:00:00Z")), "2026-12-07");
  // 2026-12-06 18:00 UTC is 2026-12-06 23:30 IST.
  assert.equal(calculator.istTodayIsoDate(new Date("2026-12-06T18:00:00Z")), "2026-12-06");
});
