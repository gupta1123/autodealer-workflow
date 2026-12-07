import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../../../../packages/shared/src/lib/line-items.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { invoiceIdentityEvidence, normalizeExtractedCommercialLineItems, invoiceArtefactIndices } = await import(
  `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`
);

const invoicePage = (copy) => [
  "Tax Invoice",
  `(${copy})`,
  "e-Invoice IRN : 6da250212c0bc397d14fc84aa4ccc5fa9abef0de036b Ack No. : 122635057817023",
  "M/s. SEEMA TRADERS 1478, BEHIND ADSURE COMPLEX, MUKINDPUR TAL NEWASA DIST-AHMEDNAGAR",
  "GSTIN/UIN: 27AMRPC2505P1ZQ Invoice No. 2026-27/422 e-Way Bill No. 272304782375 Dated 8-Oct-26",
  "Buyer (Bill to) M/s. Kalika Steel Alloys Pvt Ltd Plot No C-7&8 ADDL MIDC AREA, JALANA-431203",
  "GSTIN/UIN : 27AACCK1502A1ZD Motor Vehicle No. MH12KP0403 Dispatched through JAY MALHAR ROADLINES",
  "MS SCRAP 11,160.00 KGS 38.00 KGS 4,24,080.00 CGST 9% 38,167.20 SGST 9% 38,167.20",
  "Total 11,160.00 KGS 5,00,414.00 Amount Chargeable INR Five Lakh Four Hundred Fourteen Only",
  "HSN/SAC 72044900 Taxable Value 4,24,080.00 Company's Bank Details HDFC BANK A/c No. 50200031893771",
].join("\n");

const line = (sourcePage, hsnSac = "72044900") => ({
  description: "MS SCRAP",
  hsnSac,
  quantity: "11160",
  unit: "KGS",
  rate: "38",
  taxableAmount: "424080",
  sourcePage,
});

test("the original and transporter copy of one invoice give one line, not two", () => {
  const lines = normalizeExtractedCommercialLineItems({
    docType: "Tax Invoice",
    lineItems: [line(1), line(2)],
    visibleTextPages: [invoicePage("ORIGINAL FOR RECIPIENT"), invoicePage("DUPLICATE FOR TRANSPORTER")],
  });
  assert.equal(lines.length, 1);
});

test("a copy whose HSN was missed still merges, keeping the HSN from the other copy", () => {
  const lines = normalizeExtractedCommercialLineItems({
    docType: "Tax Invoice",
    lineItems: [line(1, ""), line(2)],
    visibleTextPages: [invoicePage("ORIGINAL FOR RECIPIENT"), invoicePage("DUPLICATE FOR TRANSPORTER")],
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].hsnSac, "72044900");
});

test("two different rows on one page are both kept", () => {
  const lines = normalizeExtractedCommercialLineItems({
    docType: "Tax Invoice",
    lineItems: [line(1, ""), { ...line(1), description: "HMS SCRAP", rate: "40", taxableAmount: "446400" }],
    visibleTextPages: [invoicePage("ORIGINAL FOR RECIPIENT")],
  });
  assert.equal(lines.length, 2);
});

test("a missing row on the original is preserved across multiple invoice copies", () => {
  const lines = normalizeExtractedCommercialLineItems({
    docType: "Tax Invoice",
    lineItems: [line(1), line(2), line(2), line(3), line(3)],
    visibleTextPages: ["ORIGINAL", "DUPLICATE", "TRIPLICATE"].map(invoicePage),
  });
  assert.equal(lines.length, 2);
});

test("identical rows without evidence of a copy remain separate", () => {
  const lines = normalizeExtractedCommercialLineItems({
    docType: "Tax Invoice",
    lineItems: [1, 1, 2].map(page => ({ ...line(page), lineNumber: "1" })),
    visibleTextPages: ["Invoice part one", "Invoice continued"],
  });
  assert.equal(lines.length, 3);
});

test("PSP scrap subtotal and repeated serial are removed only when printed amounts reconcile", () => {
  const goods = {sourcePage: 1, lineNumber: "1", description: "Scrap", quantity: "15.330", unit: "MT", rate: "40000", taxableAmount: "613200"};
  const footer = {description: "Sub-Total", quantity: "15.330", unit: "MT", taxableAmount: "613200"};
  const normalize = (lineItems, subtotal) => normalizeExtractedCommercialLineItems({docType: "Tax Invoice", lineItems, documentFields: {subtotal}});
  assert.deepEqual(normalize([goods, {...goods}, footer], "6,13,200").map(row => row.description), ["Scrap"]);
  assert.equal(normalize([goods, {...goods, lineNumber: "2"}], "1226400").length, 2);
  assert.equal(normalize([goods, {...goods}], "1226400").length, 2);
  assert.deepEqual(normalize([goods, {...goods}, footer], "1226400").map(row => row.description), ["Scrap", "Scrap"]);
  assert.equal(normalize([goods, {...goods}], "").length, 2);
});

test("a tax-footer copy needs both matching source identity and a reconciling printed subtotal", () => {
  const goods = { sourcePage: 1, lineNumber: "1", description: "HRPO SCRAP", hsnSac: "72042190",
    quantity: "9625", unit: "KG", rate: "22", taxableAmount: "211750", cgstAmount: "19057.5" };
  const copy = { ...goods, taxableAmount: "19057.5", rawText: "OUTPUT CGST @ 9% 19,057.50" };
  assert.deepEqual([...invoiceArtefactIndices([goods, copy], "211750")], [1]);
  assert.deepEqual([...invoiceArtefactIndices([copy, goods], "211750")], [0]);
  assert.deepEqual([...invoiceArtefactIndices([goods, copy], "230807.5")], []);
  assert.deepEqual([...invoiceArtefactIndices([goods, {...copy, sourcePage: 2}], "211750")], []);
  assert.deepEqual([...invoiceArtefactIndices([goods, {...goods, lineNumber: "2"}], "423500")], []);
  assert.deepEqual([...invoiceArtefactIndices([goods, {...goods}], "423500")], []);
});

test("distinct printed invoice numbers cannot collapse even for nearly identical page text", () => {
  const lines = normalizeExtractedCommercialLineItems({docType:"Tax Invoice",
    lineItems:[line(1),line(2)],visibleTextPages:[invoicePage("ORIGINAL"),
      invoicePage("DUPLICATE").replace("2026-27/422","2026-27/423")]});
  assert.equal(lines.length,2);
});

test("supplier identity uses the selected invoice and matching outward bill, preserving manual corrections", () => {
  const common = {buyerGstin:"27AACCK1502A1ZD",vehicleNumber:"MH48AG6795",eWayBillNumber:"252338344257"};
  const invoice = {type:"Tax Invoice", fields:{...common,supplierGstin:"27AAECR5971L1ZS"},markdown:"## Visible Text\nGSTIN/UIN: 27BBPPA6393F1ZF\nConsignee"};
  const bill = {type:"E-Way Bill",fields:common,markdown:"## Visible Text\nFrom\nTo\nGSTIN : 27BBP PA639 3F1ZF\n"};
  assert.deepEqual(invoiceIdentityEvidence(invoice,[invoice,bill]),{supplierGstin:"27BBPPA6393F1ZF"});
  assert.deepEqual(invoiceIdentityEvidence(invoice,[invoice,bill,bill]),{});
  invoice.fields.__manualCorrections={supplierGstin:{value:invoice.fields.supplierGstin}};
  assert.deepEqual(invoiceIdentityEvidence(invoice,[invoice,bill]),{});
});
