import { readFileSync } from "node:fs";
import ts from "typescript";

function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

function dataUrl(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

function loadTsModule(url, replacements = {}) {
  let source = readFileSync(url, "utf8");
  for (const [specifier, targetUrl] of Object.entries(replacements)) {
    source = source
      .replaceAll(`"${specifier}"`, `"${targetUrl}"`)
      .replaceAll(`'${specifier}'`, `'${targetUrl}'`);
  }
  return dataUrl(transpile(source));
}

export function loadSharedPurchaseVoucherUrl() {
  const base = new URL("../../../../../packages/shared/src/lib/", import.meta.url);
  const masterKeysUrl = loadTsModule(new URL("./purchase-voucher/master-keys.ts", base));
  const unitsUrl = loadTsModule(new URL("./purchase-voucher/units.ts", base), {
    "./master-keys": masterKeysUrl,
  });
  const mathUrl = loadTsModule(new URL("./purchase-voucher/math.ts", base), {
    "./master-keys": masterKeysUrl,
  });
  return loadTsModule(new URL("./purchase-voucher.ts", base), {
    "./purchase-voucher/master-keys": masterKeysUrl,
    "./purchase-voucher/units": unitsUrl,
    "./purchase-voucher/math": mathUrl,
  });
}

export async function loadPurchasePostingModule() {
  const sharedCalculatorUrl = loadSharedPurchaseVoucherUrl();
  const lineItemsUrl = loadTsModule(new URL("../line-items.ts", import.meta.url));
  const commercialFieldsUrl = loadTsModule(new URL("../invoice-commercial-fields.ts", import.meta.url));
  const postingUrl = loadTsModule(new URL("./purchase-posting.ts", import.meta.url), {
    "@/lib/line-items": lineItemsUrl,
    "@/lib/invoice-commercial-fields": commercialFieldsUrl,
    "@autodealer/shared/lib/purchase-voucher": sharedCalculatorUrl,
  });
  return { ...await import(postingUrl), ...await import(lineItemsUrl) };
}
