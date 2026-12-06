export const GST_STATE_NAMES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab",
  "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana", "07": "Delhi",
  "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram",
  "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal",
  "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "25": "Daman and Diu",
  "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra",
  "28": "Andhra Pradesh (old)", "29": "Karnataka", "30": "Goa",
  "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
  "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh",
  "38": "Ladakh", "97": "Other territory", "99": "Centre jurisdiction",
};

export type PurchaseTaxDutyHead = "cgst" | "sgst" | "igst";
export type PurchaseWithholdingRole =
  | "194q"
  | "transport"
  | "cgst_tds"
  | "sgst_tds"
  | "igst_tds"
  | "tcs";

export function cleanPurchaseText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim();
}

/**
 * Exact master-name key that preserves punctuation/decimals so distinct Tally
 * ledgers such as "Input CGST 2.5%" and "Input CGST 25%" never collide.
 */
export function normalizeMasterKey(value: unknown): string {
  return cleanPurchaseText(value).toLowerCase();
}

/**
 * Alphanumeric-only key for fuzzy comparison (invoice numbers, search tokens),
 * never for deduplicating distinct Tally master names.
 */
export function normalizeLooseKey(value: unknown): string {
  return cleanPurchaseText(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function normalizeGstin(value: unknown): string {
  return cleanPurchaseText(value).toUpperCase().replace(/[^0-9A-Z]/g, "");
}

export function validGstin(value: unknown): boolean {
  return /^\d{2}[0-9A-Z]{13}$/.test(normalizeGstin(value));
}

export function stateCodeFromGstin(value: unknown): string | null {
  const gstin = normalizeGstin(value);
  return /^\d{2}/.test(gstin) ? gstin.slice(0, 2) : null;
}

export function normalizeHsn(value: unknown): string {
  return cleanPurchaseText(value).replace(/\D/g, "").slice(0, 8);
}

export function isPurchaseTaxLedgerIdentity(
  identity: string,
  dutyHead: PurchaseTaxDutyHead
): boolean {
  const lower = identity.toLowerCase();
  const dutyIdentity =
    dutyHead === "cgst"
      ? /\bcgst\b|central\s+tax/
      : dutyHead === "sgst"
        ? /\bsgst\b|state\s+tax/
        : /\bigst\b|integrated\s+tax/;
  if (!dutyIdentity.test(lower)) return false;
  if (/\btds\b|withholding|tax\s+deducted/.test(lower)) return false;
  return !(/\b(output|sales)\b/.test(lower) && !/\b(input|itc|purchase)\b/.test(lower));
}

export function isWithholdingLedgerIdentity(
  identity: string,
  role: PurchaseWithholdingRole
): boolean {
  const withholding = /\b(tds|tcs)\b|withholding|tax\s+(?:deducted|collected)/i.test(identity);
  if (!withholding) return false;
  if (role === "194q") return /194q|0[.]?10/i.test(identity);
  if (role === "transport") return /transport|freight|goods\s+carriage/i.test(identity);
  if (role === "cgst_tds") return /cgst|central\s+tax/i.test(identity);
  if (role === "sgst_tds") return /sgst|state\s+tax/i.test(identity);
  if (role === "igst_tds") return /igst|integrated\s+tax/i.test(identity);
  return /\btcs\b|tax\s+collected/i.test(identity);
}

export function isFreightLedgerIdentity(identity: string): boolean {
  return /\b(?:freight|cartage|carriage|transport(?:ation)?\s+inward|inward\s+transport|lorry\s+hire)\b/i.test(
    identity
  );
}

export function isRoundOffLedgerIdentity(identity: string): boolean {
  return /\bround(?:ing)?\s*-?\s*off\b/i.test(identity);
}
