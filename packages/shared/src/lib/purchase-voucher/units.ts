import { cleanPurchaseText, normalizeLooseKey } from "./master-keys";

export type UnitScale = {
  family: "mass" | "count" | "volume" | "length";
  exponent: number;
};

export const UNIT_SCALES: Record<string, UnitScale> = {
  ...Object.fromEntries(
    ["g", "gm", "gms", "gram", "grams", "grm", "grms"].map((u) => [u, { family: "mass" as const, exponent: -3 }])
  ),
  ...Object.fromEntries(
    ["kg", "kgs", "kilo", "kilos", "kilogram", "kilograms"].map((u) => [u, { family: "mass" as const, exponent: 0 }])
  ),
  ...Object.fromEntries(
    ["qtl", "qtls", "quintal", "quintals"].map((u) => [u, { family: "mass" as const, exponent: 2 }])
  ),
  ...Object.fromEntries(
    ["mt", "mts", "metricton", "metrictons", "ton", "tons", "tonne", "tonnes"].map((u) => [
      u,
      { family: "mass" as const, exponent: 3 },
    ])
  ),
  ...Object.fromEntries(
    ["no", "nos", "number", "numbers", "pc", "pcs", "piece", "pieces", "unit", "units", "ea", "each"].map((u) => [
      u,
      { family: "count" as const, exponent: 0 },
    ])
  ),
  ...Object.fromEntries(
    ["ml", "mlt", "mls", "millilitre", "milliliter"].map((u) => [u, { family: "volume" as const, exponent: -3 }])
  ),
  ...Object.fromEntries(
    ["l", "ltr", "ltrs", "litre", "litres", "liter", "liters"].map((u) => [u, { family: "volume" as const, exponent: 0 }])
  ),
  mm: { family: "length", exponent: -3 },
  cm: { family: "length", exponent: -2 },
  ...Object.fromEntries(
    ["m", "mtr", "mtrs", "metre", "metres", "meter", "meters"].map((u) => [u, { family: "length" as const, exponent: 0 }])
  ),
};

export function unitScale(value: unknown): UnitScale | null {
  return UNIT_SCALES[normalizeLooseKey(value)] ?? null;
}

export function normalizePurchaseUnit(value: unknown): string {
  const key = normalizeLooseKey(value);
  if (!key) return "";
  if (["mt", "mts", "metricton", "metrictons", "ton", "tons", "tonne", "tonnes"].includes(key)) {
    return "metricton";
  }
  if (["kg", "kgs", "kilo", "kilos", "kilogram", "kilograms"].includes(key)) {
    return "kg";
  }
  if (["qtl", "qtls", "quintal", "quintals"].includes(key)) {
    return "qtl";
  }
  if (["g", "gm", "gms", "gram", "grams", "grm", "grms"].includes(key)) {
    return "g";
  }
  if (["no", "nos", "number", "numbers", "pc", "pcs", "piece", "pieces", "unit", "units", "ea", "each"].includes(key)) {
    return "nos";
  }
  return key;
}

export function normalizeUnitFamily(value: unknown): string {
  const scale = unitScale(value);
  return scale ? scale.family : normalizePurchaseUnit(value);
}

/** Moves the decimal point of a plain decimal string without floating-point error. */
export function shiftDecimal(value: string, places: number): string | null {
  const plain = String(value ?? "").replace(/,/g, "").trim();
  const match = plain.match(/^(\d*)(?:\.(\d*))?$/);
  if (!match || (!match[1] && !match[2])) return null;
  const digits = `${match[1]}${match[2] ?? ""}`;
  let point = match[1].length + places;
  let padded = digits;
  if (point < 0) {
    padded = `${"0".repeat(-point)}${padded}`;
    point = 0;
  }
  if (point > padded.length) padded = padded.padEnd(point, "0");
  const integer = padded.slice(0, point).replace(/^0+(?=\d)/, "") || "0";
  const fraction = padded.slice(point).replace(/0+$/, "");
  return fraction ? `${integer}.${fraction}` : integer;
}

export function decimalPlaces(value: string): number {
  const fraction = String(value ?? "").replace(/,/g, "").split(".")[1];
  return fraction ? fraction.replace(/0+$/, "").length : 0;
}

export type PostingQuantity = {
  quantity: string;
  rate: string;
  unit: string;
  converted: boolean;
};

/**
 * Converts a line's quantity and rate to the stock item's Tally unit when both
 * belong to the same physical unit family (e.g. 25,320 KG @ 37 -> 25.32 MTS @ 37,000).
 * Returns null if units belong to incompatible families.
 */
export function postingQuantityForLine(
  line: { quantity: string; rate: string; unit: string },
  stockUnit: string | null | undefined
): PostingQuantity | null {
  const unchanged: PostingQuantity = {
    quantity: line.quantity,
    rate: line.rate,
    unit: line.unit,
    converted: false,
  };
  if (!stockUnit) return unchanged;
  if (normalizePurchaseUnit(stockUnit) === normalizePurchaseUnit(line.unit)) {
    return { ...unchanged, unit: stockUnit };
  }
  const from = unitScale(line.unit);
  const to = unitScale(stockUnit);
  if (!from || !to || from.family !== to.family) return null;
  const shift = from.exponent - to.exponent;
  const quantity = shiftDecimal(line.quantity, shift);
  const rate = shiftDecimal(line.rate, -shift);
  if (quantity === null || rate === null) return null;
  return {
    quantity,
    rate,
    unit: stockUnit,
    converted: shift !== 0 || normalizeLooseKey(stockUnit) !== normalizeLooseKey(line.unit),
  };
}

/** Extracts a trailing mass unit embedded inside a string like "24.15 MT" or "50 KG". */
export function extractEmbeddedUnit(value: unknown): string {
  const raw = cleanPurchaseText(value);
  const match = raw.match(
    /(?:^|[\d\s])(metric\s*tons?|tonnes?|tons?|mts?|kgs?|kilograms?|kilos?|qtls?|quintals?|gms?|grams?|g)\b/i
  );
  return match ? match[1] : "";
}

export function weightToKilograms(quantity: unknown, explicitUnit?: unknown): number | null {
  const raw = cleanPurchaseText(quantity);
  if (!raw) return null;
  const numericMatch = raw.replace(/,/g, "").match(/([+-]?\d+(?:\.\d+)?)/);
  if (!numericMatch) return null;
  const amount = Number(numericMatch[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const resolvedUnit = cleanPurchaseText(explicitUnit) || extractEmbeddedUnit(raw);
  const scale = unitScale(resolvedUnit);
  if (scale && scale.family === "mass") {
    return amount * Math.pow(10, scale.exponent);
  }
  if (resolvedUnit) return null;
  // Unlabelled weighment fallback: values under 100 are tonnes on truck slips.
  return amount < 100 ? amount * 1000 : amount;
}
