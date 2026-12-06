import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

const source = fs.readFileSync(new URL("./purchase-posting/formatters.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("formatters.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const functions = [
  "parseNumericInput",
  "tonnesPerUnit",
  "purchasePreviewWeight",
  "tallyQuantity",
  "areLineValuesReady",
  "postingProgressMessage",
];
const code = ast.statements
  .filter((node) => ts.isFunctionDeclaration(node) && node.name && functions.includes(node.name.text))
  .map((node) => node.getText(ast).replace(/^export\s+/, ""))
  .join("\n");
const {
  purchasePreviewWeight,
  tallyQuantity,
  areLineValuesReady,
  postingProgressMessage,
} = vm.runInNewContext(
  ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText +
    "\n({purchasePreviewWeight,tallyQuantity,areLineValuesReady,postingProgressMessage})"
);

test("Shaikh Brothers 173 shows the Tally weight and rate on the main voucher line", () => {
  const invoice = { quantity: "20450", rate: "35.50", unit: "KG" };
  const line = purchasePreviewWeight(invoice);
  assert.equal(tallyQuantity(line.quantity), "20.450");
  assert.equal(line.rate, 35500);
  assert.equal(line.unit, "MT");
  assert.equal(line.rate * line.quantity, 725975);
  const second = purchasePreviewWeight({ quantity: "1.550", rate: "35500", unit: "MTS" });
  assert.equal(tallyQuantity(line.quantity + second.quantity), "22.000");
  assert.equal(second.rate, line.rate);
  assert.equal(invoice.quantity, "20450");
});

test("fractional weight stays visible and non-weight lines keep their own unit", () => {
  assert.equal(tallyQuantity(purchasePreviewWeight({ quantity: "1", rate: "1", unit: "g" }).quantity), "0.000001");
  const line = { quantity: "7", rate: "120", unit: "NOS" };
  assert.equal(purchasePreviewWeight(line), line);
});

test("areLineValuesReady accepts comma-formatted numbers and rejects zero rates", () => {
  assert.equal(areLineValuesReady([{ quantity: "11,160.00", rate: "38.00", taxableAmount: "4,24,080.00" }]), true);
  assert.equal(areLineValuesReady([{ quantity: "11,160.00", rate: "0", taxableAmount: "4,24,080.00" }]), false);
  assert.equal(areLineValuesReady([]), false);
});

test("postingProgressMessage only claims Tally created a voucher when tallyMasterId is present", () => {
  assert.match(postingProgressMessage("verification_required", undefined, "12345"), /ID 12345/);
  assert.doesNotMatch(postingProgressMessage("verification_required", undefined, null), /created the voucher/i);
});
